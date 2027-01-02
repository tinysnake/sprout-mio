import { readFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import {
  piRequestUsageReportSchema,
  type PiRequestUsageReport,
} from "../contracts/pi-request-usage";
import type { AgentSide } from "../contracts/agent-execution";
import { ID_PREFIXES, newId } from "../contracts/ids";
import {
  SESSION_CACHE_LIFETIME_MS,
  SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS,
  SESSION_SUMMARY_MAX_OUTPUT_TOKENS,
  SESSION_SUMMARY_MIN_IDLE_MS,
  SESSION_SUMMARY_UNSENT_RETRY_MAX_MS,
  SESSION_SUMMARY_WINDOW_END_MS,
  type SessionHandoff,
  type SessionSummaryCoverage,
  type SessionSummaryRunnerInput,
  type SessionSwitchDecision,
  type SessionSummaryRunnerOutcome,
  type SessionSummaryScheduleState,
} from "../contracts/session-continuity";
import { db, sqlite } from "../db";
import {
  agentRun,
  agentSessionGeneration,
  agentSessionPointer,
  chatCommandOperation,
  message,
  piRequestUsage,
  sessionSummary,
  sessionSummarySchedule,
} from "../db/schema";
import { signalSchedulerChange } from "./scheduler-signal";
import { ensureSessionPointer, moveSessionPointer } from "./session-pointer";
import {
  buildSessionHandoff,
  type SessionHandoffGenerationInput,
  type SessionHandoffSummaryInput,
} from "./session-handoff";
import {
  SessionSummaryContentError,
  buildSessionSummaryInstruction,
  calculateExpectedReusableTokens,
  calculateReusableAnomaly,
  normalizeSessionSummaryOutput,
  parseSessionSummaryOutput,
  validateSummaryCoverage,
} from "./session-summary";

type ScheduleRow = typeof sessionSummarySchedule.$inferSelect;
type UsageRow = typeof sessionSummary.$inferSelect;
type LineageRow = typeof agentSessionGeneration.$inferSelect;

const ACTIVE_RUN_STATUSES = ["queued", "running"] as const;

function cacheExpiryForReply(replyEndedAt: number): number {
  return replyEndedAt + SESSION_CACHE_LIFETIME_MS;
}

function latestInputTokensOfRun(runId: string): number | null {
  const row = db
    .select({
      inputTokens: piRequestUsage.inputTokens,
      cacheReadTokens: piRequestUsage.cacheReadTokens,
      cacheWriteTokens: piRequestUsage.cacheWriteTokens,
    })
    .from(piRequestUsage)
    .where(eq(piRequestUsage.runId, runId))
    .orderBy(desc(piRequestUsage.turnIndex), desc(piRequestUsage.requestIndex))
    .get();
  if (
    !row ||
    row.inputTokens === null ||
    row.cacheReadTokens === null ||
    row.cacheWriteTokens === null
  )
    return null;
  return row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens;
}

export function hasActiveRunForSide(instanceId: string, side: AgentSide): boolean {
  return Boolean(
    db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(
        and(
          eq(agentRun.instanceId, instanceId),
          eq(agentRun.side, side),
          inArray(agentRun.status, [...ACTIVE_RUN_STATUSES]),
        ),
      )
      .get(),
  );
}

/**
 * 登记或补齐一个 session 代际。U4 新建 session 时用 registerNewSessionGeneration；
 * 当前 run 首次完成时由 recordMainReplyCompleted 自动登记。
 */
export function registerNewSessionGeneration(input: {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId: string;
  sessionFile?: string | null;
  previousSessionId?: string | null;
  startedAt?: number;
  now?: number;
}): LineageRow {
  const now = input.now ?? input.startedAt ?? new Date().getTime();
  return sqlite.transaction(() => {
    const existing = db
      .select()
      .from(agentSessionGeneration)
      .where(
        and(
          eq(agentSessionGeneration.instanceId, input.instanceId),
          eq(agentSessionGeneration.side, input.side),
          eq(agentSessionGeneration.sessionId, input.sessionId),
        ),
      )
      .get();
    if (existing) return existing;
    const latest = db
      .select()
      .from(agentSessionGeneration)
      .where(
        and(
          eq(agentSessionGeneration.instanceId, input.instanceId),
          eq(agentSessionGeneration.side, input.side),
        ),
      )
      .orderBy(desc(agentSessionGeneration.generation))
      .get();
    const previousSessionId =
      input.previousSessionId === undefined ? (latest?.sessionId ?? null) : input.previousSessionId;
    const generation = (latest?.generation ?? 0) + 1;
    return db
      .insert(agentSessionGeneration)
      .values({
        id: newId(ID_PREFIXES.sessionGeneration),
        instanceId: input.instanceId,
        side: input.side,
        chatId: input.chatId,
        projectId: input.projectId,
        sessionId: input.sessionId,
        generation,
        previousSessionId:
          previousSessionId && previousSessionId !== input.sessionId ? previousSessionId : null,
        sessionFile: input.sessionFile ?? null,
        startedAt: new Date(input.startedAt ?? now),
        lastReplyEndedAt: null,
        createdAt: new Date(now),
        updatedAt: new Date(now),
      })
      .returning()
      .get();
  })();
}

function registerCompletedGeneration(input: {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId: string;
  sessionFile: string | null;
  replyEndedAt: number;
  now: number;
}): LineageRow {
  const existing = db
    .select()
    .from(agentSessionGeneration)
    .where(
      and(
        eq(agentSessionGeneration.instanceId, input.instanceId),
        eq(agentSessionGeneration.side, input.side),
        eq(agentSessionGeneration.sessionId, input.sessionId),
      ),
    )
    .get();
  if (existing) {
    const lastReplyEndedAt = Math.max(
      existing.lastReplyEndedAt?.getTime() ?? 0,
      input.replyEndedAt,
    );
    return db
      .update(agentSessionGeneration)
      .set({
        lastReplyEndedAt: new Date(lastReplyEndedAt),
        ...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
        updatedAt: new Date(input.now),
      })
      .where(eq(agentSessionGeneration.id, existing.id))
      .returning()
      .get();
  }
  return registerNewSessionGeneration({
    instanceId: input.instanceId,
    side: input.side,
    chatId: input.chatId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    sessionFile: input.sessionFile,
    startedAt: input.now,
    now: input.now,
  });
}

export function recentSessionGenerations(
  instanceId: string,
  side: AgentSide,
  limit = 3,
): LineageRow[] {
  return db
    .select()
    .from(agentSessionGeneration)
    .where(
      and(eq(agentSessionGeneration.instanceId, instanceId), eq(agentSessionGeneration.side, side)),
    )
    .orderBy(desc(agentSessionGeneration.generation))
    .limit(limit)
    .all();
}

/** 从当前 session 沿 previousSessionId 回溯，遇到重置边界（null）即停，避免越过边界。 */
export function sessionGenerationChain(
  instanceId: string,
  side: AgentSide,
  sessionId: string,
  limit = 3,
): LineageRow[] {
  const chain: LineageRow[] = [];
  const seen = new Set<string>();
  let cursor: string | null = sessionId;
  while (cursor && chain.length < limit && !seen.has(cursor)) {
    seen.add(cursor);
    const row: typeof agentSessionGeneration.$inferSelect | undefined = db
      .select()
      .from(agentSessionGeneration)
      .where(
        and(
          eq(agentSessionGeneration.instanceId, instanceId),
          eq(agentSessionGeneration.side, side),
          eq(agentSessionGeneration.sessionId, cursor),
        ),
      )
      .orderBy(desc(agentSessionGeneration.generation))
      .get();
    if (!row) break;
    chain.push(row);
    cursor = row.previousSessionId;
  }
  return chain;
}

/** 是否有该 instance×side 所在 Chat 正在执行 chat 命令（手动压缩期间阻止自动摘要 dispatch）。 */
export function hasRunningChatCommandForSide(
  instanceId: string,
  side: AgentSide,
  now?: number,
): boolean {
  const pointer = db
    .select({ chatId: agentSessionPointer.chatId })
    .from(agentSessionPointer)
    .where(and(eq(agentSessionPointer.instanceId, instanceId), eq(agentSessionPointer.side, side)))
    .get();
  if (!pointer) return false;
  const row = db
    .select({ id: chatCommandOperation.id, deadlineAt: chatCommandOperation.deadlineAt })
    .from(chatCommandOperation)
    .where(
      and(
        eq(chatCommandOperation.chatId, pointer.chatId),
        eq(chatCommandOperation.state, "running"),
      ),
    )
    .get();
  if (!row) return false;
  if (now !== undefined && row.deadlineAt.getTime() <= now) return false;
  return true;
}

export function currentSessionGeneration(input: {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId: string;
  sessionFile?: string | null;
  replyEndedAt: number;
  now: number;
}): LineageRow {
  return registerCompletedGeneration({
    instanceId: input.instanceId,
    side: input.side,
    chatId: input.chatId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    sessionFile: input.sessionFile ?? null,
    replyEndedAt: input.replyEndedAt,
    now: input.now,
  });
}

/**
 * 主模型正常答复结束：登记代际、写入新的 30 分钟缓存窗口，并按最近一次实际输入判断是否进入摘要候选。
 * 每个 instance×side 的上一轮计划被新一轮状态覆盖。
 */
export function recordMainReplyCompleted(input: {
  runId: string;
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId: string;
  sessionFile?: string | null;
  replyEndedAt: number;
}): ScheduleRow {
  const result = sqlite.transaction(() => {
    const replyEndedAt = input.replyEndedAt;
    currentSessionGeneration({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      sessionFile: input.sessionFile,
      replyEndedAt,
      now: replyEndedAt,
    });
    const inputTokens = latestInputTokensOfRun(input.runId);
    const eligible = inputTokens !== null && inputTokens >= SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS;
    const dueAt = replyEndedAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const expiresAt = replyEndedAt + SESSION_SUMMARY_WINDOW_END_MS;
    const values = {
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      replyRunId: input.runId,
      replyEndedAt: new Date(replyEndedAt),
      dueAt: new Date(dueAt),
      expiresAt: new Date(expiresAt),
      cacheValidUntil: new Date(cacheExpiryForReply(replyEndedAt)),
      state: (eligible ? "scheduled" : "skipped") as SessionSummaryScheduleState,
      inputTokens,
      reason: eligible ? null : inputTokens === null ? "input_unknown" : "below_threshold",
      summaryId: null,
      dispatchedAt: null,
      nextAttemptAt: eligible ? new Date(dueAt) : null,
      unsentFailures: 0,
      updatedAt: new Date(replyEndedAt),
    };
    return db
      .insert(sessionSummarySchedule)
      .values(values)
      .onConflictDoUpdate({
        target: [sessionSummarySchedule.instanceId, sessionSummarySchedule.side],
        set: {
          chatId: values.chatId,
          projectId: values.projectId,
          sessionId: values.sessionId,
          replyRunId: values.replyRunId,
          replyEndedAt: values.replyEndedAt,
          dueAt: values.dueAt,
          expiresAt: values.expiresAt,
          cacheValidUntil: values.cacheValidUntil,
          state: values.state,
          inputTokens: values.inputTokens,
          reason: values.reason,
          summaryId: values.summaryId,
          dispatchedAt: values.dispatchedAt,
          nextAttemptAt: values.nextAttemptAt,
          unsentFailures: values.unsentFailures,
          updatedAt: values.updatedAt,
        },
      })
      .returning()
      .get();
  })();
  signalSchedulerChange();
  return result;
}

export function getSessionSummarySchedule(
  instanceId: string,
  side: AgentSide,
): ScheduleRow | undefined {
  return db
    .select()
    .from(sessionSummarySchedule)
    .where(
      and(eq(sessionSummarySchedule.instanceId, instanceId), eq(sessionSummarySchedule.side, side)),
    )
    .get();
}

export function listScheduledSessionSummaries(now: number): ScheduleRow[] {
  return db
    .select()
    .from(sessionSummarySchedule)
    .where(
      and(
        eq(sessionSummarySchedule.state, "scheduled"),
        lte(sessionSummarySchedule.nextAttemptAt, new Date(now)),
      ),
    )
    .orderBy(asc(sessionSummarySchedule.nextAttemptAt))
    .all();
}

export function nextSessionSummaryDueAt(): number | null {
  const row = db
    .select({ next: sql<number | null>`min(${sessionSummarySchedule.nextAttemptAt})` })
    .from(sessionSummarySchedule)
    .where(eq(sessionSummarySchedule.state, "scheduled"))
    .get();
  return row?.next ?? null;
}

export function cancelUnsentSessionSummaries(
  filter: { chatId?: string; instanceId?: string; side?: AgentSide },
  reason: string,
  now: number,
): number {
  if (!filter.chatId && !filter.instanceId)
    throw new Error("取消摘要计划必须给出 chatId 或 instanceId");
  const conditions = [eq(sessionSummarySchedule.state, "scheduled")];
  if (filter.chatId) conditions.push(eq(sessionSummarySchedule.chatId, filter.chatId));
  if (filter.instanceId) conditions.push(eq(sessionSummarySchedule.instanceId, filter.instanceId));
  if (filter.side) conditions.push(eq(sessionSummarySchedule.side, filter.side));
  const changed = db
    .update(sessionSummarySchedule)
    .set({
      state: "canceled",
      reason,
      nextAttemptAt: null,
      updatedAt: new Date(now),
    })
    .where(and(...conditions))
    .run().changes;
  if (changed) signalSchedulerChange();
  return changed;
}

export function skipSessionSummarySchedule(
  instanceId: string,
  side: AgentSide,
  reason: string,
  now: number,
): boolean {
  const changed = db
    .update(sessionSummarySchedule)
    .set({
      state: "skipped",
      reason,
      nextAttemptAt: null,
      updatedAt: new Date(now),
    })
    .where(
      and(
        eq(sessionSummarySchedule.instanceId, instanceId),
        eq(sessionSummarySchedule.side, side),
        eq(sessionSummarySchedule.state, "scheduled"),
      ),
    )
    .run().changes;
  if (changed) signalSchedulerChange();
  return changed > 0;
}

function replyBodyOfRun(runId: string): string {
  const run = db
    .select({ assistantMessageId: agentRun.assistantMessageId })
    .from(agentRun)
    .where(eq(agentRun.id, runId))
    .get();
  if (!run?.assistantMessageId) return "";
  return (
    db
      .select({ body: message.body })
      .from(message)
      .where(eq(message.id, run.assistantMessageId))
      .get()?.body ?? ""
  );
}

export type SessionSummaryJob = SessionSummaryRunnerInput & {
  expectedReusableTokens: number;
  generation: number;
};

/**
 * 在窗口内把 scheduled 计划推进为一次真实的摘要请求。
 * 返回 null 表示当前不满足条件（未到期、执行中、错过窗口、门槛/上下文已低于门槛）。
 */
export function claimSessionSummaryDispatch(input: {
  instanceId: string;
  side: AgentSide;
  now: number;
}): SessionSummaryJob | { skipped: string } | null {
  const { instanceId, side, now } = input;
  return sqlite.transaction(() => {
    const schedule = getSessionSummarySchedule(instanceId, side);
    if (!schedule || schedule.state !== "scheduled") return null;
    const nextAttemptAt = schedule.nextAttemptAt?.getTime() ?? schedule.dueAt.getTime();
    if (nextAttemptAt > now) return null;
    if (hasActiveRunForSide(instanceId, side)) return null;
    if (hasRunningChatCommandForSide(instanceId, side, now)) return null;
    const replyEndedAt = schedule.replyEndedAt.getTime();
    const dueAt = schedule.dueAt.getTime();
    const expiresAt = schedule.expiresAt.getTime();
    if (now < dueAt) return null;
    if (now > expiresAt) {
      db.update(sessionSummarySchedule)
        .set({
          state: "skipped",
          reason: "missed_window",
          nextAttemptAt: null,
          updatedAt: new Date(now),
        })
        .where(
          and(
            eq(sessionSummarySchedule.instanceId, instanceId),
            eq(sessionSummarySchedule.side, side),
            eq(sessionSummarySchedule.state, "scheduled"),
          ),
        )
        .run();
      return { skipped: "missed_window" };
    }
    if (
      schedule.inputTokens === null ||
      schedule.inputTokens < SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS
    ) {
      db.update(sessionSummarySchedule)
        .set({
          state: "skipped",
          reason: "below_threshold",
          nextAttemptAt: null,
          updatedAt: new Date(now),
        })
        .where(
          and(
            eq(sessionSummarySchedule.instanceId, instanceId),
            eq(sessionSummarySchedule.side, side),
            eq(sessionSummarySchedule.state, "scheduled"),
          ),
        )
        .run();
      return { skipped: "below_threshold" };
    }
    const lineage = currentSessionGeneration({
      instanceId,
      side,
      chatId: schedule.chatId,
      projectId: schedule.projectId,
      sessionId: schedule.sessionId,
      sessionFile: null,
      replyEndedAt,
      now,
    });
    const previousSessionId = lineage.previousSessionId;
    const instruction = buildSessionSummaryInstruction({ previousSessionId });
    const lastReplyText = replyBodyOfRun(schedule.replyRunId);
    const expectedReusableTokens = calculateExpectedReusableTokens({
      originalInputTokens: schedule.inputTokens,
      lastReplyText,
      instruction,
    });
    const id = newId(ID_PREFIXES.sessionSummary);
    db.insert(sessionSummary)
      .values({
        id,
        instanceId,
        side,
        chatId: schedule.chatId,
        projectId: schedule.projectId,
        sessionId: schedule.sessionId,
        replyRunId: schedule.replyRunId,
        generation: lineage.generation,
        previousSessionId,
        provider: null,
        model: null,
        status: "dispatched",
        replyEndedAt: new Date(replyEndedAt),
        dispatchedAt: new Date(now),
        requestedAt: null,
        originalInputTokens: schedule.inputTokens,
        expectedReusableTokens,
        requestInputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        totalTokens: null,
        reasoningTokens: null,
        costInput: null,
        costOutput: null,
        costCacheRead: null,
        costCacheWrite: null,
        costTotal: null,
        costTotalFromProvider: null,
        costSource: "unknown",
        reusableAnomaly: null,
        coverageEntryId: null,
        coverageLine: null,
        coverageAt: null,
        detailedSummary: null,
        briefSummary: null,
        detailedTokens: null,
        briefTokens: null,
        relationPreviousSessionId: null,
        relationScore: null,
        errorCode: null,
        errorMessage: null,
        wakeAt: null,
        switchDecision: null,
        firstBusinessRunId: null,
        firstBusinessTurnIndex: null,
        firstBusinessRequestIndex: null,
        createdAt: new Date(now),
        updatedAt: new Date(now),
      })
      .run();
    db.update(sessionSummarySchedule)
      .set({
        state: "dispatched",
        summaryId: id,
        dispatchedAt: new Date(now),
        nextAttemptAt: null,
        reason: null,
        updatedAt: new Date(now),
      })
      .where(
        and(
          eq(sessionSummarySchedule.instanceId, instanceId),
          eq(sessionSummarySchedule.side, side),
          eq(sessionSummarySchedule.state, "scheduled"),
        ),
      )
      .run();
    return {
      usageId: id,
      scheduleInstanceId: instanceId,
      side,
      sessionId: schedule.sessionId,
      chatId: schedule.chatId,
      projectId: schedule.projectId,
      replyRunId: schedule.replyRunId,
      instruction,
      maxOutputTokens: SESSION_SUMMARY_MAX_OUTPUT_TOKENS,
      previousSessionId,
      expectedReusableTokens,
      generation: lineage.generation,
    };
  })();
}

export function markSessionSummaryRequestSent(usageId: string, sentAt: number): boolean {
  return sqlite.transaction(() => {
    const row = db.select().from(sessionSummary).where(eq(sessionSummary.id, usageId)).get();
    if (!row || row.status !== "dispatched") return false;
    const effectiveSentAt = Math.max(sentAt, row.dispatchedAt.getTime());
    db.update(sessionSummary)
      .set({ requestedAt: new Date(effectiveSentAt), updatedAt: new Date(effectiveSentAt) })
      .where(and(eq(sessionSummary.id, usageId), sql`${sessionSummary.requestedAt} is null`))
      .run();
    db.update(sessionSummarySchedule)
      .set({
        cacheValidUntil: new Date(effectiveSentAt + SESSION_CACHE_LIFETIME_MS),
        updatedAt: new Date(effectiveSentAt),
      })
      .where(
        and(
          eq(sessionSummarySchedule.instanceId, row.instanceId),
          eq(sessionSummarySchedule.side, row.side),
          eq(sessionSummarySchedule.summaryId, usageId),
        ),
      )
      .run();
    return true;
  })();
}

export type FinalizedSessionSummary =
  | {
      ok: true;
      usage: UsageRow;
      schedule: ScheduleRow | undefined;
    }
  | {
      ok: false;
      usage: UsageRow;
      schedule: ScheduleRow | undefined;
      couldRetry: boolean;
    };

function normalizeUsageReport(
  reports: readonly PiRequestUsageReport[] | undefined,
): PiRequestUsageReport | null {
  if (!reports?.length) return null;
  const parsed = piRequestUsageReportSchema.safeParse(reports[0]);
  return parsed.success ? parsed.data : null;
}

export function finalizeSessionSummary(
  usageId: string,
  outcome: SessionSummaryRunnerOutcome,
  now: number,
): FinalizedSessionSummary | null {
  const result = sqlite.transaction(() => {
    const usage = db.select().from(sessionSummary).where(eq(sessionSummary.id, usageId)).get();
    if (!usage) return null;
    if (usage.status !== "dispatched") return null;
    const schedule = getSessionSummarySchedule(usage.instanceId, usage.side);
    const matchesSchedule = schedule?.summaryId === usageId;
    const replyEndedAt = usage.replyEndedAt.getTime();
    const expiresAt = replyEndedAt + SESSION_SUMMARY_WINDOW_END_MS;

    if (outcome.requestSent === false) {
      const errorCode = outcome.errorCode?.trim() || "summary_request_not_sent";
      const errorMessage = outcome.errorMessage?.trim() || "本地确认摘要请求未发出";
      const failed = db
        .update(sessionSummary)
        .set({
          status: "failed",
          errorCode,
          errorMessage: errorMessage.slice(0, 4000),
          updatedAt: new Date(now),
        })
        .where(eq(sessionSummary.id, usageId))
        .returning()
        .get();
      let couldRetry = false;
      if (matchesSchedule && schedule && schedule.state === "dispatched") {
        const failures = schedule.unsentFailures + 1;
        const delay = Math.min(
          SESSION_SUMMARY_UNSENT_RETRY_MAX_MS,
          1000 * 2 ** Math.min(20, failures - 1),
        );
        const retryAt = Math.max(schedule.dueAt.getTime(), now + delay);
        if (retryAt <= expiresAt) {
          couldRetry = true;
          db.update(sessionSummarySchedule)
            .set({
              state: "scheduled",
              summaryId: null,
              dispatchedAt: null,
              nextAttemptAt: new Date(retryAt),
              unsentFailures: failures,
              reason: "retry_after_unsent",
              cacheValidUntil: new Date(cacheExpiryForReply(replyEndedAt)),
              updatedAt: new Date(now),
            })
            .where(
              and(
                eq(sessionSummarySchedule.instanceId, usage.instanceId),
                eq(sessionSummarySchedule.side, usage.side),
              ),
            )
            .run();
        } else {
          db.update(sessionSummarySchedule)
            .set({
              state: "skipped",
              summaryId: null,
              dispatchedAt: null,
              nextAttemptAt: null,
              unsentFailures: failures,
              reason: "missed_window",
              cacheValidUntil: new Date(cacheExpiryForReply(replyEndedAt)),
              updatedAt: new Date(now),
            })
            .where(
              and(
                eq(sessionSummarySchedule.instanceId, usage.instanceId),
                eq(sessionSummarySchedule.side, usage.side),
              ),
            )
            .run();
        }
      }
      return {
        ok: false as const,
        usage: failed,
        schedule: getSessionSummarySchedule(usage.instanceId, usage.side),
        couldRetry,
      };
    }

    const report = normalizeUsageReport(outcome.reports);
    const requestedAt =
      usage.requestedAt?.getTime() ?? (outcome.requestSent ? usage.dispatchedAt.getTime() : null);
    const effectiveSentAt = requestedAt ?? usage.dispatchedAt.getTime();
    const cacheValidUntil = requestedAt
      ? effectiveSentAt + SESSION_CACHE_LIFETIME_MS
      : cacheExpiryForReply(replyEndedAt);
    const anomaly = calculateReusableAnomaly(
      usage.expectedReusableTokens,
      report?.cacheReadTokens ?? null,
    );
    const reportFields = {
      provider: report && report.provider !== "unknown" ? report.provider : null,
      model: report && report.model !== "unknown" ? report.model : null,
      requestInputTokens: report?.inputTokens ?? null,
      outputTokens: report?.outputTokens ?? null,
      cacheReadTokens: report?.cacheReadTokens ?? null,
      cacheWriteTokens: report?.cacheWriteTokens ?? null,
      totalTokens: report?.totalTokens ?? null,
      reasoningTokens: report?.reasoningTokens ?? null,
      costInput: report?.costInput ?? null,
      costOutput: report?.costOutput ?? null,
      costCacheRead: report?.costCacheRead ?? null,
      costCacheWrite: report?.costCacheWrite ?? null,
      costTotal: report?.costTotal ?? null,
      costTotalFromProvider: report?.costTotalFromProvider ?? null,
      costSource: report?.costSource ?? "unknown",
      reusableAnomaly: anomaly,
    };
    const validCoverage = validateSummaryCoverage(outcome.coverage);

    let fail: { code: string; message: string } | null = null;
    let completed: {
      detailed: string;
      brief: string;
      detailedTokens: number;
      briefTokens: number;
      relationScore: number | null;
      coverage: SessionSummaryCoverage;
    } | null = null;
    if (outcome.errorCode)
      fail = {
        code: outcome.errorCode,
        message: outcome.errorMessage?.trim() || outcome.errorCode,
      };
    else if (typeof outcome.text !== "string" || !outcome.text.trim())
      fail = { code: "summary_output_missing", message: "摘要输出为空" };
    else if (!validCoverage)
      fail = { code: "coverage_uncertain", message: "无法确认摘要覆盖位置，丢弃结果" };
    else {
      try {
        const parsed = parseSessionSummaryOutput(outcome.text, {
          previousSessionId: usage.previousSessionId,
        });
        const normalized = normalizeSessionSummaryOutput(parsed, validCoverage);
        if (!normalized.ok) fail = { code: normalized.code, message: normalized.message };
        else
          completed = {
            detailed: normalized.detailed,
            brief: normalized.brief,
            detailedTokens: normalized.detailedTokens,
            briefTokens: normalized.briefTokens,
            relationScore: normalized.relationScore,
            coverage: validCoverage,
          };
      } catch (error) {
        if (error instanceof SessionSummaryContentError)
          fail = { code: error.code, message: error.message };
        else throw error;
      }
    }

    const updated = db
      .update(sessionSummary)
      .set({
        ...reportFields,
        ...(requestedAt ? { requestedAt: new Date(requestedAt) } : {}),
        ...(completed
          ? {
              status: "completed" as const,
              coverageEntryId: completed.coverage.entryId,
              coverageLine: completed.coverage.line ?? null,
              coverageAt: completed.coverage.at === null ? null : new Date(completed.coverage.at),
              detailedSummary: completed.detailed,
              briefSummary: completed.brief,
              detailedTokens: completed.detailedTokens,
              briefTokens: completed.briefTokens,
              relationPreviousSessionId: usage.previousSessionId,
              relationScore: completed.relationScore,
              errorCode: null,
              errorMessage: null,
            }
          : {
              status: "failed" as const,
              coverageEntryId: validCoverage?.entryId ?? null,
              coverageLine: validCoverage?.line ?? null,
              coverageAt:
                validCoverage?.at === null || validCoverage?.at === undefined
                  ? null
                  : new Date(validCoverage.at),
              detailedSummary: null,
              briefSummary: null,
              detailedTokens: null,
              briefTokens: null,
              relationPreviousSessionId: null,
              relationScore: null,
              errorCode: fail!.code,
              errorMessage: fail!.message.slice(0, 4000),
            }),
        updatedAt: new Date(now),
      })
      .where(eq(sessionSummary.id, usageId))
      .returning()
      .get();

    if (matchesSchedule && schedule) {
      db.update(sessionSummarySchedule)
        .set({
          state: completed ? "completed" : "failed",
          cacheValidUntil: new Date(cacheValidUntil),
          updatedAt: new Date(now),
        })
        .where(
          and(
            eq(sessionSummarySchedule.instanceId, usage.instanceId),
            eq(sessionSummarySchedule.side, usage.side),
          ),
        )
        .run();
    }
    return {
      ok: completed !== null,
      usage: updated,
      schedule: getSessionSummarySchedule(usage.instanceId, usage.side),
    } as FinalizedSessionSummary;
  })();
  signalSchedulerChange();
  return result;
}

/** runtime 恢复：已落 dispatched 的请求可能已经发出，不重试，保守按原答复时间算缓存。 */
export function recoverSessionContinuity(now = new Date().getTime()): number {
  const result = sqlite.transaction(() => {
    const rows = db
      .select()
      .from(sessionSummarySchedule)
      .where(eq(sessionSummarySchedule.state, "dispatched"))
      .all();
    let recovered = 0;
    for (const schedule of rows) {
      if (!schedule.summaryId) continue;
      const usage = db
        .select()
        .from(sessionSummary)
        .where(eq(sessionSummary.id, schedule.summaryId))
        .get();
      const requestedAt = usage?.requestedAt?.getTime() ?? null;
      if (usage && usage.status === "dispatched") {
        db.update(sessionSummary)
          .set({
            status: "failed",
            errorCode: "host_interrupted",
            errorMessage: "runtime 重启前摘要请求状态无法确认，本轮不重试",
            updatedAt: new Date(now),
          })
          .where(eq(sessionSummary.id, usage.id))
          .run();
      }
      db.update(sessionSummarySchedule)
        .set({
          state: "failed",
          cacheValidUntil: new Date(
            requestedAt
              ? requestedAt + SESSION_CACHE_LIFETIME_MS
              : cacheExpiryForReply(schedule.replyEndedAt.getTime()),
          ),
          updatedAt: new Date(now),
        })
        .where(
          and(
            eq(sessionSummarySchedule.instanceId, schedule.instanceId),
            eq(sessionSummarySchedule.side, schedule.side),
          ),
        )
        .run();
      recovered += 1;
    }
    return recovered;
  })();
  if (result) signalSchedulerChange();
  return result;
}

export function listSessionSummaries(filter: {
  instanceId?: string;
  side?: AgentSide;
  sessionId?: string;
  replyRunId?: string;
}): UsageRow[] {
  const conditions = [];
  if (filter.instanceId) conditions.push(eq(sessionSummary.instanceId, filter.instanceId));
  if (filter.side) conditions.push(eq(sessionSummary.side, filter.side));
  if (filter.sessionId) conditions.push(eq(sessionSummary.sessionId, filter.sessionId));
  if (filter.replyRunId) conditions.push(eq(sessionSummary.replyRunId, filter.replyRunId));
  return db
    .select()
    .from(sessionSummary)
    .where(conditions.length ? and(...conditions) : sql`1 = 1`)
    .orderBy(asc(sessionSummary.createdAt), asc(sessionSummary.id))
    .all();
}

export function latestValidSessionSummary(
  instanceId: string,
  side: AgentSide,
  sessionId?: string,
): UsageRow | undefined {
  const conditions = [
    eq(sessionSummary.instanceId, instanceId),
    eq(sessionSummary.side, side),
    eq(sessionSummary.status, "completed"),
  ];
  if (sessionId) conditions.push(eq(sessionSummary.sessionId, sessionId));
  return db
    .select()
    .from(sessionSummary)
    .where(and(...conditions))
    .orderBy(desc(sessionSummary.replyEndedAt), desc(sessionSummary.createdAt))
    .get();
}

export function sessionCacheWindow(
  instanceId: string,
  side: AgentSide,
): { cacheValidUntil: number; replyEndedAt: number; sessionId: string } | null {
  const row = getSessionSummarySchedule(instanceId, side);
  if (!row) return null;
  return {
    cacheValidUntil: row.cacheValidUntil.getTime(),
    replyEndedAt: row.replyEndedAt.getTime(),
    sessionId: row.sessionId,
  };
}

/** 原 session 删除时清除它的摘要、代际记录与计划，不留悬空摘要。 */
export function deleteSessionContinuity(sessionId: string): number {
  const result = sqlite.transaction(() => {
    const summaryIds = db
      .select({ id: sessionSummary.id })
      .from(sessionSummary)
      .where(eq(sessionSummary.sessionId, sessionId))
      .all()
      .map((row: { id: string }) => row.id);
    db.delete(sessionSummarySchedule).where(eq(sessionSummarySchedule.sessionId, sessionId)).run();
    if (summaryIds.length > 0)
      db.delete(sessionSummarySchedule)
        .where(inArray(sessionSummarySchedule.summaryId, summaryIds))
        .run();
    const deleted = db
      .delete(sessionSummary)
      .where(eq(sessionSummary.sessionId, sessionId))
      .run().changes;
    db.delete(agentSessionGeneration).where(eq(agentSessionGeneration.sessionId, sessionId)).run();
    db.update(agentSessionGeneration)
      .set({ previousSessionId: null })
      .where(eq(agentSessionGeneration.previousSessionId, sessionId))
      .run();
    return deleted;
  })();
  if (result) signalSchedulerChange();
  return result;
}

/** 首次业务请求绑定时严格只写一次；重复帧、重放或已关联过都不覆盖。 */
export function linkFirstBusinessRequest(input: {
  summaryId: string;
  wakeAt: number;
  switchDecision: string;
  runId: string;
  turnIndex: number;
  requestIndex: number;
  now?: number;
}): boolean {
  const now = input.now ?? input.wakeAt;
  const changed = db
    .update(sessionSummary)
    .set({
      wakeAt: new Date(input.wakeAt),
      switchDecision: input.switchDecision,
      firstBusinessRunId: input.runId,
      firstBusinessTurnIndex: input.turnIndex,
      firstBusinessRequestIndex: input.requestIndex,
      updatedAt: new Date(now),
    })
    .where(
      and(
        eq(sessionSummary.id, input.summaryId),
        isNull(sessionSummary.wakeAt),
        isNull(sessionSummary.switchDecision),
        isNull(sessionSummary.firstBusinessRunId),
        isNull(sessionSummary.firstBusinessTurnIndex),
        isNull(sessionSummary.firstBusinessRequestIndex),
      ),
    )
    .run().changes;
  return changed > 0;
}

function latestSessionSummaryRecord(
  instanceId: string,
  side: AgentSide,
  sessionId: string,
): UsageRow | undefined {
  return db
    .select()
    .from(sessionSummary)
    .where(
      and(
        eq(sessionSummary.instanceId, instanceId),
        eq(sessionSummary.side, side),
        eq(sessionSummary.sessionId, sessionId),
      ),
    )
    .orderBy(
      desc(sessionSummary.replyEndedAt),
      desc(sessionSummary.createdAt),
      desc(sessionSummary.id),
    )
    .get();
}

function handoffSummaryInput(row: UsageRow): SessionHandoffSummaryInput {
  return {
    id: row.id,
    status: row.status,
    sessionId: row.sessionId,
    reviewedGeneration: row.generation,
    detailedSummary: row.detailedSummary,
    briefSummary: row.briefSummary,
    detailedTokens: row.detailedTokens,
    briefTokens: row.briefTokens,
    coverageEntryId: row.coverageEntryId,
    coverageLine: row.coverageLine,
    coverageAt: row.coverageAt?.getTime() ?? null,
    previousSessionId: row.previousSessionId,
    relationPreviousSessionId: row.relationPreviousSessionId,
    relationScore: row.relationScore,
    replyEndedAt: row.replyEndedAt.getTime(),
  };
}

export type WakeSessionPlan = {
  decision: SessionSwitchDecision;
  reason: string;
  runId: string;
  previousSessionId: string;
  /** 本次 run 实际使用的 sessionId；switch_session 时为新 session。 */
  sessionId: string | null;
  handoff: SessionHandoff | null;
  /** 用于回写关联的摘要记录；没有可关联摘要时为 null。 */
  summaryId: string | null;
  wakeAt: number;
  /** 手动压缩已把指针切到新 session，仅需消费保存的交接材料。 */
  consumePendingHandoff?: boolean;
};

/** 用某个已完成摘要（自动或手动）和会话链构造交接材料；不修改数据库。 */
export function buildHandoffFromCompletedSummary(input: {
  instanceId: string;
  side: AgentSide;
  previousSessionId: string;
  summaryId: string;
  oldSessionFile: string | null;
  now: number;
}): { ok: true; handoff: SessionHandoff; summaryId: string } | { ok: false; reason: string } {
  const valid = latestValidSessionSummary(input.instanceId, input.side, input.previousSessionId);
  let summary: UsageRow | undefined;
  if (valid?.id === input.summaryId) summary = valid;
  else {
    const requested = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, input.summaryId))
      .get();
    if (
      requested &&
      requested.instanceId === input.instanceId &&
      requested.side === input.side &&
      requested.sessionId === input.previousSessionId &&
      requested.status === "completed"
    ) {
      summary = requested;
    }
  }
  if (!summary) return { ok: false, reason: "summary_unavailable" };
  const recent = sessionGenerationChain(input.instanceId, input.side, input.previousSessionId, 3);
  if (recent.length === 0 || recent[0]!.sessionId !== input.previousSessionId)
    return { ok: false, reason: "generation_missing" };
  const generations: SessionHandoffGenerationInput[] = [];
  for (let index = 0; index < recent.length; index += 1) {
    const generation = recent[index]!;
    const generationSummary =
      index === 0
        ? summary
        : latestValidSessionSummary(input.instanceId, input.side, generation.sessionId);
    generations.push({
      generation: generation.generation,
      sessionId: generation.sessionId,
      startedAt: generation.startedAt?.getTime() ?? null,
      replyEndedAt: generation.lastReplyEndedAt?.getTime() ?? null,
      summary: generationSummary ? handoffSummaryInput(generationSummary) : null,
    });
  }
  const file = input.oldSessionFile;
  if (!file || !existsSync(file)) return { ok: false, reason: "old_file_missing" };
  let oldSessionContent: string;
  try {
    oldSessionContent = readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: "old_file_missing" };
  }
  const built = buildSessionHandoff({
    previousSessionId: input.previousSessionId,
    summaryId: summary.id,
    oldSessionContent,
    generations,
    now: input.now,
  });
  if (!built.ok) return { ok: false, reason: built.reason };
  return { ok: true, handoff: built.handoff, summaryId: summary.id };
}

