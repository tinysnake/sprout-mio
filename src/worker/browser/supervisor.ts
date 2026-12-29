import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { SpawnOptionsWithoutStdio } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname } from "node:path";
import {
  BROWSER_HOST_SETUP_COMMAND,
  browserHostCapabilitySchema,
  type BrowserHostCapability,
  type BrowserHostControlResult,
  type BrowserHostControlCommand,
  type BrowserHostSetup,
} from "../../contracts/browser-host";
import {
  WorkerBrowserHostClient,
  WorkerBrowserRemoteError,
  WorkerBrowserSetupRequiredError,
  WorkerBrowserUnavailableError,
} from "./host-client";
import { workerBrowserPaths, type WorkerBrowserPaths, type WorkerBrowserMetadata } from "./paths";
import {
  probeBrowserHost,
  readFailureStatus,
  readInstalledMetadata,
  type BrowserHostProbeOptions,
  type BrowserHostProbeResult,
} from "./status";

const DEFAULT_RESTART_DELAYS_MS = [250, 1_000, 5_000] as const;
const DEFAULT_SETUP = { need: "libraries", command: BROWSER_HOST_SETUP_COMMAND } as const;

export interface WorkerBrowserRuntimeOptions {
  readonly stateDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly probeOptions?: Partial<Omit<BrowserHostProbeOptions, "stateDir">>;
  readonly spawn?: (
    command: string,
    args: ReadonlyArray<string>,
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly restartDelaysMs?: ReadonlyArray<number>;
  readonly now?: () => number;
  readonly onCapabilityChange?: (capability: BrowserHostCapability) => void;
}

function capabilityMessage(reason: BrowserHostCapability["reason"]): string {
  switch (reason) {
    case "missing_libraries":
      return `This host is missing libraries Chrome needs. Run \`${BROWSER_HOST_SETUP_COMMAND}\` on the host once to install them, then try again.`;
    case "sandbox_unavailable":
      return `This host blocks Chrome's sandbox. Run \`${BROWSER_HOST_SETUP_COMMAND}\` on the host once to allow it, then try again.`;
    case "crashed":
      return "The browser host exited unexpectedly and is being restarted.";
    case "start_failed":
      return "The browser host could not start.";
    default:
      return "The browser host is unavailable.";
  }
}

function makeCapability(
  state: BrowserHostCapability["state"],
  reason: BrowserHostCapability["reason"],
  message: string,
): BrowserHostCapability {
  return browserHostCapabilitySchema.parse({
    state,
    reason,
    message: message.slice(0, 500),
  });
}

function metadataKey(metadata: WorkerBrowserMetadata | null): string {
  if (!metadata) return "none";
  return JSON.stringify({
    protocolVersion: metadata.protocolVersion,
    hostPackage: metadata.hostPackage,
    browser: metadata.browser,
  });
}

function setupCapability(setup: BrowserHostSetup): BrowserHostCapability {
  const reason = setup.need === "libraries" ? "missing_libraries" : "sandbox_unavailable";
  return makeCapability(
    "unavailable",
    reason,
    `The browser host requires setup (${setup.need}): run \`${setup.command}\`.`,
  );
}

class EnvironmentSupervisor {
  readonly environmentId: string;
  private readonly paths: WorkerBrowserPaths;
  private readonly options: WorkerBrowserRuntimeOptions;
  private readonly getProbe: (force: boolean) => Promise<BrowserHostProbeResult>;
  private readonly emit: () => void;
  private client: WorkerBrowserHostClient | undefined;
  private clientMetadataKey: string | undefined;
  private connected = false;
  private starting: Promise<WorkerBrowserHostClient> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private restartAttempt = 0;
  private desired = false;
  private stopping = false;
  private state: BrowserHostCapability | null = null;

  constructor(
    environmentId: string,
    paths: WorkerBrowserPaths,
    options: WorkerBrowserRuntimeOptions,
    getProbe: (force: boolean) => Promise<BrowserHostProbeResult>,
    emit: () => void,
  ) {
    this.environmentId = environmentId;
    this.paths = paths;
    this.options = options;
    this.getProbe = getProbe;
    this.emit = emit;
  }

