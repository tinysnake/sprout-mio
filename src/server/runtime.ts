import type { Scheduler } from "./scheduler";
import type { AssistantScheduler } from "./assistant-scheduler";
import type { CronScheduler } from "./cron-scheduler";
import type { SessionSummaryScheduler } from "./session-summary-scheduler";
import type { ChatCommandScheduler } from "./chat-command-scheduler";
import { stopFeishuRuntimes } from "./feishu/registry";
import { Clock, Context, Effect, Layer, ManagedRuntime, Scope } from "effect";
import { isMainThread, threadId } from "node:worker_threads";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { APP_VERSION } from "../contracts/version";
import { openDatabase, type DatabaseConnection } from "../db/connection";
import { config } from "../lib/config";
import { PiHost, startPiHost, stopPiHost } from "./pi-host/host";
import type { PiHostShape, PiHostSnapshot as HostSnapshot } from "./pi-host/host";
import {
  browserHostRuntimeRoot,
  createLocalBrowserHostClient,
  type LocalBrowserHostClient,
  type LocalBrowserHostOptions,
} from "./browser-host-supervisor";

export async function reloadChannelRuntime(projectId: string): Promise<void> {
  await (await import("./channel-runtime")).reloadChannelRuntime(projectId);
}

export type PiHostSnapshot = HostSnapshot & { readonly enabled: boolean };

export type RuntimePhase =
  | "starting"
  | "migrating"
  | "recovering"
  | "ready"
  | "stopping"
  | "stopped";
type PhaseResult = {
  phase: RuntimePhase;
  startedAt: string;
  completedAt?: string;
  result: "running" | "ok" | "failed";
  error?: string;
};

class RuntimeDatabase extends Context.Service<RuntimeDatabase, DatabaseConnection>()(
  "sprout/RuntimeDatabase",
) {}

type RuntimeState = {
  bootId: string | null;
  phase: RuntimePhase;
  history: PhaseResult[];
  moduleEvals: number;
  constructions: number;
  activeResources: number;
  connection: DatabaseConnection | null;
  managed: ManagedRuntime.ManagedRuntime<RuntimeDatabase | PiHost, never> | null;
  piHost: PiHostShape | null;
  scheduler: Scheduler | null;
  cron: CronScheduler | null;
  assistant: AssistantScheduler | null;
  sessionSummary: SessionSummaryScheduler | null;
  chatCommand: ChatCommandScheduler | null;
  piHostStop: Promise<void> | null;
  browserHosts: Map<string, LocalBrowserHostClient>;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: unknown) => void;
  startup: Promise<void> | null;
  shutdown: Promise<void> | null;
  databaseUrl: string | null;
};

const processScope = globalThis as typeof globalThis & { sproutRuntime?: RuntimeState };
function createState(): RuntimeState {
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  return {
    bootId: null,
    phase: "starting",
    history: [],
    moduleEvals: 0,
    constructions: 0,
    activeResources: 0,
    connection: null,
    managed: null,
    piHost: null,
    scheduler: null,
    cron: null,
    assistant: null,
    sessionSummary: null,
    chatCommand: null,
    piHostStop: null,
    browserHosts: new Map(),
    ready,
    resolveReady,
    rejectReady,
    startup: null,
    shutdown: null,
    databaseUrl: null,
  };
}
const state = (processScope.sproutRuntime ??= createState());
state.moduleEvals += 1;
console.log(
  "[runtime] module",
  JSON.stringify({
    moduleEvals: state.moduleEvals,
    bootId: state.bootId,
    constructions: state.constructions,
    activeResources: state.activeResources,
    threadId,
  }),
);

export const runtimeReady = state.ready;

export function localBrowserHostForEnvironment(
  environmentId: string,
  options: Partial<LocalBrowserHostOptions> = {},
): LocalBrowserHostClient {
  const existing = state.browserHosts.get(environmentId);
  if (existing) return existing;
  const client = createLocalBrowserHostClient({
    environmentId,
    runtimeRoot: browserHostRuntimeRoot(environmentId),
    hostVersion: APP_VERSION,
    ...(state.bootId ? { serverEpoch: state.bootId } : {}),
    ...options,
  });
  state.browserHosts.set(environmentId, client);
  return client;
}

export async function stopLocalBrowserHost(environmentId: string): Promise<void> {
  const client = state.browserHosts.get(environmentId);
  if (!client) return;
  state.browserHosts.delete(environmentId);
  await client.close().catch(() => undefined);
}

export async function cleanupLocalBrowserHost(environmentId: string): Promise<void> {
  const client = state.browserHosts.get(environmentId);
  if (!client) {
    const { rm } = await import("node:fs/promises");
    await rm(browserHostRuntimeRoot(environmentId), { recursive: true, force: true }).catch(
      () => undefined,
    );
    return;
  }
  state.browserHosts.delete(environmentId);
  await client.cleanupRuntimeScope().catch(() => undefined);
}

async function stopAllLocalBrowserHosts(): Promise<void> {
  const clients = [...state.browserHosts.values()];
  state.browserHosts.clear();
  await Promise.allSettled(clients.map((client) => client.close()));
}

