import { eq } from "drizzle-orm";
import type { SessionSummaryRunnerOutcome } from "../contracts/session-continuity";
import { db } from "../db";
import { chat, chatCommandOperation } from "../db/schema";
import {
  completeManualCompressTarget,
  expireChatCommandOperations,
  failManualCompressOperation,
  finishManualCompressOperation,
  listRunnableManualCompressTargets,
  markManualSummaryRequestSent,
  type SessionSummaryJobShape,
} from "../domain/chat-command";
import { publishProjectChange } from "../domain/change-feed";
import { onSchedulerChange } from "../domain/scheduler-signal";
import { PiSessionProcess } from "./pi-host/process";
import { buildSummaryOpenSession } from "./session-summary-scheduler";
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

const EXECUTION_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 15_000;

export type ChatCommandSummaryExecutor = (
  job: SessionSummaryJobShape,
  hooks: { onRequestSent: () => void },
) => Promise<SessionSummaryRunnerOutcome>;

export type ChatCommandSchedulerOptions = {
  clock?: SchedulerClock;
  execute?: ChatCommandSummaryExecutor;
  onError?: (error: unknown) => void;
};

function closeQuietly(process: PiSessionProcess | undefined): void {
  void process?.close().catch(() => {});
}

export function createChatCommandScheduler(options: ChatCommandSchedulerOptions = {}) {
  const time = options.clock ?? realClock;
  const report = options.onError ?? ((error) => console.error("[chat-command-scheduler]", error));
  const activeProcesses = new Set<PiSessionProcess>();
  let timer: unknown;
  let heartbeat: unknown;
  let started = false;
  let busy = false;
  let unsubscribe: (() => void) | undefined;
  const running = new Set<Promise<void>>();
  const activeOps = new Set<string>();

  async function runPiHostSummary(
    job: SessionSummaryJobShape,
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
        }, EXECUTION_TIMEOUT_MS);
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

  async function runOperation(opId: string, jobs: SessionSummaryJobShape[]) {
    try {
      for (const job of jobs) {
        const fresh = db
          .select()
          .from(chatCommandOperation)
          .where(eq(chatCommandOperation.id, opId))
          .get();
        if (!fresh || fresh.state !== "running") break;
        if (fresh.deadlineAt.getTime() <= time.now().getTime()) {
          expireChatCommandOperations(time.now().getTime());
          break;
        }
        let sent = false;
        const markSent = () => {
          if (sent) return;
          sent = true;
          markManualSummaryRequestSent(opId, job.usageId, time.now().getTime());
        };
        const execute: ChatCommandSummaryExecutor =
          options.execute ?? ((target, hooks) => runPiHostSummary(target, hooks));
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
        const now = time.now().getTime();
        const op = db
          .select()
          .from(chatCommandOperation)
          .where(eq(chatCommandOperation.id, opId))
          .get();
        const payload = (op?.payload ?? {}) as { targets?: { summaryId: string }[] };
        const target = (payload.targets ?? []).find((t) => t.summaryId === job.usageId);
        if (!op || !target) continue;
        completeManualCompressTarget({
          opId,
          target: target as never,
          outcome: { ...outcome, requestSent: outcome.requestSent ?? sent },
          now,
        });
        const updated = db
          .select()
          .from(chatCommandOperation)
          .where(eq(chatCommandOperation.id, opId))
          .get();
        if (!updated || updated.state !== "running") {
          if (updated) signalOperationDone(updated.chatId);
          return;
        }
      }
      const finished = finishManualCompressOperation({ opId, now: time.now().getTime() });
      if (finished) signalOperationDone(finished.chatId);
    } catch (error) {
      try {
        const failed = failManualCompressOperation(opId, "internal_error", time.now().getTime());
        if (failed) signalOperationDone(failed.chatId);
      } catch (nested) {
        report(nested);
      }
      report(error);
    } finally {
      activeOps.delete(opId);
    }
  }

  function signalOperationDone(chatId: string) {
    const row = db
      .select({ projectId: chat.projectId })
      .from(chat)
      .where(eq(chat.id, chatId))
      .get();
    if (row) publishProjectChange(row.projectId, chatId);
  }

  function track(opId: string, jobs: SessionSummaryJobShape[]) {
    activeOps.add(opId);
    const task = runOperation(opId, jobs)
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
    const now = time.now().getTime();
    const ops = db
      .select({ deadlineAt: chatCommandOperation.deadlineAt })
      .from(chatCommandOperation)
      .where(eq(chatCommandOperation.state, "running"))
      .all();
    if (ops.length === 0) return;
    const next = Math.min(...ops.map((op: { deadlineAt: Date }) => op.deadlineAt.getTime()));
    const delay = Math.min(2_147_483_647, Math.max(0, next - now));
    timer = time.setTimeout(() => {
      timer = undefined;
      void advance().catch(report);
    }, delay);
  }

  async function advance() {
    if (!started || busy) return;
    busy = true;
    try {
      const now = time.now().getTime();
      expireChatCommandOperations(now);
      const jobsByOp = new Map<string, SessionSummaryJobShape[]>();
      for (const item of listRunnableManualCompressTargets(now)) {
        if (activeOps.has(item.op.id)) continue;
        const list = jobsByOp.get(item.op.id) ?? [];
        list.push(item.job);
        jobsByOp.set(item.op.id, list);
      }
      for (const [opId, jobs] of jobsByOp) {
        if (!started) break;
        if (activeOps.has(opId)) continue;
        // 只执行仍在 running 且未过期的操作。
        const fresh = db
          .select()
          .from(chatCommandOperation)
          .where(eq(chatCommandOperation.id, opId))
          .get();
        if (!fresh || fresh.state !== "running" || fresh.deadlineAt.getTime() <= now) continue;
        track(opId, jobs);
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
      unsubscribe = onSchedulerChange(() => {
        void advance().catch(report);
      });
      heartbeat = time.setInterval?.(() => {
        void advance().catch(report);
      }, HEARTBEAT_MS);
      void advance().catch(report);
      rearm();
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

export type ChatCommandScheduler = ReturnType<typeof createChatCommandScheduler>;