  get unavailable(): BrowserHostCapability | null {
    return this.state;
  }

  private setState(capability: BrowserHostCapability | null): void {
    this.state = capability;
    this.emit();
  }

  private environmentRoot(): string {
    return this.paths.environmentRoot(this.environmentId);
  }

  private pidFile(): string {
    return this.paths.pidFile(this.environmentId);
  }

  private async writePid(pid: number | undefined): Promise<void> {
    if (pid === undefined) return;
    await mkdir(dirname(this.pidFile()), { recursive: true, mode: 0o700 });
    await writeFile(this.pidFile(), `${pid}\n`, { mode: 0o600 });
  }

  private async removePid(pid: number | undefined): Promise<void> {
    try {
      const raw = await readFile(this.pidFile(), "utf8");
      if (pid === undefined || Number.parseInt(raw.trim(), 10) === pid)
        await rm(this.pidFile(), { force: true });
    } catch {}
  }

  private clearRestart(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer || !this.desired) return;
    const delays = this.options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS;
    const index = Math.min(this.restartAttempt, delays.length - 1);
    const delay = delays[index] ?? 250;
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.restart();
    }, delay);
    this.restartTimer.unref();
  }

  private async disposeClient(): Promise<void> {
    const old = this.client;
    const oldPid = old?.pid;
    this.client = undefined;
    this.clientMetadataKey = undefined;
    this.connected = false;
    if (old) await old.stop().catch(() => undefined);
    await this.removePid(oldPid);
  }

  private async startClient(probe: BrowserHostProbeResult): Promise<WorkerBrowserHostClient> {
    const installed = probe.installed;
    if (
      probe.capability.state !== "ready" ||
      !installed ||
      !probe.hostEntryPath ||
      !probe.browserExecutablePath
    ) {
      if (probe.setup) throw new WorkerBrowserSetupRequiredError(probe.setup);
      throw new WorkerBrowserUnavailableError(
        probe.capability.message ?? "The browser host is not ready.",
      );
    }
    const key = metadataKey(installed);
    if (this.client && this.connected && this.client.running && this.clientMetadataKey === key)
      return this.client;
    await this.disposeClient();
    this.clearRestart();
    const client = new WorkerBrowserHostClient({
      environmentId: this.environmentId,
      runtimeRoot: this.environmentRoot(),
      entryPath: probe.hostEntryPath,
      hostVersion: installed.hostPackage.version,
      browserVersion: installed.browser.version,
      executablePath: probe.browserExecutablePath,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: this.options.startupTimeoutMs }
        : {}),
      ...(this.options.stopTimeoutMs !== undefined
        ? { stopTimeoutMs: this.options.stopTimeoutMs }
        : {}),
      ...(this.options.spawn ? { spawn: this.options.spawn } : {}),
      onExit: (info) => this.handleExit(client, info),
    });
    this.client = client;
    this.clientMetadataKey = key;
    this.connected = false;
    try {
      await client.start();
      this.connected = true;
      await this.writePid(client.pid);
    } catch (error) {
      if (this.client === client) {
        this.client = undefined;
        this.clientMetadataKey = undefined;
        this.connected = false;
      }
      await client.stop().catch(() => undefined);
      await this.removePid(client.pid);
      if (error instanceof WorkerBrowserSetupRequiredError) {
        this.setState(setupCapability(error.setup));
        throw error;
      }
      if (this.state === null || this.state.reason !== "crashed")
        this.setState(
          makeCapability("unavailable", "start_failed", capabilityMessage("start_failed")),
        );
      throw new WorkerBrowserUnavailableError(
        error instanceof Error ? error.message : String(error),
      );
    }
    this.restartAttempt = 0;
    if (this.state !== null) this.setState(null);
    return client;
  }

  private ensureClient(probe: BrowserHostProbeResult): Promise<WorkerBrowserHostClient> {
    if (
      this.client &&
      this.connected &&
      this.client.running &&
      this.clientMetadataKey === metadataKey(probe.installed)
    )
      return Promise.resolve(this.client);
    if (this.starting) return this.starting;
    const starting = this.startClient(probe);
    this.starting = starting;
    void starting.then(
      () => {
        if (this.starting === starting) this.starting = undefined;
      },
      () => {
        if (this.starting === starting) this.starting = undefined;
      },
    );
    return starting;
  }

  private handleExit(
    client: WorkerBrowserHostClient,
    info: {
      readonly pid: number | undefined;
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly setup: BrowserHostSetup | undefined;
      readonly expected: boolean;
    },
  ): void {
    const wasConnected = this.connected;
    if (this.client === client) {
      this.client = undefined;
      this.clientMetadataKey = undefined;
      this.connected = false;
    }
    void this.removePid(info.pid);
    if (!wasConnected || this.stopping || info.expected) return;
    if (info.setup) {
      this.setState(setupCapability(info.setup));
      return;
    }
    const detail = `The browser host exited unexpectedly (code ${info.code ?? "null"}, signal ${info.signal ?? "none"}).`;
    this.setState(makeCapability("unavailable", "crashed", detail));
    this.scheduleRestart();
  }

  private async restart(): Promise<void> {
    if (this.stopping || !this.desired) return;
    let probe: BrowserHostProbeResult;
    try {
      probe = await this.getProbe(true);
    } catch {
      this.setState(
        makeCapability("unavailable", "start_failed", capabilityMessage("start_failed")),
      );
      this.scheduleRestart();
      return;
    }
    if (probe.capability.state !== "ready" || !probe.installed) {
      if (probe.setup) this.setState(setupCapability(probe.setup));
      else this.setState(null);
      return;
    }
    try {
      await this.ensureClient(probe);
    } catch (error) {
      if (error instanceof WorkerBrowserSetupRequiredError) return;
      this.scheduleRestart();
    }
  }

  async request(
    probe: BrowserHostProbeResult,
    request: Parameters<WorkerBrowserHostClient["request"]>[0],
  ): Promise<unknown> {
    if (this.stopping) throw new WorkerBrowserUnavailableError("The browser host is stopping.");
    this.desired = true;
    this.clearRestart();
    try {
      const client = await this.ensureClient(probe);
      return await client.request(request);
    } catch (error) {
      if (error instanceof WorkerBrowserSetupRequiredError) throw error;
      if (error instanceof WorkerBrowserRemoteError) throw error;
      if (
        !this.stopping &&
        !this.client &&
        !this.restartTimer &&
        this.state?.reason === "start_failed"
      )
        this.scheduleRestart();
      throw error instanceof WorkerBrowserUnavailableError
        ? error
        : new WorkerBrowserUnavailableError(error instanceof Error ? error.message : String(error));
    }
  }

  async stop(cleanupRuntime: boolean): Promise<void> {
    this.stopping = true;
    this.desired = false;
    this.clearRestart();
    const pid = this.client?.pid;
    const old = this.client;
    this.client = undefined;
    this.clientMetadataKey = undefined;
    this.connected = false;
    if (old) await old.stop().catch(() => undefined);
    await this.removePid(pid);
    if (cleanupRuntime)
      await rm(this.environmentRoot(), { recursive: true, force: true }).catch(() => undefined);
  }
}