/**
 * 在新输入唤醒且没有其他活跃 run 时做 session 交接决策。
 * 失效缓存或任何材料不完整/不确定都返回 fallback_original，让原 session 用完整历史回答；
 * 不改数据库，切换由 applySessionSwitch 在 runner 成功打开新 session 后落库。
 */
export function planRunWakeSession(input: {
  runId: string;
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  previousSessionFile?: string | null;
  now: number;
  newSessionId?: string;
}): WakeSessionPlan {
  const run = db.select().from(agentRun).where(eq(agentRun.id, input.runId)).get();
  if (!run) throw new Error("Run 身份不存在，无法决定 session 交接");
  const previousSessionId = run.sessionId;
  const reuse = (reason: string, summaryId: string | null = null): WakeSessionPlan => ({
    decision: "reuse_session",
    reason,
    runId: run.id,
    previousSessionId,
    sessionId: previousSessionId,
    handoff: null,
    summaryId,
    wakeAt: input.now,
  });
  const fallback = (reason: string, summaryId: string | null): WakeSessionPlan => ({
    decision: "fallback_original",
    reason,
    runId: run.id,
    previousSessionId,
    sessionId: previousSessionId,
    handoff: null,
    summaryId,
    wakeAt: input.now,
  });
  const otherActive = db
    .select({ id: agentRun.id })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.instanceId, input.instanceId),
        eq(agentRun.side, input.side),
        inArray(agentRun.status, [...ACTIVE_RUN_STATUSES]),
        ne(agentRun.id, run.id),
      ),
    )
    .get();
  if (otherActive) return reuse("active_run_present");

  const pointer = ensureSessionPointer({
    instanceId: input.instanceId,
    side: input.side,
    chatId: input.chatId,
    projectId: input.projectId,
    sessionId: previousSessionId,
    now: input.now,
  });
  if (pointer.pendingHandoff && pointer.sessionId === previousSessionId) {
    return {
      decision: "switch_session",
      reason: "pending_manual_handoff",
      runId: run.id,
      previousSessionId: pointer.previousSessionId ?? previousSessionId,
      sessionId: pointer.sessionId,
      handoff: pointer.pendingHandoff,
      summaryId: pointer.pendingHandoffSummaryId,
      wakeAt: input.now,
      consumePendingHandoff: true,
    };
  }
  const window = sessionCacheWindow(input.instanceId, input.side);
  if (!window) return reuse("no_cache_window");
  if (window.sessionId !== previousSessionId) return reuse("session_mismatch");
  const valid = latestValidSessionSummary(input.instanceId, input.side, previousSessionId);
  const latest = latestSessionSummaryRecord(input.instanceId, input.side, previousSessionId);
  const associatedSummaryId = latest?.id ?? valid?.id ?? null;
  if (input.now < window.cacheValidUntil) {
    const currentFile = input.previousSessionFile ?? null;
    if (!currentFile || !existsSync(currentFile))
      return fallback("old_file_missing", associatedSummaryId);
    return reuse("cache_valid", associatedSummaryId);
  }

  if (!valid)
    return fallback(
      latest?.status === "failed" ? "summary_failed" : "summary_unavailable",
      latest?.id ?? null,
    );

  const recent = sessionGenerationChain(input.instanceId, input.side, previousSessionId, 3);
  if (recent.length === 0 || recent[0]!.sessionId !== previousSessionId)
    return fallback("generation_missing", valid.id);
  const generations: SessionHandoffGenerationInput[] = [];
  for (let index = 0; index < recent.length; index += 1) {
    const generation = recent[index]!;
    const summary =
      index === 0
        ? valid
        : latestValidSessionSummary(input.instanceId, input.side, generation.sessionId);
    generations.push({
      generation: generation.generation,
      sessionId: generation.sessionId,
      startedAt: generation.startedAt?.getTime() ?? null,
      replyEndedAt: generation.lastReplyEndedAt?.getTime() ?? null,
      summary: summary ? handoffSummaryInput(summary) : null,
    });
  }
  const file = input.previousSessionFile ?? null;
  if (!file || !existsSync(file)) return fallback("old_file_missing", valid.id);
  let oldSessionContent: string;
  try {
    oldSessionContent = readFileSync(file, "utf8");
  } catch {
    return fallback("old_file_missing", valid.id);
  }
  const built = buildSessionHandoff({
    previousSessionId,
    summaryId: valid.id,
    oldSessionContent,
    generations,
    now: input.now,
  });
  if (!built.ok) return fallback(built.reason, valid.id);
  const newSessionId = input.newSessionId ?? `ses_${randomUUID()}`;
  if (newSessionId === previousSessionId) return fallback("new_session_id_conflict", valid.id);
  return {
    decision: "switch_session",
    reason: "cache_expired_handoff_ready",
    runId: run.id,
    previousSessionId,
    sessionId: newSessionId,
    handoff: built.handoff,
    summaryId: valid.id,
    wakeAt: input.now,
  };
}

