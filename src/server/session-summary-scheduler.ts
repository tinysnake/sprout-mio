import { eq } from "drizzle-orm";
import type { InheritedResources } from "../contracts/skill";
import type { SessionSummaryRunnerOutcome } from "../contracts/session-continuity";
import { SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS } from "../contracts/session-continuity";
import { db } from "../db";
import { agentRun, project } from "../db/schema";
import {
  claimSessionSummaryDispatch,
  finalizeSessionSummary,
  getSessionSummarySchedule,
  hasActiveRunForSide,
  listScheduledSessionSummaries,
  markSessionSummaryRequestSent,
  nextSessionSummaryDueAt,
  skipSessionSummarySchedule,
  type SessionSummaryJob,
} from "../domain/session-continuity";
import { onSchedulerChange } from "../domain/scheduler-signal";
import { resolve } from "node:path";
import { ensurePiSessionDirectory, PiSessionProcess } from "./pi-host/process";
import type { OpenSession } from "./pi-host/protocol";
import { resolveSideRuntime } from "./pi-host/side-runtime";
import { hostPiAgentDir, projectPiProfileDirectory } from "../lib/pi-instance-path";
import type { SchedulerClock } from "./scheduler";

const realClock: SchedulerClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

const SUMMARY_EXECUTION_TIMEOUT_MS = 120_000;
const SUMMARY_RETRY_HEARTBEAT_MS = 15_000;

export type SessionSummaryExecutor = (
  job: SessionSummaryJob,
  hooks: { onRequestSent: () => void },
) => Promise<SessionSummaryRunnerOutcome>;

export type SessionSummarySchedulerOptions = {
  clock?: SchedulerClock;
  execute?: SessionSummaryExecutor;
  /**
   * 发送前可选的本地上下文估算；只在能确认当前上下文低于 100K 时返回数字，
   * 拿不到新长度时返回 null（沿用最近一次已知输入量）。
   */
  estimateCurrentContextTokens?: (schedule: {
    instanceId: string;
    side: "chat" | "working";
    sessionId: string;
    chatId: string;
    projectId: string;
    replyRunId: string;
    inputTokens: number | null;
  }) => number | null | Promise<number | null>;
  onError?: (error: unknown) => void;
};

function resourcesOf(value: unknown): InheritedResources | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "disabled") return { kind: "disabled" };
  if (
    record.kind === "enabled" &&
    typeof record.skillRevision === "string" &&
    Array.isArray(record.skillPaths) &&
    record.skillPaths.every((path) => typeof path === "string") &&
    Array.isArray(record.promptPaths) &&
    record.promptPaths.every((path) => typeof path === "string")
  )
    return {
      kind: "enabled",
      skillRevision: record.skillRevision,
      skillPaths: record.skillPaths,
      promptPaths: record.promptPaths,
    };
  return null;
}