export class WorkerBrowserRuntime {
  readonly options: WorkerBrowserRuntimeOptions;
  readonly paths: WorkerBrowserPaths;
  private readonly supervisors = new Map<string, EnvironmentSupervisor>();
  private probe: BrowserHostProbeResult | null = null;
  private lastEmitted: string | null = null;
  private stopping = false;

  constructor(options: WorkerBrowserRuntimeOptions) {
    this.options = options;
    this.paths = workerBrowserPaths(options.stateDir);
  }

  private probeOptions(): BrowserHostProbeOptions {
    return {
      stateDir: this.options.stateDir,
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
      ...(this.options.probeOptions ?? {}),
    };
  }

  private aggregate(): BrowserHostCapability {
    const base =
      this.probe?.capability ??
      makeCapability(
        "missing",
        "not_installed",
        "BrowserHost is not installed. Run `sprout-worker browser install` to install it.",
      );
    if (base.state !== "ready") return base;
    for (const supervisor of this.supervisors.values()) {
      if (supervisor.unavailable) return supervisor.unavailable;
    }
    return base;
  }

  private emit(): void {
    const capability = this.aggregate();
    const serialized = JSON.stringify(capability);
    if (serialized === this.lastEmitted) return;
    this.lastEmitted = serialized;
    this.options.onCapabilityChange?.(capability);
  }