/** 上下文已超出模型上限时直接开启新 session；旧文件保留，无法再生成有效摘要。 */
export function resetSessionAfterContextOverflow(input: {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId: string;
  now: number;
}): string | null {
  const reset = sqlite.transaction(() => {
    const pointer = ensureSessionPointer({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      now: input.now,
    });
    if (pointer.sessionId !== input.sessionId) return null;
    const newSessionId = `ses_${randomUUID()}`;
    moveSessionPointer({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      previousSessionId: null,
      sessionId: newSessionId,
      pendingHandoff: null,
      pendingHandoffSummaryId: null,
      expectedSessionId: input.sessionId,
      now: input.now,
    });
    registerNewSessionGeneration({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: newSessionId,
      sessionFile: null,
      previousSessionId: null,
      startedAt: input.now,
      now: input.now,
    });
    cancelUnsentSessionSummaries(
      { instanceId: input.instanceId, side: input.side },
      "context_overflow",
      input.now,
    );
    return newSessionId;
  })();
  if (reset) signalSchedulerChange();
  return reset;
}

/** runner 成功打开新 session 后，把切换结果与代际关系原子落库；旧 session 文件不动。 */
export function applySessionSwitch(input: {
  runId: string;
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  previousSessionId: string;
  newSessionId: string;
  newSessionFile: string;
  startedAt: number;
  now: number;
}): void {
  if (!input.newSessionId || input.newSessionId === input.previousSessionId)
    throw new Error("新 session 身份无效");
  if (!input.newSessionFile) throw new Error("新 session 文件路径缺失");
  sqlite.transaction(() => {
    const run = db.select().from(agentRun).where(eq(agentRun.id, input.runId)).get();
    if (!run) throw new Error("Run 身份不存在，无法登记 session 切换");
    if (run.status !== "queued") throw new Error("只有排队中的 run 可以执行 session 切换");
    if (run.sessionId !== input.previousSessionId) throw new Error("Run 的旧 session 已变更");
    const updated = db
      .update(agentRun)
      .set({ sessionId: input.newSessionId })
      .where(
        and(
          eq(agentRun.id, input.runId),
          eq(agentRun.sessionId, input.previousSessionId),
          eq(agentRun.status, "queued"),
        ),
      )
      .returning({ id: agentRun.id })
      .get();
    if (!updated) throw new Error("Run 的 session 切换发生并发冲突");
    registerNewSessionGeneration({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: input.newSessionId,
      sessionFile: input.newSessionFile,
      previousSessionId: input.previousSessionId,
      startedAt: input.startedAt,
      now: input.now,
    });
    ensureSessionPointer({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: input.previousSessionId,
      now: input.now,
    });
    moveSessionPointer({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      previousSessionId: input.previousSessionId,
      sessionId: input.newSessionId,
      expectedSessionId: input.previousSessionId,
      now: input.now,
    });
  })();
  signalSchedulerChange();
}