async function buildSummaryOpenSession(job: SessionSummaryJob, now: number): Promise<OpenSession> {
  const run = db.select().from(agentRun).where(eq(agentRun.id, job.replyRunId)).get();
  if (!run) throw new Error("摘要对应的原 run 不存在");
  const snapshot = run.configSnapshot;
  if (!snapshot) throw new Error("摘要对应的原 run 缺少配置快照");
  const projectRow = db
    .select({ createdBy: project.createdBy })
    .from(project)
    .where(eq(project.id, job.projectId))
    .get();
  if (!projectRow) throw new Error("摘要对应的 Project 不存在");
  let resources = resourcesOf(snapshot.resourcesInput);
  let projectExtensions = snapshot.projectExtensions;
  let projectMcpConfigPath = snapshot.projectMcpConfigPath;
  if (!resources || (job.side !== "chat" && projectMcpConfigPath === undefined)) {
    const sideRuntime = await resolveSideRuntime(job.side, job.projectId, {
      userId: projectRow.createdBy,
      requestId: `summary:${job.usageId}`,
    });
    resources ??= sideRuntime.resources;
    projectExtensions ??= sideRuntime.projectExtensions;
    projectMcpConfigPath ??= sideRuntime.projectMcpConfigPath;
  }
  const { sessionDirectory } = ensurePiSessionDirectory(job.scheduleInstanceId);
  return {
    type: "open",
    side: job.side,
    id: job.usageId,
    instanceId: job.scheduleInstanceId,
    sessionId: job.sessionId,
    sessionFile: snapshot.sessionFile,
    sessionDirectory,
    cwd: snapshot.cwd,
    agentDir: snapshot.resources?.hostAgentDir ?? hostPiAgentDir(),
    profileDir: snapshot.resources?.profileDir ?? projectPiProfileDirectory(job.projectId),
    extensionPath: resolve("pi/sprout-extension.ts"),
    resources,
    ...(projectExtensions ? { projectExtensions: [...projectExtensions] } : {}),
    ...(projectMcpConfigPath ? { projectMcpConfigPath } : {}),
    purpose: snapshot.purpose ?? "worker",
    profile: snapshot.profile,
    ...(snapshot.situation ? { situation: snapshot.situation } : {}),
    ...(snapshot.projectContext ? { projectContext: snapshot.projectContext } : {}),
    ...(snapshot.projectLead !== undefined ? { projectLead: snapshot.projectLead } : {}),
    ...(snapshot.chatSide ? { chatSide: snapshot.chatSide } : {}),
    remote: {
      endpoint: "http://127.0.0.1:1/api/remote/agent",
      secret: "A".repeat(43),
      expiresAt: new Date(now + 3_600_000).toISOString(),
      projectId: job.projectId,
    },
  };
}

function closeQuietly(process: PiSessionProcess | undefined): void {
  if (!process) return;
  void process.close().catch(() => {});
}

