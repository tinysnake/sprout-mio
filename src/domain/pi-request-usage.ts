import { and, asc, eq } from "drizzle-orm";
import {
  piRequestUsageReportSchema,
  type PiRequestUsageReport,
} from "../contracts/pi-request-usage";
import type { WakeUsageLink } from "../contracts/session-continuity";
import { db, sqlite } from "../db";
import { agentRun, piRequestUsage } from "../db/schema";
import { linkFirstBusinessRequest } from "./session-continuity";

export class PiRequestUsageError extends Error {
  constructor(
    readonly code: "run_not_found" | "invalid_report",
    message: string,
  ) {
    super(message);
    this.name = "PiRequestUsageError";
  }
}

/**
 * 持久化 runner 上报的实际模型请求用量。
 * 以 (runId, turnIndex, requestIndex) 去重，重复帧与 settle/failure 全量补发不会双记；
 * 关联身份取 run 行自身记录，不信任上报方额外字段。
 */
export function recordPiRequestUsage(
  runId: string,
  reports: readonly PiRequestUsageReport[],
  now = new Date(),
  wakeLink?: WakeUsageLink,
): number {
  if (reports.length === 0) return 0;
  if (!runId) throw new PiRequestUsageError("run_not_found", "缺少 run 身份");
  return sqlite.transaction(() => {
    const run = db
      .select({
        id: agentRun.id,
        instanceId: agentRun.instanceId,
        side: agentRun.side,
        sessionId: agentRun.sessionId,
        projectId: agentRun.projectId,
        chatId: agentRun.chatId,
      })
      .from(agentRun)
      .where(eq(agentRun.id, runId))
      .get();
    if (!run) throw new PiRequestUsageError("run_not_found", "run 身份不存在，拒绝保存请求用量");
    let inserted = 0;
    for (const raw of reports) {
      const parsed = piRequestUsageReportSchema.safeParse(raw);
      if (!parsed.success) throw new PiRequestUsageError("invalid_report", "Pi 请求用量上报不合法");
      const report = parsed.data;
      const result = db
        .insert(piRequestUsage)
        .values({
          runId: run.id,
          instanceId: run.instanceId,
          side: run.side,
          sessionId: run.sessionId,
          projectId: run.projectId,
          chatId: run.chatId,
          turnIndex: report.turnIndex,
          requestIndex: report.requestIndex,
          assistantMessageId: report.assistantMessageId,
          provider: report.provider,
          model: report.model,
          requestedAt: report.requestedAt === null ? null : new Date(report.requestedAt),
          stopReason: report.stopReason,
          inputTokens: report.inputTokens,
          outputTokens: report.outputTokens,
          cacheReadTokens: report.cacheReadTokens,
          cacheWriteTokens: report.cacheWriteTokens,
          totalTokens: report.totalTokens,
          reasoningTokens: report.reasoningTokens,
          costInput: report.costInput,
          costOutput: report.costOutput,
          costCacheRead: report.costCacheRead,
          costCacheWrite: report.costCacheWrite,
          costTotal: report.costTotal,
          costTotalFromProvider: report.costTotalFromProvider,
          costSource: report.costSource,
          recordedAt: now,
        })
        .onConflictDoNothing()
        .run();
      inserted += result.changes;
    }
    if (wakeLink?.summaryId) {
      const first = db
        .select({
          runId: piRequestUsage.runId,
          turnIndex: piRequestUsage.turnIndex,
          requestIndex: piRequestUsage.requestIndex,
        })
        .from(piRequestUsage)
        .where(eq(piRequestUsage.runId, run.id))
        .orderBy(asc(piRequestUsage.turnIndex), asc(piRequestUsage.requestIndex))
        .get();
      if (first)
        linkFirstBusinessRequest({
          summaryId: wakeLink.summaryId,
          wakeAt: wakeLink.wakeAt,
          switchDecision: wakeLink.switchDecision,
          runId: first.runId,
          turnIndex: first.turnIndex,
          requestIndex: first.requestIndex,
          now: now.getTime(),
        });
    }
    return inserted;
  })();
}

export function listPiRequestUsage(runId: string): (PiRequestUsageReport & {
  runId: string;
  instanceId: string;
  side: "working" | "chat";
  sessionId: string;
  projectId: string;
  chatId: string;
  recordedAt: string;
})[] {
  const rows = db
    .select()
    .from(piRequestUsage)
    .where(eq(piRequestUsage.runId, runId))
    .orderBy(piRequestUsage.turnIndex, piRequestUsage.requestIndex)
    .all();
  return rows.map((row: typeof piRequestUsage.$inferSelect) => ({
    runId: row.runId,
    instanceId: row.instanceId,
    side: row.side,
    sessionId: row.sessionId,
    projectId: row.projectId,
    chatId: row.chatId,
    turnIndex: row.turnIndex,
    requestIndex: row.requestIndex,
    assistantMessageId: row.assistantMessageId,
    provider: row.provider,
    model: row.model,
    requestedAt: row.requestedAt ? row.requestedAt.getTime() : null,
    stopReason: row.stopReason,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    totalTokens: row.totalTokens,
    reasoningTokens: row.reasoningTokens,
    costInput: row.costInput,
    costOutput: row.costOutput,
    costCacheRead: row.costCacheRead,
    costCacheWrite: row.costCacheWrite,
    costTotal: row.costTotal,
    costTotalFromProvider: row.costTotalFromProvider,
    costSource: row.costSource,
    recordedAt: row.recordedAt.toISOString(),
  }));
}

export function readPiRequestUsage(runId: string, turnIndex: number, requestIndex: number) {
  return db
    .select()
    .from(piRequestUsage)
    .where(
      and(
        eq(piRequestUsage.runId, runId),
        eq(piRequestUsage.turnIndex, turnIndex),
        eq(piRequestUsage.requestIndex, requestIndex),
      ),
    )
    .get();
}