export async function machineRuntimeContext() {
  await runtimeReady;
  if (state.phase !== "ready" || !state.bootId || !state.managed)
    throw new Error("Runtime stopping");
  return {
    bootId: state.bootId,
    now: new Date(await state.managed.runPromise(Clock.currentTimeMillis)),
  };
}

export function runtimeSnapshot() {
  return {
    bootId: state.bootId,
    phase: state.phase,
    ready: state.phase === "ready",
    version: APP_VERSION,
    pid: process.pid,
    isMainThread,
    threadId,
    moduleEvals: state.moduleEvals,
    constructions: state.constructions,
    activeResources: state.activeResources,
    activeBackgroundTasks: piHostSnapshot().active.length,
    history: state.history.map((entry) => ({ ...entry })),
  };
}

export function signalRunAbort(runId: string): boolean {
  const managed = state.managed;
  const host = state.piHost;
  if (!managed?.cachedContext || !host) return false;
  return managed.runSync(Effect.sync(() => host.abort(runId)));
}

export function piHostSnapshot(): PiHostSnapshot {
  const managed = state.managed;
  const host = state.piHost;
  if (!managed?.cachedContext || !host) {
    return { enabled: config.SPROUT_PI_ENABLED, stopping: false, active: [] };
  }
  return managed.runSync(
    Effect.sync(() => ({ enabled: config.SPROUT_PI_ENABLED, ...host.snapshot() })),
  );
}

function transition(phase: RuntimePhase) {
  const previous = state.history.at(-1);
  if (previous?.result === "running") {
    previous.result = "ok";
    previous.completedAt = new Date().toISOString();
  }
  state.phase = phase;
  state.history.push({ phase, startedAt: new Date().toISOString(), result: "running" });
  console.log(
    "[runtime] phase",
    JSON.stringify({ phase, bootId: state.bootId, at: state.history.at(-1)?.startedAt }),
  );
}

function failPhase(error: unknown) {
  const current = state.history.at(-1);
  if (current) {
    current.result = "failed";
    current.completedAt = new Date().toISOString();
    current.error = error instanceof Error ? error.message : "未知错误";
  }
  console.error("[runtime] 失败", state.phase, error instanceof Error ? error.message : "未知错误");
}

export function startRuntime(): Promise<void> {
  if (state.startup) return state.startup;
  state.startup = initializeRuntime();
  return state.startup;
}

async function initializeRuntime() {
  transition("starting");
  try {
    state.databaseUrl = config.DATABASE_URL;
    await import("../lib/auth");
    transition("migrating");
    const { migrateDatabase } = await import("../db/migrate");
    migrateDatabase();
    const connection = await import("../db");
    const databaseLayer = Layer.effect(
      RuntimeDatabase,
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        state.activeResources += 1;
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            connection.sqlite.close();
            state.activeResources -= 1;
            console.log(
              "[runtime] scope-disposed",
              JSON.stringify({ bootId: state.bootId, activeResources: state.activeResources }),
            );
          }),
        );
        return { sqlite: connection.sqlite, db: connection.db };
      }),
    );
    const { piHostLayer } = await import("./pi-host");
    const layer = Layer.mergeAll(databaseLayer, piHostLayer);
    state.managed = ManagedRuntime.make(layer);
    state.constructions += 1;
    state.connection = await state.managed.runPromise(RuntimeDatabase);
    state.piHost = await state.managed.runPromise(PiHost);
    transition("recovering");
    const { recordDiagnostic } = await import("./diagnostics");
    const requestId = newId(ID_PREFIXES.request);
    const sqlite = state.connection.sqlite;
    const bootId = newId(ID_PREFIXES.boot);
    const { recoverAgentRuns } = await import("../domain/agent-run");
    sqlite.transaction(() => {
      recoverAgentRuns();
      const interrupted = sqlite
        .prepare(
          "SELECT id, phase, pid FROM runtime_boot WHERE phase IN ('starting', 'ready', 'stopping')",
        )
        .all() as { id: string; phase: string; pid: number }[];
      for (const old of interrupted) {
        sqlite.prepare("UPDATE runtime_boot SET phase = 'interrupted' WHERE id = ?").run(old.id);
        if (
          !recordDiagnostic({
            level: "warn",
            event: "runtime.interrupted",
            requestId,
            message: "恢复上次未正常关闭的 runtime",
            data: { bootId: old.id, previousPhase: old.phase, pid: old.pid },
          })
        ) {
          throw new Error("恢复诊断写入失败");
        }
      }
      sqlite
        .prepare(
          "INSERT INTO runtime_boot (id, started_at, phase, pid, app_version) VALUES (?, unixepoch(), 'starting', ?, ?)",
        )
        .run(bootId, process.pid, APP_VERSION);
    })();
    const { discardIncompleteProjectExtensions } = await import("../domain/project-extension");
    discardIncompleteProjectExtensions();
    const { recoverSessionContinuity } = await import("../domain/session-continuity");
    recoverSessionContinuity();
    const { recoverChatCommandOperations } = await import("../domain/chat-command");
    recoverChatCommandOperations(new Date().getTime());
    state.bootId = bootId;
    sqlite.prepare("UPDATE runtime_boot SET phase = 'ready' WHERE id = ?").run(bootId);
    transition("ready");
    const { ensureDefaultWorkspaceRetentionRules } =
      await import("../domain/workspace-retention-rule");
    ensureDefaultWorkspaceRetentionRules(new Date());
    if (config.SPROUT_PI_ENABLED) await state.managed.runPromise(startPiHost);
    const { createScheduler } = await import("./scheduler");
    state.scheduler = createScheduler();
    state.scheduler.start();
    const { createCronScheduler } = await import("./cron-scheduler");
    state.cron = createCronScheduler();
    state.cron.start();
    const { createAssistantScheduler } = await import("./assistant-scheduler");
    state.assistant = createAssistantScheduler();
    state.assistant.start();
    const { createSessionSummaryScheduler } = await import("./session-summary-scheduler");
    state.sessionSummary = createSessionSummaryScheduler();
    state.sessionSummary.start();
    const { createChatCommandScheduler } = await import("./chat-command-scheduler");
    state.chatCommand = createChatCommandScheduler();
    state.chatCommand.start();
    const { startUpdateScheduler } = await import("./update");
    startUpdateScheduler();
    const { startChannelRuntimes } = await import("./channel-runtime");
    await startChannelRuntimes();
    recordDiagnostic({
      level: "info",
      event: "runtime.ready",
      requestId,
      message: "runtime 已就绪",
      data: { bootId, pid: process.pid, history: runtimeSnapshot().history },
    });
    state.resolveReady();
  } catch (error) {
    stopFeishu();
    state.sessionSummary?.stop();
    state.chatCommand?.stop();
    state.cron?.stop();
    await state.assistant?.stop();
    state.scheduler?.stop();
    failPhase(error);
    state.rejectReady(error);
    await state.managed?.dispose();
    throw error;
  }
}