export function createSessionSummaryScheduler(options: SessionSummarySchedulerOptions = {}) {
  const time = options.clock ?? realClock;
  const report =
    options.onError ?? ((error) => console.error("[session-summary-scheduler]", error));
  const activeProcesses = new Set<PiSessionProcess>();
  let timer: unknown;
  let heartbeat: unknown;
  let started = false;
  let busy = false;
  let unsubscribe: (() => void) | undefined;
  const running = new Set<Promise<void>>();

  async function runPiHostSummary(
    job: SessionSummaryJob,
    hooks: { onRequestSent: () => void },
  ): Promise<SessionSummaryRunnerOutcome> {
    let process: PiSessionProcess | undefined;
    let requested = false;
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const openConfig = await buildSummaryOpenSession(job, time.now().getTime());
      process = new PiSessionProcess(job.usageId);
      activeProcesses.add(process);
      process.onSummaryRequested = () => {
        requested = true;
        hooks.onRequestSent();
      };
      await process.open(openConfig);
      const timeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          closeQuietly(process);
          reject(new Error("summary_timeout"));
        }, SUMMARY_EXECUTION_TIMEOUT_MS);
      });
      const result = await Promise.race([
        process.summarize({
          instruction: job.instruction,
          maxOutputTokens: job.maxOutputTokens,
        }),
        timeout,
      ]);
      if (!result.ok)
        return {
          requestSent: requested,
          ...(result.text !== undefined ? { text: result.text } : {}),
          ...(result.reports ? { reports: result.reports } : {}),
          ...(result.coverage ? { coverage: result.coverage } : {}),
          errorCode: result.errorCode ?? "summary_failed",
          errorMessage: result.errorMessage ?? "摘要模型没有给出可用结果",
        };
      return {
        requestSent: requested,
        text: result.text ?? "",
        ...(result.reports ? { reports: result.reports } : {}),
        ...(result.coverage ? { coverage: result.coverage } : {}),
      };
    } catch (error) {
      return {
        requestSent: requested,
        errorCode: timedOut
          ? "summary_timeout"
          : requested
            ? "summary_request_failed"
            : "summary_not_sent",
        errorMessage:
          error instanceof Error
            ? error.message
            : typeof error === "string"
              ? error
              : "摘要执行失败",
      };
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      if (process) activeProcesses.delete(process);
      closeQuietly(process);
    }
  }

  async function runClaimedJob(job: SessionSummaryJob): Promise<void> {
    let sent = false;
    const markSent = () => {
      if (sent) return;
      sent = true;
      markSessionSummaryRequestSent(job.usageId, time.now().getTime());
    };
    const execute: SessionSummaryExecutor =
      options.execute ?? ((job, hooks) => runPiHostSummary(job, hooks));
    let outcome: SessionSummaryRunnerOutcome;
    try {
      outcome = await execute(job, { onRequestSent: markSent });
      if (outcome.requestSent !== false && !sent) markSent();
    } catch (error) {
      outcome = {
        requestSent: sent,
        errorCode: sent ? "summary_request_failed" : "summary_execution_failed",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    finalizeSessionSummary(
      job.usageId,
      { ...outcome, requestSent: outcome.requestSent ?? sent },
      time.now().getTime(),
    );
  }

  function track(job: SessionSummaryJob) {
    const task = runClaimedJob(job)
      .catch(report)
      .finally(() => {
        running.delete(task);
        rearm();
      });
    running.add(task);
  }

  function rearm() {
    if (!started) return;
    if (timer !== undefined) {
      time.clearTimeout(timer);
      timer = undefined;
    }
    const next = nextSessionSummaryDueAt();
    if (next === null) return;
    const now = time.now().getTime();
    // 执行中或待投递时到期项会留在队列里；用心跳节流，避免 0ms 忙循环。
    const delay = next <= now ? SUMMARY_RETRY_HEARTBEAT_MS : next - now;
    timer = time.setTimeout(
      () => {
        timer = undefined;
        void advance().catch(report);
      },
      Math.min(2_147_483_647, Math.max(0, delay)),
    );
  }

  async function advance() {
    if (!started || busy) return;
    busy = true;
    try {
      const candidates = listScheduledSessionSummaries(time.now().getTime());
      for (const schedule of candidates) {
        if (!started) break;
        const now = time.now().getTime();
        if (schedule.nextAttemptAt && schedule.nextAttemptAt.getTime() > now) continue;
        if (hasActiveRunForSide(schedule.instanceId, schedule.side)) continue;
        if (options.estimateCurrentContextTokens) {
          const estimate = await options.estimateCurrentContextTokens({
            instanceId: schedule.instanceId,
            side: schedule.side,
            sessionId: schedule.sessionId,
            chatId: schedule.chatId,
            projectId: schedule.projectId,
            replyRunId: schedule.replyRunId,
            inputTokens: schedule.inputTokens,
          });
          if (
            typeof estimate === "number" &&
            Number.isFinite(estimate) &&
            estimate < SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS
          ) {
            skipSessionSummarySchedule(
              schedule.instanceId,
              schedule.side,
              "context_below_threshold",
              time.now().getTime(),
            );
            continue;
          }
        }
        const fresh = getSessionSummarySchedule(schedule.instanceId, schedule.side);
        if (!fresh || fresh.state !== "scheduled") continue;
        const claimed = claimSessionSummaryDispatch({
          instanceId: schedule.instanceId,
          side: schedule.side,
          now: time.now().getTime(),
        });
        if (!claimed || "skipped" in claimed) continue;
        track(claimed);
      }
    } finally {
      busy = false;
      rearm();
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      unsubscribe = onSchedulerChange(rearm);
      heartbeat = time.setInterval?.(() => {
        void advance().catch(report);
      }, SUMMARY_RETRY_HEARTBEAT_MS);
      void advance().catch(report);
    },
    stop() {
      started = false;
      unsubscribe?.();
      unsubscribe = undefined;
      if (timer !== undefined) time.clearTimeout(timer);
      timer = undefined;
      if (heartbeat !== undefined) time.clearInterval?.(heartbeat);
      heartbeat = undefined;
      for (const process of activeProcesses) void process.close().catch(() => {});
      activeProcesses.clear();
    },
    advance,
    whenIdle: async () => {
      await Promise.all(running);
    },
    rearm,
  };
}

export type SessionSummaryScheduler = ReturnType<typeof createSessionSummaryScheduler>;