  get capability(): BrowserHostCapability {
    return this.aggregate();
  }

  private async refreshProbe(force: boolean): Promise<BrowserHostProbeResult> {
    if (!force && this.probe) {
      const metadata = await readInstalledMetadata(this.paths);
      const failure = await readFailureStatus(this.paths);
      const current = this.probe;
      const metadataChanged = metadataKey(metadata) !== metadataKey(current.installed);
      const failureChanged =
        (failure?.reason ?? null) !==
        (current.capability.state === "unavailable" &&
        current.capability.reason !== "install_in_progress" &&
        current.capability.reason !== "missing_libraries" &&
        current.capability.reason !== "sandbox_unavailable" &&
        current.capability.reason !== "start_failed" &&
        current.capability.reason !== "crashed" &&
        current.capability.reason !== "unhealthy"
          ? current.capability.reason
          : null);
      if (!metadataChanged && !failureChanged && current.capability.state !== "installing")
        return current;
    }
    this.probe = await probeBrowserHost(this.probeOptions());
    this.emit();
    return this.probe;
  }

  async initialize(): Promise<BrowserHostCapability> {
    await this.refreshProbe(true);
    return this.aggregate();
  }

  async currentCapability(force = false): Promise<BrowserHostCapability> {
    await this.refreshProbe(force);
    return this.aggregate();
  }

  private async supervisorFor(environmentId: string): Promise<EnvironmentSupervisor> {
    const existing = this.supervisors.get(environmentId);
    if (existing) return existing;
    const created = new EnvironmentSupervisor(
      environmentId,
      this.paths,
      this.options,
      (force) => this.refreshProbe(force),
      () => this.emit(),
    );
    this.supervisors.set(environmentId, created);
    return created;
  }

  async request(
    environmentId: string,
    request: Parameters<WorkerBrowserHostClient["request"]>[0],
  ): Promise<unknown> {
    if (this.stopping)
      throw new WorkerBrowserUnavailableError("The browser host runtime is stopping.");
    const probe = await this.refreshProbe(false);
    if (probe.capability.state !== "ready" || !probe.installed) {
      if (probe.setup) throw new WorkerBrowserSetupRequiredError(probe.setup);
      throw new WorkerBrowserUnavailableError(
        probe.capability.message ?? "The browser host is not installed or not ready.",
      );
    }
    const supervisor = await this.supervisorFor(environmentId);
    return supervisor.request(probe, request);
  }

  async stopEnvironment(environmentId: string, cleanupRuntime = true): Promise<void> {
    const supervisor = this.supervisors.get(environmentId);
    if (!supervisor) return;
    this.supervisors.delete(environmentId);
    await supervisor.stop(cleanupRuntime);
    this.emit();
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const supervisors = [...this.supervisors.values()];
    this.supervisors.clear();
    await Promise.all(supervisors.map((supervisor) => supervisor.stop(true)));
    this.emit();
  }
}

export async function handleBrowserControlCommand(
  runtime: WorkerBrowserRuntime,
  command: BrowserHostControlCommand,
): Promise<BrowserHostControlResult> {
  try {
    const result = await runtime.request(command.environmentId, command);
    return {
      requestId: command.requestId,
      ok: true,
      result: result === undefined ? null : result,
    };
  } catch (error) {
    if (error instanceof WorkerBrowserSetupRequiredError) {
      return {
        requestId: command.requestId,
        ok: false,
        error: {
          tag: "BrowserHostSetupRequiredError",
          message: error.message,
          setup: error.setup,
        },
      };
    }
    if (error instanceof WorkerBrowserRemoteError) {
      return {
        requestId: command.requestId,
        ok: false,
        error: {
          tag: error._tag,
          message: error.message,
          ...(error.detail === undefined ? {} : { detail: error.detail }),
        },
      };
    }
    return {
      requestId: command.requestId,
      ok: false,
      error: {
        tag: "BrowserHostUnavailableError",
        message: error instanceof Error ? error.message : "The browser host is unavailable.",
      },
    };
  }
}

export { DEFAULT_SETUP };