export function databaseHealth(): { ok: boolean; migrationApplied: boolean } {
  try {
    const sqlite = state.connection?.sqlite;
    if (!sqlite?.open) return { ok: false, migrationApplied: false };
    const probe = sqlite.prepare("SELECT 1 AS ok").get() as { ok: number };
    const migration = sqlite
      .prepare("SELECT count(*) AS count FROM __drizzle_migrations")
      .get() as { count: number };
    return { ok: probe.ok === 1, migrationApplied: migration.count > 0 };
  } catch {
    return { ok: false, migrationApplied: false };
  }
}

export function shutdownRuntime(reason: string): Promise<void> {
  if (state.shutdown) return state.shutdown;
  state.shutdown = stopRuntime(reason);
  return state.shutdown;
}

function stopFeishu(): void {
  stopFeishuRuntimes();
}

async function stopPiHostOnce(): Promise<void> {
  stopFeishu();
  await (await import("./browser/service")).closeAllBrowserBrokers();
  await stopAllLocalBrowserHosts();
  const { closeAllWorkerBrowserChannels } = await import("./worker-browser-channel");
  closeAllWorkerBrowserChannels();
  const { closeAllContainerBrowserHosts } = await import("./container-browser-lifecycle");
  await closeAllContainerBrowserHosts();
  const { stopActiveProjectExtensionInstalls } = await import("../domain/project-extension");
  stopActiveProjectExtensionInstalls();
  state.sessionSummary?.stop();
  state.chatCommand?.stop();
  const { stopUpdateScheduler } = await import("./update");
  stopUpdateScheduler();
  state.cron?.stop();
  await state.assistant?.stop();
  state.scheduler?.stop();
  state.piHostStop ??= state.managed?.cachedContext
    ? state.managed.runPromise(stopPiHost)
    : Promise.resolve();
  await state.piHostStop;
}

export async function beginRuntimeShutdown(reason: string): Promise<void> {
  await state.startup;
  if (state.phase === "stopped") return;
  if (state.phase === "stopping") {
    await stopPiHostOnce();
    return;
  }
  transition("stopping");
  state.connection?.sqlite
    .prepare("UPDATE runtime_boot SET phase = 'stopping' WHERE id = ?")
    .run(state.bootId);
  console.log("[runtime] shutdown", JSON.stringify({ reason, bootId: state.bootId }));
  await stopPiHostOnce();
}

export function failRuntimeShutdown(error: unknown): void {
  failPhase(error);
}

async function stopRuntime(reason: string) {
  try {
    await beginRuntimeShutdown(reason);
    await state.managed?.dispose();
    if (state.bootId && state.databaseUrl) {
      const { sqlite } = openDatabase(state.databaseUrl);
      try {
        sqlite
          .prepare(
            "UPDATE runtime_boot SET phase = 'stopped', stopped_at = unixepoch() WHERE id = ?",
          )
          .run(state.bootId);
      } finally {
        sqlite.close();
      }
    }
    transition("stopped");
    const current = state.history.at(-1)!;
    current.completedAt = new Date().toISOString();
    current.result = "ok";
  } catch (error) {
    failPhase(error);
    throw error;
  }
}
