import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import {
  ASSISTANT_BRAIN_CANCEL_REASONS,
  ASSISTANT_BRAIN_MAX_ATTEMPTS,
  ASSISTANT_BRAIN_STOP_REASONS,
  addAssistantBrainUsage,
  assistantBrainAttemptSchema,
  assistantBrainBriefSchema,
  assistantBrainEventPayloadSchema,
  assistantBrainEventSchema,
  assistantBrainForegroundResultViewSchema,
  assistantBrainOverviewSchema,
  assistantBrainResultRecordSchema,
  assistantBrainResultSchema,
  assistantBrainResolvedModelSchema,
  assistantBrainResultSupersedeInputSchema,
  assistantBrainRetryDelayMs,
  assistantBrainSchema,
  assistantBrainSteerSchema,
  assistantBrainTaskSchema,
  assistantBrainTextSchema,
  assistantBrainUsageSchema,
  assistantThinkingSnapshotEffort,
  EMPTY_ASSISTANT_BRAIN_USAGE,
  enqueueAssistantBrainTaskInputSchema,
  resolveAssistantBrainProfile,
  type AssistantBrain,
  type AssistantBrainAttempt,
  type AssistantBrainCancelReason,
  type AssistantBrainEvent,
  type AssistantBrainEventPayload,
  type AssistantBrainFailure,
  type AssistantBrainForegroundResultView,
  type AssistantBrainOverview,
  type AssistantBrainResolvedModel,
  type AssistantBrainResult,
  type AssistantBrainResultDeliveryClaim,
  type AssistantBrainResultRecord,
  type AssistantBrainSteer,
  type AssistantBrainStopReason,
  type AssistantBrainTask,
  type AssistantBrainUsage,
  type AssistantProfileModelResolution,
} from "../contracts/assistant-brain";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import {
  agentProfile,
  agentRun,
  assistantBrain,
  assistantBrainAttempt,
  assistantBrainEvent,
  assistantBrainResult,
  assistantBrainSteer,
  assistantBrainTask,
  assistantBrainUsageReceipt,
  chat,
  chatEffectiveMember,
  collabParticipant,
  message,
  projectMember,
} from "../db/schema";

export class AssistantBrainError extends Error {
  constructor(
    readonly code: "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "AssistantBrainError";
  }
}

export type CompleteAssistantBrainAttemptInput = {
  attemptNumber: number;
  result: AssistantBrainResult;
  /** 本次尝试实际消费到的最新 steer 序号；没有 steer 时为 0。 */
  consumedSteerSequence: number;
  usage?: AssistantBrainUsage;
};

export type FailAssistantBrainAttemptInput = {
  attemptNumber: number;
  failure: AssistantBrainFailure;
  /** 本次尝试实际消费到的最新 steer 序号；没有 steer 时为 0。 */
  consumedSteerSequence: number;
  usage?: AssistantBrainUsage;
};

export type AssistantBrainAttemptOutcome = {
  outcome: "retrying" | "failed";
  task: AssistantBrainTask;
  attempt: AssistantBrainAttempt;
  nextAttemptAt: string | null;
};

let savepointCounter = 0;

function immediate<T>(operation: () => T): T {
  if (!sqlite.inTransaction) return sqlite.transaction(operation).immediate();
  // 已在外层事务内时使用 savepoint：核心写函数失败只回滚自己的部分，不能把半成品留给外层提交。
  const savepoint = `assistant_brain_savepoint_${++savepointCounter}`;
  sqlite.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = operation();
    sqlite.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    sqlite.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    sqlite.exec(`RELEASE SAVEPOINT ${savepoint}`);
    throw error;
  }
}

function usageFromRow(row: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}): AssistantBrainUsage {
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    totalTokens: row.totalTokens,
  };
}

function usageColumns(usage: AssistantBrainUsage) {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    totalTokens: usage.totalTokens,
  };
}

function toBrain(row: typeof assistantBrain.$inferSelect): AssistantBrain {
  return assistantBrainSchema.parse({
    id: row.id,
    assistantChatId: row.assistantChatId,
    projectId: row.projectId,
    agentProfileId: row.agentProfileId,
    createdAt: row.createdAt.toISOString(),
  });
}

function toTask(row: typeof assistantBrainTask.$inferSelect): AssistantBrainTask {
  return assistantBrainTaskSchema.parse({
    id: row.id,
    brainId: row.brainId,
    sequence: row.sequence,
    status: row.status,
    brief: row.brief,
    context: row.context,
    model: row.model,
    effort: row.effort,
    attemptCount: row.attemptCount,
    usage: usageFromRow(row),
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    cancelReason: row.cancelReason,
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  });
}

function toSteer(row: typeof assistantBrainSteer.$inferSelect): AssistantBrainSteer {
  return assistantBrainSteerSchema.parse({
    id: row.id,
    taskId: row.taskId,
    sequence: row.sequence,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  });
}

function toAttempt(row: typeof assistantBrainAttempt.$inferSelect): AssistantBrainAttempt {
  return assistantBrainAttemptSchema.parse({
    id: row.id,
    taskId: row.taskId,
    attemptNumber: row.attemptNumber,
    status: row.status,
    phase: row.phase,
    model: row.model,
    effort: row.effort,
    consumedSteerSequence: row.consumedSteerSequence,
    usage: usageFromRow(row),
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  });
}

function toEvent(row: typeof assistantBrainEvent.$inferSelect): AssistantBrainEvent {
  const payload = assistantBrainEventPayloadSchema.parse(row.payload);
  if (payload.taskId !== row.taskId) {
    throw new Error("事件 payload taskId 与记录不一致");
  }
  return assistantBrainEventSchema.parse({
    id: row.id,
    brainId: row.brainId,
    sequence: row.sequence,
    taskId: row.taskId,
    at: row.at.toISOString(),
    payload,
  });
}

function rawBrainByChat(assistantChatId: string) {
  return db
    .select()
    .from(assistantBrain)
    .where(eq(assistantBrain.assistantChatId, assistantChatId))
    .get();
}

function rawBrainById(brainId: string) {
  return db.select().from(assistantBrain).where(eq(assistantBrain.id, brainId)).get();
}

function rawTask(taskId: string) {
  return db.select().from(assistantBrainTask).where(eq(assistantBrainTask.id, taskId)).get();
}

function requireTask(taskId: string) {
  const row = rawTask(taskId);
  if (!row) throw new AssistantBrainError("not_found", "大脑任务不存在");
  return row;
}

function rawAttemptById(attemptId: string) {
  return db
    .select()
    .from(assistantBrainAttempt)
    .where(eq(assistantBrainAttempt.id, attemptId))
    .get();
}

function rawAttempt(taskId: string, attemptNumber: number) {
  return db
    .select()
    .from(assistantBrainAttempt)
    .where(
      and(
        eq(assistantBrainAttempt.taskId, taskId),
        eq(assistantBrainAttempt.attemptNumber, attemptNumber),
      ),
    )
    .get();
}

function attemptRowsForTask(taskId: string): (typeof assistantBrainAttempt.$inferSelect)[] {
  return db
    .select()
    .from(assistantBrainAttempt)
    .where(eq(assistantBrainAttempt.taskId, taskId))
    .orderBy(asc(assistantBrainAttempt.attemptNumber))
    .all();
}

function requireConsistentTaskAttemptModels(
  taskRow: typeof assistantBrainTask.$inferSelect,
  attempts = attemptRowsForTask(taskRow.id),
): void {
  if (
    attempts.some((attempt: typeof assistantBrainAttempt.$inferSelect) => {
      if (attempt.model !== taskRow.model || attempt.effort !== taskRow.effort) return true;
      // 只有排队阶段模型解析失败的终态允许缺失/不完整快照；一旦真实尝试过必须完整一致。
      const incomplete = taskRow.model === null || taskRow.effort === null;
      if (!incomplete) return false;
      return !(
        taskRow.status === "failed" &&
        taskRow.attemptCount === 1 &&
        attempt.attemptNumber === 1 &&
        attempt.status === "failed" &&
        attempt.startedAt.getTime() === taskRow.startedAt?.getTime() &&
        attempt.finishedAt?.getTime() === taskRow.finishedAt?.getTime()
      );
    })
  ) {
    throw new AssistantBrainError("conflict", "任务模型/effort 快照与尝试记录不一致");
  }
}

type ResultAssociationFields = {
  brainId: string;
  taskId: string;
  attemptId: string;
  consumedSteerSequence: number;
};

function resultAssociationValid(row: ResultAssociationFields): boolean {
  const task = rawTask(row.taskId);
  if (!task || task.brainId !== row.brainId || task.status !== "completed") return false;
  if (task.model === null || task.effort === null) return false;
  const attempt = rawAttemptById(row.attemptId);
  if (
    !attempt ||
    attempt.taskId !== row.taskId ||
    attempt.status !== "succeeded" ||
    attempt.attemptNumber !== task.attemptCount ||
    attempt.model !== task.model ||
    attempt.effort !== task.effort
  ) {
    return false;
  }
  const latest = db
    .select({ value: max(assistantBrainAttempt.attemptNumber) })
    .from(assistantBrainAttempt)
    .where(eq(assistantBrainAttempt.taskId, row.taskId))
    .get();
  if ((latest?.value ?? 0) !== attempt.attemptNumber) return false;
  const latestSteer = db
    .select({ value: max(assistantBrainSteer.sequence) })
    .from(assistantBrainSteer)
    .where(eq(assistantBrainSteer.taskId, row.taskId))
    .get();
  const currentSteerSequence = latestSteer?.value ?? 0;
  if (attempt.consumedSteerSequence !== currentSteerSequence) return false;
  return attempt.consumedSteerSequence === row.consumedSteerSequence;
}

type StoredResultRow = {
  id: string;
  brain_id: string;
  task_id: string;
  attempt_id: string;
  sequence: number;
  kind: string;
  content: string;
  consumed_steer_sequence: number;
  delivery_status: string;
  created_at: number;
  delivered_at: number | null;
  acknowledged_at: number | null;
  superseded_at: number | null;
  superseded_reason: string | null;
  answered_by_task_id: string | null;
  delivery_claim_run_id: string | null;
  claimed_at: number | null;
  delivered_message_id: string | null;
  legacy_delivery: number;
};

type StoredEventRow = {
  id: string;
  brain_id: string;
  task_id: string;
  sequence: number;
  at: number;
  payload: string;
};

const EVENT_PAYLOAD_KEYS: Record<AssistantBrainEventPayload["kind"], readonly string[]> = {
  task_queued: ["kind", "taskId", "taskSequence", "model", "effort"],
  task_started: ["kind", "taskId", "attemptNumber"],
  task_steered: ["kind", "taskId", "steerId", "steerSequence"],
  attempt_failed: ["kind", "taskId", "attemptNumber", "errorCode", "transient", "nextAttemptAt"],
  task_completed: ["kind", "taskId", "attemptNumber", "resultId", "resultKind", "resultSequence"],
  task_failed: ["kind", "taskId", "attemptCount", "errorCode", "errorMessage"],
  task_cancelled: ["kind", "taskId", "cancelReason"],
  result_delivered: ["kind", "taskId", "resultId", "resultSequence"],
  result_acknowledged: ["kind", "taskId", "resultId", "resultSequence"],
  result_superseded: ["kind", "taskId", "resultId", "resultSequence", "reason"],
};

function storedJsonObjectKeys(raw: string): { key: string; count: number }[] {
  return sqlite
    .prepare("SELECT key, count(*) AS count FROM json_each(?) GROUP BY key")
    .all(raw) as { key: string; count: number }[];
}

function storedJsonHasExactKeys(raw: string, expected: readonly string[]): boolean {
  let keys: { key: string; count: number }[];
  try {
    keys = storedJsonObjectKeys(raw);
  } catch {
    return false;
  }
  if (keys.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  return keys.every((entry) => expectedSet.has(entry.key) && entry.count === 1);
}

function parseStoredJsonObject(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== "string") throw new Error(`${label} 不是 JSON 文本`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} 不是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

function parseStoredResultContent(raw: unknown, columnKind: string): AssistantBrainResult {
  const parsed = parseStoredJsonObject(raw, "结果内容");
  if (!storedJsonHasExactKeys(raw as string, ["kind", "text"])) {
    throw new Error("结果内容键集合无效");
  }
  const result = assistantBrainResultSchema.parse(parsed);
  if (result.kind !== columnKind) {
    throw new Error("结果 kind 与内容不一致");
  }
  return result;
}

function parseStoredEventPayload(raw: unknown, taskId: string): AssistantBrainEventPayload {
  const parsed = parseStoredJsonObject(raw, "事件 payload");
  if (typeof parsed.kind === "string") {
    const expected = EVENT_PAYLOAD_KEYS[parsed.kind as AssistantBrainEventPayload["kind"]];
    if (expected && !storedJsonHasExactKeys(raw as string, expected)) {
      throw new Error("事件 payload 键集合无效");
    }
  }
  const payload = assistantBrainEventPayloadSchema.parse(parsed);
  if (payload.taskId !== taskId) {
    throw new Error("事件 payload taskId 与记录不一致");
  }
  return payload;
}

function timestampColumn(value: number, label: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${label} 不是有效时间`);
  return date.toISOString();
}

function nullableTimestampColumn(value: number | null, label: string): string | null {
  return value === null ? null : timestampColumn(value, label);
}

function storedResultFromRow(row: StoredResultRow): AssistantBrainResultRecord {
  const result = parseStoredResultContent(row.content, row.kind);
  return assistantBrainResultRecordSchema.parse({
    id: row.id,
    brainId: row.brain_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    sequence: row.sequence,
    result,
    consumedSteerSequence: row.consumed_steer_sequence,
    deliveryStatus: row.delivery_status,
    createdAt: timestampColumn(row.created_at, "created_at"),
    deliveredAt: nullableTimestampColumn(row.delivered_at, "delivered_at"),
    acknowledgedAt: nullableTimestampColumn(row.acknowledged_at, "acknowledged_at"),
    supersededAt: nullableTimestampColumn(row.superseded_at, "superseded_at"),
    supersededReason: row.superseded_reason,
    answeredByTaskId: row.answered_by_task_id,
  });
}

function storedResultAssociationValid(row: StoredResultRow): boolean {
  if (row.delivery_status === "delivered" || row.delivery_status === "acknowledged") {
    // 0081 之前的投递没有公开消息 id 列，迁移保留状态与时间并标记 legacy，不能按新绑定判损坏。
    if (row.legacy_delivery === 1) {
      if (row.delivered_message_id !== null || row.delivered_at === null) return false;
    } else {
      const presented = sqlite
        .prepare(`select 1 from message m join assistant_brain b
        on b.assistant_chat_id=m.chat_id and b.agent_profile_id=m.sender_id
        where b.id=? and m.id=? and m.sender_kind='agent'`)
        .get(row.brain_id, row.delivered_message_id);
      if (!presented) return false;
    }
  } else if (row.legacy_delivery !== 0) {
    return false;
  }
  return resultAssociationValid({
    brainId: row.brain_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    consumedSteerSequence: row.consumed_steer_sequence,
  });
}

function requireValidStoredResult(row: StoredResultRow): AssistantBrainResultRecord {
  if (!storedResultAssociationValid(row)) {
    throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
  }
  try {
    return storedResultFromRow(row);
  } catch {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
}

/**
 * 结果是否已经落后于这条 DM 的对话：任务来源 Human 与已被结果消费的 steer 来源
 * 都算已应用；其余更新的 Human 消息拦截 stale。内部 wake 不充当 Human 来源。
 */
export function assistantBrainResultFreshnessView(
  assistantChatId: string,
  result: AssistantBrainResultRecord,
): AssistantBrainForegroundResultView {
  const task = db
    .select({
      sequence: assistantBrainTask.sequence,
      brainId: assistantBrainTask.brainId,
      sourceMessageId: assistantBrainTask.sourceMessageId,
      sourceMessageRowid: assistantBrainTask.sourceMessageRowid,
    })
    .from(assistantBrainTask)
    .where(eq(assistantBrainTask.id, result.taskId))
    .get();
  if (!task || task.brainId !== result.brainId) {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
  const staleReasons: Array<"newer_human_message" | "newer_task"> = [];
  let staleSinceMessageId: string | null = null;
  const accountedIds = new Set<string>();
  let originRowid: number | undefined;
  if (task.sourceMessageId) {
    const sourceRow = sqlite
      .prepare(
        `select rowid as rowId from message where id = ? and chat_id = ? and sender_kind = 'human'`,
      )
      .get(task.sourceMessageId, assistantChatId) as { rowId: number } | undefined;
    if (sourceRow) {
      originRowid = Number(sourceRow.rowId);
      accountedIds.add(task.sourceMessageId);
    }
  }
  if (originRowid === undefined) originRowid = task.sourceMessageRowid;
  const consumedSources = sqlite
    .prepare(
      `select source_message_id as sourceMessageId from assistant_brain_steer
        where task_id = ? and sequence <= ? and source_message_id is not null`,
    )
    .all(result.taskId, result.consumedSteerSequence) as { sourceMessageId: string }[];
  for (const row of consumedSources) accountedIds.add(row.sourceMessageId);
  const accounted = [...accountedIds];
  if (originRowid !== undefined) {
    let query = `select id, rowid as rowId from message
      where chat_id = ? and sender_kind = 'human' and rowid > ?`;
    const params: Array<string | number> = [assistantChatId, originRowid];
    if (accounted.length > 0) {
      query += ` and id not in (${accounted.map(() => "?").join(", ")})`;
      params.push(...accounted);
    }
    query += " order by rowid desc limit 1";
    const latest = sqlite.prepare(query).get(...params) as
      | { id: string; rowId: number }
      | undefined;
    if (latest) {
      staleReasons.push("newer_human_message");
      staleSinceMessageId = latest.id;
    }
  } else {
    const latestHuman = sqlite
      .prepare(
        `select id, created_at as createdAt from message
          where chat_id = ? and sender_kind = 'human' order by rowid desc limit 1`,
      )
      .get(assistantChatId) as { id: string; createdAt: number } | undefined;
    if (
      latestHuman &&
      Number(latestHuman.createdAt) > Math.floor(new Date(result.createdAt).getTime() / 1000)
    ) {
      staleReasons.push("newer_human_message");
      staleSinceMessageId = latestHuman.id;
    }
  }
  const newerTask = db
    .select({ id: assistantBrainTask.id })
    .from(assistantBrainTask)
    .where(
      and(
        eq(assistantBrainTask.brainId, result.brainId),
        sql`${assistantBrainTask.sequence} > ${task.sequence}`,
      ),
    )
    .limit(1)
    .get();
  if (newerTask) staleReasons.push("newer_task");
  return assistantBrainForegroundResultViewSchema.parse({
    result,
    stale: staleReasons.length > 0,
    staleReasons,
    staleSinceMessageId,
  });
}

function storedEventFromRow(row: StoredEventRow): AssistantBrainEvent {
  const payload = parseStoredEventPayload(row.payload, row.task_id);
  return assistantBrainEventSchema.parse({
    id: row.id,
    brainId: row.brain_id,
    sequence: row.sequence,
    taskId: row.task_id,
    at: timestampColumn(row.at, "at"),
    payload,
  });
}

function rawStoredResultRows(assistantChatId: string, pendingOnly: boolean): StoredResultRow[] {
  const pendingFilter = pendingOnly ? "and r.delivery_status = 'pending'" : "";
  return sqlite
    .prepare(
      `SELECT r.* FROM assistant_brain_result r
       JOIN assistant_brain b ON b.id = r.brain_id
       WHERE b.assistant_chat_id = ? ${pendingFilter}
       ORDER BY r.sequence`,
    )
    .all(assistantChatId) as StoredResultRow[];
}

function rawStoredResultById(resultId: string): StoredResultRow | undefined {
  return sqlite.prepare("SELECT r.* FROM assistant_brain_result r WHERE r.id = ?").get(resultId) as
    | StoredResultRow
    | undefined;
}

function rawStoredResultByTaskId(taskId: string): StoredResultRow | undefined {
  return sqlite
    .prepare("SELECT r.* FROM assistant_brain_result r WHERE r.task_id = ?")
    .get(taskId) as StoredResultRow | undefined;
}

function rawStoredEventRows(assistantChatId: string): StoredEventRow[] {
  return sqlite
    .prepare(
      `SELECT e.* FROM assistant_brain_event e
       JOIN assistant_brain b ON b.id = e.brain_id
       WHERE b.assistant_chat_id = ?
       ORDER BY e.sequence`,
    )
    .all(assistantChatId) as StoredEventRow[];
}

function warnCorruptStoredRow(
  table: "assistant_brain_result" | "assistant_brain_event",
  id: string,
  reason: unknown,
): void {
  const detail = (reason instanceof Error ? reason.message : String(reason))
    .replace(/\s+/g, " ")
    .slice(0, 300);
  console.warn(`[assistant-brain] 忽略损坏的 ${table} 记录 ${id}: ${detail}`);
}

function releaseAnsweredQuestionForTask(taskId: string): void {
  const rows = db
    .select({ id: assistantBrainResult.id })
    .from(assistantBrainResult)
    .where(eq(assistantBrainResult.answeredByTaskId, taskId))
    .all();
  for (const row of rows) {
    const stored = rawStoredResultById(row.id);
    if (!stored) throw new AssistantBrainError("conflict", "大脑结果数据损坏");
    requireValidStoredResult(stored);
    if (stored.kind !== "question") {
      throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
    }
    db.update(assistantBrainResult)
      .set({ answeredByTaskId: null })
      .where(eq(assistantBrainResult.id, row.id))
      .run();
  }
}

function parseConsumedSteerSequence(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new AssistantBrainError("conflict", "steer 消费水位无效");
  }
  return value;
}

function requireConsumedLatestSteer(taskId: string, consumedSteerSequence: number): void {
  const last = db
    .select({ value: max(assistantBrainSteer.sequence) })
    .from(assistantBrainSteer)
    .where(eq(assistantBrainSteer.taskId, taskId))
    .get();
  const latest = last?.value ?? 0;
  if (consumedSteerSequence !== latest) {
    throw new AssistantBrainError("conflict", "尚未消费最新 steer 输入，不能提交本次尝试结果");
  }
}

/**
 * 活跃助理 DM 的结构条件与现有 assistantSource 一致：未归档、属人类 owner、仍有效且仍是
 * Project 成员的 assistant profile。这里只做领域结构校验；用户访问权限由 server 边界负责。
 */
export function requireActiveAssistantDm(assistantChatId: string) {
  const current = db.select().from(chat).where(eq(chat.id, assistantChatId)).get();
  if (
    !current ||
    current.kind !== "dm" ||
    current.archivedAt !== null ||
    current.ownerKind !== "human"
  ) {
    throw new AssistantBrainError("conflict", "助理 DM 当前不可用或已归档");
  }
  const profiles = db
    .select({ profile: agentProfile })
    .from(chatEffectiveMember)
    .innerJoin(agentProfile, eq(agentProfile.id, chatEffectiveMember.memberId))
    .innerJoin(
      projectMember,
      and(
        eq(projectMember.projectId, current.projectId),
        eq(projectMember.agentProfileId, agentProfile.id),
      ),
    )
    .where(
      and(
        eq(chatEffectiveMember.chatId, assistantChatId),
        eq(chatEffectiveMember.memberKind, "agent"),
        eq(agentProfile.purpose, "assistant"),
        eq(agentProfile.createdBy, current.createdBy),
      ),
    )
    .all()
    .map((row: { profile: typeof agentProfile.$inferSelect }) => row.profile);
  if (profiles.length !== 1) {
    throw new AssistantBrainError("conflict", "助理 DM 缺少唯一有效的 assistant profile");
  }
  return { current, profile: profiles[0] };
}

function appendBrainEvent(
  brainId: string,
  taskId: string,
  rawPayload: AssistantBrainEventPayload,
  at: Date,
): AssistantBrainEvent {
  const payload = assistantBrainEventPayloadSchema.parse(rawPayload);
  const last = db
    .select({ value: max(assistantBrainEvent.sequence) })
    .from(assistantBrainEvent)
    .where(eq(assistantBrainEvent.brainId, brainId))
    .get();
  const sequence = (last?.value ?? 0) + 1;
  const row = db
    .insert(assistantBrainEvent)
    .values({
      id: newId(ID_PREFIXES.assistantBrainEvent),
      brainId,
      taskId,
      sequence,
      at,
      payload,
    })
    .returning()
    .get();
  return toEvent(row);
}

function cancelTaskRow(
  taskRow: typeof assistantBrainTask.$inferSelect,
  reason: AssistantBrainCancelReason,
  at: Date,
): AssistantBrainTask {
  let taskUsage = usageFromRow(taskRow);
  if (taskRow.status === "running") {
    const runningAttempt = rawAttempt(taskRow.id, taskRow.attemptCount);
    if (runningAttempt?.status === "running") {
      taskUsage = addAssistantBrainUsage(taskUsage, usageFromRow(runningAttempt));
      db.update(assistantBrainAttempt)
        .set({
          status: "cancelled",
          finishedAt: at,
          errorCode: null,
          errorMessage: null,
        })
        .where(
          and(
            eq(assistantBrainAttempt.taskId, taskRow.id),
            eq(assistantBrainAttempt.attemptNumber, taskRow.attemptCount),
            eq(assistantBrainAttempt.status, "running"),
          ),
        )
        .run();
    }
  }
  const updated = db
    .update(assistantBrainTask)
    .set({
      status: "cancelled",
      finishedAt: at,
      nextAttemptAt: null,
      errorCode: null,
      errorMessage: null,
      cancelReason: reason,
      ...usageColumns(taskUsage),
      updatedAt: at,
    })
    .where(eq(assistantBrainTask.id, taskRow.id))
    .returning()
    .get();
  if (!updated) throw new AssistantBrainError("not_found", "大脑任务不存在");
  releaseAnsweredQuestionForTask(taskRow.id);
  appendBrainEvent(
    taskRow.brainId,
    taskRow.id,
    { kind: "task_cancelled", taskId: taskRow.id, cancelReason: reason },
    at,
  );
  return toTask(updated);
}

export function getAssistantBrain(assistantChatId: string): AssistantBrain | null {
  const row = rawBrainByChat(assistantChatId);
  return row ? toBrain(row) : null;
}

function rawBrainCollabChat(
  assistantChatId: string,
  projectId: string,
  agentProfileId: string,
): typeof chat.$inferSelect | undefined {
  return db
    .select({ chat })
    .from(chat)
    .innerJoin(collabParticipant, eq(collabParticipant.collabChatId, chat.id))
    .where(
      and(
        eq(chat.projectId, projectId),
        eq(chat.kind, "collab"),
        eq(chat.collabKind, "brain"),
        eq(collabParticipant.projectId, projectId),
        eq(collabParticipant.entryChatId, assistantChatId),
        eq(collabParticipant.endpointKind, "agent"),
        eq(collabParticipant.endpointProfileId, agentProfileId),
      ),
    )
    .get()?.chat;
}

/**
 * 每份助理大脑只挂一条稳定的 brain 协作记录，供助理 DM 右栏「协作」进入只读页。
 * 记录本身不写普通消息、不产生未读；任务状态由大脑任务表现算。
 */
function ensureBrainCollabChat(
  assistantChatId: string,
  current: typeof chat.$inferSelect,
  agentProfileId: string,
  now: Date,
): typeof chat.$inferSelect {
  const existing = rawBrainCollabChat(assistantChatId, current.projectId, agentProfileId);
  if (existing) return existing;
  const collabChatId = newId(ID_PREFIXES.collab);
  const created = db
    .insert(chat)
    .values({
      id: collabChatId,
      projectId: current.projectId,
      kind: "collab",
      collabKind: "brain",
      title: "大脑",
      ownerKind: "human",
      ownerId: current.createdBy,
      createdBy: current.createdBy,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  db.insert(collabParticipant)
    .values({
      id: newId(ID_PREFIXES.collabParticipant),
      collabChatId,
      projectId: current.projectId,
      side: "initiator",
      endpointKind: "agent",
      endpointProfileId: agentProfileId,
      entryChatId: assistantChatId,
      createdAt: now,
    })
    .run();
  return created;
}

/** 首次任务时懒创建；同一 DM 永远复用同一大脑记录，并挂一条稳定的 brain 协作记录。 */
export function ensureAssistantBrain(assistantChatId: string, now = new Date()): AssistantBrain {
  return immediate(() => {
    const { current, profile } = requireActiveAssistantDm(assistantChatId);
    const existing = rawBrainByChat(assistantChatId);
    if (existing) {
      if (existing.projectId !== current.projectId || existing.agentProfileId !== profile.id) {
        throw new AssistantBrainError("conflict", "大脑记录与助理身份不一致");
      }
      ensureBrainCollabChat(assistantChatId, current, profile.id, now);
      return toBrain(existing);
    }
    const row = db
      .insert(assistantBrain)
      .values({
        id: newId(ID_PREFIXES.assistantBrain),
        assistantChatId,
        projectId: current.projectId,
        agentProfileId: profile.id,
        createdAt: now,
      })
      .returning()
      .get();
    ensureBrainCollabChat(assistantChatId, current, profile.id, now);
    return toBrain(row);
  });
}

export function resolveAssistantBrainModelForChat(
  assistantChatId: string,
): AssistantProfileModelResolution {
  const { profile } = requireActiveAssistantDm(assistantChatId);
  return resolveAssistantBrainProfile(profile);
}

export function assistantBrainTaskDedupKey(
  rawInput: Parameters<typeof enqueueAssistantBrainTaskInputSchema.parse>[0],
): string {
  const input = enqueueAssistantBrainTaskInputSchema.parse(rawInput);
  const context = input.context.map((fact) => ({ source: fact.source, text: fact.text }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        brief: assistantBrainBriefSchema.parse(input.brief),
        context,
        replyToResultId: input.replyToResultId ?? null,
      }),
    )
    .digest("hex");
}

function requireHumanSourceMessage(
  assistantChatId: string,
  sourceMessageId: string,
  ownerId: string,
): { id: string; rowId: number; body: string } {
  const source = sqlite
    .prepare(
      "select id, body, rowid as rowId, chat_id as chatId, sender_kind as senderKind, sender_id as senderId from message where id = ?",
    )
    .get(sourceMessageId) as
    | {
        id: string;
        rowId: number;
        body: string;
        chatId: string;
        senderKind: string;
        senderId: string;
      }
    | undefined;
  if (!source || source.chatId !== assistantChatId) {
    throw new AssistantBrainError("not_found", "触发消息不属于该助理 DM");
  }
  if (source.senderKind !== "human" || source.senderId !== ownerId) {
    throw new AssistantBrainError("conflict", "触发消息必须是当前 Human 的公开消息");
  }
  return { id: source.id, rowId: Number(source.rowId), body: source.body };
}

export function enqueueAssistantBrainTask(
  assistantChatId: string,
  rawInput: Parameters<typeof enqueueAssistantBrainTaskInputSchema.parse>[0],
  now = new Date(),
  options: { sourceMessageId?: string } = {},
): AssistantBrainTask {
  const input = enqueueAssistantBrainTaskInputSchema.parse(rawInput);
  let brief = assistantBrainBriefSchema.parse(input.brief);
  const dedupKey = assistantBrainTaskDedupKey(input);
  return immediate(() => {
    const { current, profile } = requireActiveAssistantDm(assistantChatId);
    const existingBrain = rawBrainByChat(assistantChatId);
    if (
      existingBrain &&
      (existingBrain.projectId !== current.projectId || existingBrain.agentProfileId !== profile.id)
    ) {
      throw new AssistantBrainError("conflict", "大脑记录与助理身份不一致");
    }
    let sourceMessage: ReturnType<typeof requireHumanSourceMessage> | null = null;
    if (options.sourceMessageId) {
      sourceMessage = requireHumanSourceMessage(
        assistantChatId,
        options.sourceMessageId,
        current.createdBy,
      );
      if (input.replyToResultId) {
        brief = assistantBrainBriefSchema.parse(sourceMessage.body);
      }
      if (existingBrain) {
        const duplicate = db
          .select()
          .from(assistantBrainTask)
          .where(
            and(
              eq(assistantBrainTask.brainId, existingBrain.id),
              eq(assistantBrainTask.sourceMessageId, options.sourceMessageId),
              eq(assistantBrainTask.dedupKey, dedupKey),
            ),
          )
          .get();
        if (duplicate) {
          requireConsistentTaskAttemptModels(duplicate);
          return toTask(duplicate);
        }
      }
    }
    const resolution = resolveAssistantBrainProfile(profile);
    if (!resolution.enabled) {
      throw new AssistantBrainError("conflict", "当前 profile 不是 assistant，不能启用大脑");
    }
    // 所有可失败前置校验都在首次写入（含懒创建大脑）之前完成。
    let question: StoredResultRow | null = null;
    if (input.replyToResultId) {
      if (!existingBrain) {
        throw new AssistantBrainError("conflict", "只能回答本大脑中尚未回答的澄清问题");
      }
      if (!sourceMessage) {
        throw new AssistantBrainError("conflict", "回答澄清问题必须来自当前 Human 的公开消息");
      }
      const candidate = rawStoredResultById(input.replyToResultId);
      if (
        !candidate ||
        candidate.brain_id !== existingBrain.id ||
        candidate.kind !== "question" ||
        candidate.answered_by_task_id !== null ||
        candidate.delivery_status === "superseded" ||
        !storedResultAssociationValid(candidate)
      ) {
        throw new AssistantBrainError("conflict", "只能回答本大脑中尚未回答的澄清问题");
      }
      if (
        (candidate.delivery_status !== "delivered" &&
          candidate.delivery_status !== "acknowledged") ||
        !candidate.delivered_message_id
      ) {
        throw new AssistantBrainError("conflict", "澄清问题尚未公开呈现，不能回答");
      }
      const presented = sqlite
        .prepare(
          "select rowid as rowId, chat_id as chatId, sender_kind as senderKind from message where id = ?",
        )
        .get(candidate.delivered_message_id) as
        | { rowId: number; chatId: string; senderKind: string }
        | undefined;
      if (
        !presented ||
        presented.chatId !== assistantChatId ||
        presented.senderKind !== "agent" ||
        sourceMessage.rowId <= Number(presented.rowId)
      ) {
        throw new AssistantBrainError("conflict", "澄清问题必须在用户回复之前公开呈现");
      }
      try {
        storedResultFromRow(candidate);
      } catch {
        throw new AssistantBrainError("conflict", "大脑结果数据损坏");
      }
      question = candidate;
    }
    const brainRow =
      existingBrain ??
      db
        .insert(assistantBrain)
        .values({
          id: newId(ID_PREFIXES.assistantBrain),
          assistantChatId,
          projectId: current.projectId,
          agentProfileId: profile.id,
          createdAt: now,
        })
        .returning()
        .get();
    ensureBrainCollabChat(assistantChatId, current, profile.id, now);
    const model = resolution.brain.model;
    const effort = assistantThinkingSnapshotEffort(resolution.brain.thinking);
    const last = db
      .select({ value: max(assistantBrainTask.sequence) })
      .from(assistantBrainTask)
      .where(eq(assistantBrainTask.brainId, brainRow.id))
      .get();
    const sequence = (last?.value ?? 0) + 1;
    const taskId = newId(ID_PREFIXES.assistantBrainTask);
    const taskRow = db
      .insert(assistantBrainTask)
      .values({
        id: taskId,
        brainId: brainRow.id,
        sequence,
        status: "queued",
        brief,
        context: input.context,
        model,
        effort,
        attemptCount: 0,
        queuedAt: now,
        updatedAt: now,
        sourceMessageId: options.sourceMessageId ?? null,
        sourceMessageRowid:
          sourceMessage?.rowId ??
          (
            sqlite
              .prepare(
                "select coalesce(max(rowid), 0) as rowId from message where chat_id = ? and sender_kind = 'human'",
              )
              .get(assistantChatId) as { rowId: number }
          ).rowId,
        dedupKey,
      })
      .returning()
      .get();
    if (question) {
      const claimedQuestion = db
        .update(assistantBrainResult)
        .set({ answeredByTaskId: taskId })
        .where(
          and(
            eq(assistantBrainResult.id, question.id),
            isNull(assistantBrainResult.answeredByTaskId),
            sql`${assistantBrainResult.deliveryStatus} <> 'superseded'`,
          ),
        )
        .returning({ id: assistantBrainResult.id })
        .get();
      if (!claimedQuestion) {
        throw new AssistantBrainError("conflict", "只能回答本大脑中尚未回答的澄清问题");
      }
    }
    appendBrainEvent(
      brainRow.id,
      taskId,
      { kind: "task_queued", taskId, taskSequence: sequence, model, effort },
      now,
    );
    return toTask(taskRow);
  });
}

export function listAssistantBrainTasks(assistantChatId: string): AssistantBrainTask[] {
  return db
    .select({ task: assistantBrainTask })
    .from(assistantBrainTask)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainTask.brainId))
    .where(eq(assistantBrain.assistantChatId, assistantChatId))
    .orderBy(asc(assistantBrainTask.sequence))
    .all()
    .map((row: { task: typeof assistantBrainTask.$inferSelect }) => {
      requireConsistentTaskAttemptModels(row.task);
      return toTask(row.task);
    });
}

export function getAssistantBrainTask(taskId: string): AssistantBrainTask {
  const row = requireTask(taskId);
  requireConsistentTaskAttemptModels(row);
  return toTask(row);
}

export function getActiveAssistantBrainTask(assistantChatId: string): AssistantBrainTask | null {
  const row = db
    .select({ task: assistantBrainTask })
    .from(assistantBrainTask)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainTask.brainId))
    .where(
      and(
        eq(assistantBrain.assistantChatId, assistantChatId),
        inArray(assistantBrainTask.status, ["running", "retrying"]),
      ),
    )
    .orderBy(asc(assistantBrainTask.sequence))
    .get();
  if (!row) return null;
  requireConsistentTaskAttemptModels(row.task);
  return toTask(row.task);
}

export function nextQueuedAssistantBrainTask(assistantChatId: string): AssistantBrainTask | null {
  const row = db
    .select({ task: assistantBrainTask })
    .from(assistantBrainTask)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainTask.brainId))
    .where(
      and(
        eq(assistantBrain.assistantChatId, assistantChatId),
        eq(assistantBrainTask.status, "queued"),
      ),
    )
    .orderBy(asc(assistantBrainTask.sequence))
    .get();
  if (!row) return null;
  requireConsistentTaskAttemptModels(row.task);
  return toTask(row.task);
}

export function listAssistantBrainSteers(taskId: string): AssistantBrainSteer[] {
  return db
    .select()
    .from(assistantBrainSteer)
    .where(eq(assistantBrainSteer.taskId, taskId))
    .orderBy(asc(assistantBrainSteer.sequence))
    .all()
    .map(toSteer);
}

export function listAssistantBrainAttempts(taskId: string): AssistantBrainAttempt[] {
  const taskRow = rawTask(taskId);
  const rows = attemptRowsForTask(taskId);
  if (taskRow) requireConsistentTaskAttemptModels(taskRow, rows);
  return rows.map(toAttempt);
}

function requireActiveTaskBrain(taskRow: typeof assistantBrainTask.$inferSelect) {
  const brainRow = rawBrainById(taskRow.brainId);
  if (!brainRow) throw new AssistantBrainError("not_found", "大脑记录不存在");
  requireActiveAssistantDm(brainRow.assistantChatId);
  return brainRow;
}

function completeModelSnapshot(
  model: string | null | undefined,
  effort: string | null | undefined,
): { model: string; effort: string } | null {
  if (typeof model !== "string" || typeof effort !== "string") return null;
  const trimmedModel = model.trim();
  const trimmedEffort = effort.trim();
  if (
    trimmedModel.length < 1 ||
    trimmedModel.length > 200 ||
    trimmedEffort.length < 1 ||
    trimmedEffort.length > 200
  ) {
    return null;
  }
  return { model: trimmedModel, effort: trimmedEffort };
}

/**
 * 仅当大脑没有运行中/等待重试的任务时，按 FIFO 领取最早的 queued 任务并开始第 1 次尝试。
 * 当前任务取消或到终态后，宿主再次调用即可推进队列；排队项本身保持不变。
 */
export function claimNextAssistantBrainTask(
  assistantChatId: string,
  now = new Date(),
  rawResolved?: AssistantBrainResolvedModel | null,
  options?: { expectedTaskId?: string },
): { task: AssistantBrainTask; attempt: AssistantBrainAttempt } | null {
  const resolved =
    rawResolved == null ? null : assistantBrainResolvedModelSchema.parse(rawResolved);
  return immediate(() => {
    requireActiveAssistantDm(assistantChatId);
    const brainRow = rawBrainByChat(assistantChatId);
    if (!brainRow) return null;
    const active = db
      .select({ id: assistantBrainTask.id })
      .from(assistantBrainTask)
      .where(
        and(
          eq(assistantBrainTask.brainId, brainRow.id),
          inArray(assistantBrainTask.status, ["running", "retrying"]),
        ),
      )
      .get();
    if (active) return null;
    const next = db
      .select()
      .from(assistantBrainTask)
      .where(
        and(eq(assistantBrainTask.brainId, brainRow.id), eq(assistantBrainTask.status, "queued")),
      )
      .orderBy(asc(assistantBrainTask.sequence))
      .get();
    if (!next) return null;
    if (options?.expectedTaskId !== undefined && next.id !== options.expectedTaskId) {
      throw new AssistantBrainError("conflict", "排队队首已变化，需重新解析模型");
    }
    if (attemptRowsForTask(next.id).length > 0) {
      throw new AssistantBrainError("conflict", "排队任务存在不一致的历史尝试记录");
    }
    // 显式 profile 快照优先且不得被宿主解析值覆盖或混搭；缺失字段必须由宿主提供真实值。
    if (resolved !== null && next.model !== null && resolved.model !== next.model) {
      throw new AssistantBrainError("conflict", "任务模型快照与宿主解析模型不一致");
    }
    if (resolved !== null && next.effort !== null && resolved.effort !== next.effort) {
      throw new AssistantBrainError("conflict", "任务 effort 快照与宿主解析值不一致");
    }
    const snapshot = completeModelSnapshot(
      next.model ?? resolved?.model ?? null,
      next.effort ?? resolved?.effort ?? null,
    );
    if (!snapshot) {
      throw new AssistantBrainError(
        "conflict",
        "任务缺少完整的 model/effort 快照，宿主必须提供实际解析值",
      );
    }
    const taskRow = db
      .update(assistantBrainTask)
      .set({
        status: "running",
        attemptCount: 1,
        startedAt: now,
        finishedAt: null,
        nextAttemptAt: null,
        errorCode: null,
        errorMessage: null,
        cancelReason: null,
        model: snapshot.model,
        effort: snapshot.effort,
        updatedAt: now,
      })
      .where(eq(assistantBrainTask.id, next.id))
      .returning()
      .get();
    const attemptRow = db
      .insert(assistantBrainAttempt)
      .values({
        id: newId(ID_PREFIXES.assistantBrainAttempt),
        taskId: next.id,
        attemptNumber: 1,
        status: "running",
        model: snapshot.model,
        effort: snapshot.effort,
        startedAt: now,
      })
      .returning()
      .get();
    appendBrainEvent(
      next.brainId,
      next.id,
      { kind: "task_started", taskId: next.id, attemptNumber: 1 },
      now,
    );
    return { task: toTask(taskRow), attempt: toAttempt(attemptRow) };
  });
}

/** 重试到期后开始下一次尝试；模型/effort 继续使用入队快照，不因 profile 修改漂移。 */
export function startAssistantBrainAttempt(
  taskId: string,
  now = new Date(),
): { task: AssistantBrainTask; attempt: AssistantBrainAttempt } {
  return immediate(() => {
    const taskRow = requireTask(taskId);
    requireActiveTaskBrain(taskRow);
    if (taskRow.status !== "retrying" || taskRow.nextAttemptAt === null) {
      throw new AssistantBrainError("conflict", "只有等待重试的活跃任务可以开始下一次尝试");
    }
    if (taskRow.nextAttemptAt.getTime() > now.getTime()) {
      throw new AssistantBrainError("conflict", "重试尚未到期");
    }
    const snapshot = completeModelSnapshot(taskRow.model, taskRow.effort);
    if (!snapshot) {
      throw new AssistantBrainError("conflict", "任务缺少完整的 model/effort 快照，不能开始重试");
    }
    const attemptNumber = taskRow.attemptCount + 1;
    if (attemptNumber > ASSISTANT_BRAIN_MAX_ATTEMPTS) {
      throw new AssistantBrainError("conflict", "重试次数已达上限");
    }
    const priorAttempts = attemptRowsForTask(taskRow.id);
    if (
      priorAttempts.length !== taskRow.attemptCount ||
      priorAttempts.some(
        (attempt: typeof assistantBrainAttempt.$inferSelect, index: number) =>
          attempt.attemptNumber !== index + 1 ||
          attempt.model !== snapshot.model ||
          attempt.effort !== snapshot.effort,
      )
    ) {
      throw new AssistantBrainError("conflict", "任务模型/effort 快照与历史尝试不一致");
    }
    const updated = db
      .update(assistantBrainTask)
      .set({
        status: "running",
        attemptCount: attemptNumber,
        nextAttemptAt: null,
        errorCode: null,
        errorMessage: null,
        updatedAt: now,
      })
      .where(eq(assistantBrainTask.id, taskRow.id))
      .returning()
      .get();
    const attemptRow = db
      .insert(assistantBrainAttempt)
      .values({
        id: newId(ID_PREFIXES.assistantBrainAttempt),
        taskId: taskRow.id,
        attemptNumber,
        status: "running",
        model: snapshot.model,
        effort: snapshot.effort,
        startedAt: now,
      })
      .returning()
      .get();
    appendBrainEvent(
      taskRow.brainId,
      taskRow.id,
      { kind: "task_started", taskId: taskRow.id, attemptNumber },
      now,
    );
    return { task: toTask(updated), attempt: toAttempt(attemptRow) };
  });
}

export function appendAssistantBrainSteer(
  taskId: string,
  rawBody: string,
  now = new Date(),
  options: { sourceMessageId?: string } = {},
): AssistantBrainSteer {
  const body = assistantBrainTextSchema.parse(rawBody);
  return immediate(() => {
    const taskRow = requireTask(taskId);
    if (taskRow.status !== "running" && taskRow.status !== "retrying") {
      throw new AssistantBrainError("conflict", "只有活跃大脑任务可以追加 steer 输入");
    }
    if (options.sourceMessageId) {
      const brainRow = rawBrainById(taskRow.brainId);
      const currentChat = brainRow
        ? db.select().from(chat).where(eq(chat.id, brainRow.assistantChatId)).get()
        : undefined;
      if (!brainRow || !currentChat) {
        throw new AssistantBrainError("not_found", "大脑助理会话不存在");
      }
      requireHumanSourceMessage(
        brainRow.assistantChatId,
        options.sourceMessageId,
        currentChat.createdBy,
      );
    }
    const last = db
      .select({ value: max(assistantBrainSteer.sequence) })
      .from(assistantBrainSteer)
      .where(eq(assistantBrainSteer.taskId, taskId))
      .get();
    const sequence = (last?.value ?? 0) + 1;
    const row = db
      .insert(assistantBrainSteer)
      .values({
        id: newId(ID_PREFIXES.assistantBrainSteer),
        taskId,
        sequence,
        body,
        sourceMessageId: options.sourceMessageId ?? null,
        createdAt: now,
      })
      .returning()
      .get();
    db.update(assistantBrainTask)
      .set({ updatedAt: now })
      .where(eq(assistantBrainTask.id, taskId))
      .run();
    appendBrainEvent(
      taskRow.brainId,
      taskId,
      { kind: "task_steered", taskId, steerId: row.id, steerSequence: sequence },
      now,
    );
    return toSteer(row);
  });
}

function parseAttemptNumber(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > ASSISTANT_BRAIN_MAX_ATTEMPTS) {
    throw new AssistantBrainError("conflict", "尝试序号无效");
  }
  return value;
}

function requireCurrentRunningAttempt(
  taskRow: typeof assistantBrainTask.$inferSelect,
  attemptNumber: number,
) {
  if (taskRow.status !== "running") {
    throw new AssistantBrainError("conflict", "大脑任务当前不在运行中");
  }
  const attemptRow = rawAttempt(taskRow.id, attemptNumber);
  if (taskRow.attemptCount !== attemptNumber || !attemptRow || attemptRow.status !== "running") {
    throw new AssistantBrainError("conflict", "尝试与当前运行任务不匹配");
  }
  if (
    taskRow.model === null ||
    taskRow.effort === null ||
    attemptRow.model !== taskRow.model ||
    attemptRow.effort !== taskRow.effort
  ) {
    throw new AssistantBrainError("conflict", "任务模型/effort 快照与当前尝试不一致");
  }
  return attemptRow;
}

/**
 * 正常完成尝试并原子写入唯一最终结果。只有这里（或失败/取消的对应状态转换）能结束任务，
 * 因此半成品没有结果行可被投递；结果表之外不写任何公开 message。
 */
export function completeAssistantBrainAttempt(
  taskId: string,
  input: CompleteAssistantBrainAttemptInput,
  now = new Date(),
): {
  task: AssistantBrainTask;
  attempt: AssistantBrainAttempt;
  result: AssistantBrainResultRecord;
} {
  const result = assistantBrainResultSchema.parse(input.result);
  const consumedSteerSequence = parseConsumedSteerSequence(input.consumedSteerSequence);
  const fallbackUsage = assistantBrainUsageSchema.parse(input.usage ?? EMPTY_ASSISTANT_BRAIN_USAGE);
  return immediate(() => {
    const taskRow = requireTask(taskId);
    const attemptNumber = parseAttemptNumber(input.attemptNumber);
    const attemptRow = requireCurrentRunningAttempt(taskRow, attemptNumber);
    const usage = finalAttemptUsage(attemptRow, fallbackUsage);
    requireConsumedLatestSteer(taskRow.id, consumedSteerSequence);
    const attemptUpdated = db
      .update(assistantBrainAttempt)
      .set({
        status: "succeeded",
        finishedAt: now,
        errorCode: null,
        errorMessage: null,
        consumedSteerSequence,
        ...usageColumns(usage),
      })
      .where(eq(assistantBrainAttempt.id, attemptRow.id))
      .returning()
      .get();
    const taskUsage = addAssistantBrainUsage(usageFromRow(taskRow), usage);
    const taskUpdated = db
      .update(assistantBrainTask)
      .set({
        status: "completed",
        finishedAt: now,
        nextAttemptAt: null,
        errorCode: null,
        errorMessage: null,
        cancelReason: null,
        updatedAt: now,
        ...usageColumns(taskUsage),
      })
      .where(eq(assistantBrainTask.id, taskRow.id))
      .returning()
      .get();
    const last = db
      .select({ value: max(assistantBrainResult.sequence) })
      .from(assistantBrainResult)
      .where(eq(assistantBrainResult.brainId, taskRow.brainId))
      .get();
    const sequence = (last?.value ?? 0) + 1;
    const resultRow = db
      .insert(assistantBrainResult)
      .values({
        id: newId(ID_PREFIXES.assistantBrainResult),
        brainId: taskRow.brainId,
        taskId: taskRow.id,
        attemptId: attemptRow.id,
        sequence,
        kind: result.kind,
        content: result,
        consumedSteerSequence,
        deliveryStatus: "pending",
        createdAt: now,
      })
      .returning()
      .get();
    appendBrainEvent(
      taskRow.brainId,
      taskRow.id,
      {
        kind: "task_completed",
        taskId: taskRow.id,
        attemptNumber,
        resultId: resultRow.id,
        resultKind: result.kind,
        resultSequence: sequence,
      },
      now,
    );
    const storedResult = rawStoredResultById(resultRow.id);
    if (!storedResult) {
      throw new AssistantBrainError("conflict", "大脑结果数据损坏");
    }
    return {
      task: toTask(taskUpdated),
      attempt: toAttempt(attemptUpdated),
      result: requireValidStoredResult(storedResult),
    };
  });
}

/**
 * 记录失败尝试。transient 且未达最大尝试数时进入 retrying 并给出有界退避的 nextAttemptAt；
 * 否则进入最终 failed（明确失败记录），未消耗完的重试次数不会用于永久失败。
 */
export function failAssistantBrainAttempt(
  taskId: string,
  input: FailAssistantBrainAttemptInput,
  now = new Date(),
): AssistantBrainAttemptOutcome {
  return failAssistantBrainAttemptInternal(taskId, input, now, true);
}

/**
 * 仅用于崩溃/重启恢复：runner 已失联，不能伪装成它消费了尚未送达的新 steer。
 * 仍然只把任务推进到有界重试或最终失败，不产生结果；正常完成/失败入口继续严格拒绝旧水位。
 */
export function recoverAssistantBrainAttempt(
  taskId: string,
  input: FailAssistantBrainAttemptInput,
  now = new Date(),
): AssistantBrainAttemptOutcome {
  return failAssistantBrainAttemptInternal(taskId, input, now, false);
}

/**
 * 原子地按观测到的 executor lease 条件恢复 stale attempt；两个调度器并发时只允许一个
 * 满足 (executorId, heartbeatAt) 前置条件并完成所有权转移，绝不按 PID 杀进程。
 */
export function recoverStaleAssistantBrainAttempt(
  taskId: string,
  input: FailAssistantBrainAttemptInput & {
    expectedExecutorId: string | null;
    expectedHeartbeatAt: Date | null;
    staleBefore: Date;
  },
  now = new Date(),
): AssistantBrainAttemptOutcome {
  return immediate(() => {
    const taskRow = requireTask(taskId);
    const attemptRow = requireCurrentRunningAttempt(
      taskRow,
      parseAttemptNumber(input.attemptNumber),
    );
    if (attemptRow.executorId !== input.expectedExecutorId)
      throw new AssistantBrainError("conflict", "大脑尝试执行器所有权已转移");
    const currentHeartbeat = attemptRow.executorHeartbeatAt?.getTime() ?? null;
    if (currentHeartbeat !== (input.expectedHeartbeatAt?.getTime() ?? null))
      throw new AssistantBrainError("conflict", "大脑尝试心跳已更新");
    if (
      (currentHeartbeat !== null && currentHeartbeat > input.staleBefore.getTime()) ||
      (currentHeartbeat === null && attemptRow.startedAt.getTime() > input.staleBefore.getTime())
    )
      throw new AssistantBrainError("conflict", "大脑尝试 lease 尚未过期");
    const {
      expectedExecutorId: _e,
      expectedHeartbeatAt: _h,
      staleBefore: _s,
      ...failureInput
    } = input;
    return failAssistantBrainAttemptInternal(taskId, failureInput, now, false);
  });
}

function finalAttemptUsage(
  attempt: typeof assistantBrainAttempt.$inferSelect,
  fallback: AssistantBrainUsage,
): AssistantBrainUsage {
  const receipt = db
    .select({ receiptId: assistantBrainUsageReceipt.receiptId })
    .from(assistantBrainUsageReceipt)
    .where(eq(assistantBrainUsageReceipt.attemptId, attempt.id))
    .get();
  return receipt ? usageFromRow(attempt) : fallback;
}

function failAssistantBrainAttemptInternal(
  taskId: string,
  input: FailAssistantBrainAttemptInput,
  now: Date,
  requireLatestConsumedSteer: boolean,
): AssistantBrainAttemptOutcome {
  const failure = {
    ...input.failure,
    code: input.failure.code.trim(),
    ...(input.failure.message === undefined ? {} : { message: input.failure.message.trim() }),
  };
  if (
    failure.code.length < 1 ||
    failure.code.length > 100 ||
    (failure.message !== undefined && (failure.message.length < 1 || failure.message.length > 4000))
  ) {
    throw new AssistantBrainError("conflict", "失败原因无效");
  }
  const consumedSteerSequence = parseConsumedSteerSequence(input.consumedSteerSequence);
  const fallbackUsage = assistantBrainUsageSchema.parse(input.usage ?? EMPTY_ASSISTANT_BRAIN_USAGE);
  return immediate(() => {
    const taskRow = requireTask(taskId);
    const attemptNumber = parseAttemptNumber(input.attemptNumber);
    const attemptRow = requireCurrentRunningAttempt(taskRow, attemptNumber);
    const usage = finalAttemptUsage(attemptRow, fallbackUsage);
    if (requireLatestConsumedSteer) requireConsumedLatestSteer(taskRow.id, consumedSteerSequence);
    const errorMessage = failure.message ?? null;
    const attemptUpdated = db
      .update(assistantBrainAttempt)
      .set({
        status: "failed",
        finishedAt: now,
        errorCode: failure.code,
        errorMessage,
        consumedSteerSequence,
        ...usageColumns(usage),
      })
      .where(eq(assistantBrainAttempt.id, attemptRow.id))
      .returning()
      .get();
    const taskUsage = addAssistantBrainUsage(usageFromRow(taskRow), usage);
    const retryDelayMs = failure.transient ? assistantBrainRetryDelayMs(attemptNumber) : null;
    if (
      failure.transient &&
      attemptNumber < ASSISTANT_BRAIN_MAX_ATTEMPTS &&
      retryDelayMs !== null
    ) {
      const nextAttemptAt = new Date(now.getTime() + retryDelayMs);
      const taskUpdated = db
        .update(assistantBrainTask)
        .set({
          status: "retrying",
          finishedAt: null,
          nextAttemptAt,
          errorCode: failure.code,
          errorMessage,
          cancelReason: null,
          updatedAt: now,
          ...usageColumns(taskUsage),
        })
        .where(eq(assistantBrainTask.id, taskRow.id))
        .returning()
        .get();
      appendBrainEvent(
        taskRow.brainId,
        taskRow.id,
        {
          kind: "attempt_failed",
          taskId: taskRow.id,
          attemptNumber,
          errorCode: failure.code,
          transient: true,
          nextAttemptAt: nextAttemptAt.toISOString(),
        },
        now,
      );
      return {
        outcome: "retrying",
        task: toTask(taskUpdated),
        attempt: toAttempt(attemptUpdated),
        nextAttemptAt: nextAttemptAt.toISOString(),
      };
    }
    const taskUpdated = db
      .update(assistantBrainTask)
      .set({
        status: "failed",
        finishedAt: now,
        nextAttemptAt: null,
        errorCode: failure.code,
        errorMessage,
        cancelReason: null,
        updatedAt: now,
        ...usageColumns(taskUsage),
      })
      .where(eq(assistantBrainTask.id, taskRow.id))
      .returning()
      .get();
    releaseAnsweredQuestionForTask(taskRow.id);
    appendBrainEvent(
      taskRow.brainId,
      taskRow.id,
      {
        kind: "attempt_failed",
        taskId: taskRow.id,
        attemptNumber,
        errorCode: failure.code,
        transient: failure.transient,
        nextAttemptAt: null,
      },
      now,
    );
    appendBrainEvent(
      taskRow.brainId,
      taskRow.id,
      {
        kind: "task_failed",
        taskId: taskRow.id,
        attemptCount: attemptNumber,
        errorCode: failure.code,
        errorMessage,
      },
      now,
    );
    return {
      outcome: "failed",
      task: toTask(taskUpdated),
      attempt: toAttempt(attemptUpdated),
      nextAttemptAt: null,
    };
  });
}

/**
 * 排队任务在领取前就发现宿主模型/配置无法解析时，按永久失败收尾。仍然留下一条失败 attempt，
 * 保持“失败任务至少有一次 attempt”的数据库与审计不变量；不伪造实际模型值。
 */
export function failAssistantBrainQueuedTask(
  taskId: string,
  rawFailure: AssistantBrainFailure,
  now = new Date(),
): { task: AssistantBrainTask; attempt: AssistantBrainAttempt } {
  const failure = {
    ...rawFailure,
    code: rawFailure.code.trim(),
    ...(rawFailure.message === undefined ? {} : { message: rawFailure.message.trim() }),
  };
  if (
    failure.code.length < 1 ||
    failure.code.length > 100 ||
    (failure.message !== undefined && (failure.message.length < 1 || failure.message.length > 4000))
  ) {
    throw new AssistantBrainError("conflict", "失败原因无效");
  }
  return immediate(() => {
    const taskRow = requireTask(taskId);
    if (taskRow.status !== "queued") {
      throw new AssistantBrainError("conflict", "只有排队中的大脑任务可以在领取前失败");
    }
    requireActiveTaskBrain(taskRow);
    const errorMessage = failure.message ?? null;
    const attemptRow = db
      .insert(assistantBrainAttempt)
      .values({
        id: newId(ID_PREFIXES.assistantBrainAttempt),
        taskId: taskRow.id,
        attemptNumber: 1,
        status: "failed",
        phase: "preflight",
        model: taskRow.model,
        effort: taskRow.effort,
        startedAt: now,
        finishedAt: now,
        errorCode: failure.code,
        errorMessage,
      })
      .returning()
      .get();
    const taskUpdated = db
      .update(assistantBrainTask)
      .set({
        status: "failed",
        attemptCount: 1,
        startedAt: now,
        finishedAt: now,
        nextAttemptAt: null,
        errorCode: failure.code,
        errorMessage,
        cancelReason: null,
        updatedAt: now,
      })
      .where(eq(assistantBrainTask.id, taskRow.id))
      .returning()
      .get();
    releaseAnsweredQuestionForTask(taskRow.id);
    appendBrainEvent(
      taskRow.brainId,
      taskRow.id,
      {
        kind: "attempt_failed",
        taskId: taskRow.id,
        attemptNumber: 1,
        errorCode: failure.code,
        transient: false,
        nextAttemptAt: null,
      },
      now,
    );
    appendBrainEvent(
      taskRow.brainId,
      taskRow.id,
      {
        kind: "task_failed",
        taskId: taskRow.id,
        attemptCount: 1,
        errorCode: failure.code,
        errorMessage,
      },
      now,
    );
    return { task: toTask(taskUpdated), attempt: toAttempt(attemptRow) };
  });
}

/**
 * 单项取消（已取消幂等）。取消只改当前任务，不触碰同大脑的排队任务；用户取消清空错误，
 * 静默作废且不生成结果或失败提示。
 */
export function cancelAssistantBrainTask(
  taskId: string,
  reason: AssistantBrainCancelReason = "user",
  now = new Date(),
): AssistantBrainTask {
  if (!ASSISTANT_BRAIN_CANCEL_REASONS.includes(reason)) {
    throw new AssistantBrainError("conflict", "取消原因无效");
  }
  return immediate(() => {
    const taskRow = requireTask(taskId);
    if (taskRow.status === "cancelled") return toTask(taskRow);
    if (taskRow.status === "completed" || taskRow.status === "failed") {
      throw new AssistantBrainError("conflict", "已结束的大脑任务不能再取消");
    }
    return cancelTaskRow(taskRow, reason, now);
  });
}

/** DM 归档或助理移除时，在同一事务中取消该 DM 的活跃与全部 queued 任务，保留全部历史。 */
export function stopAssistantBrainTasksForChats(
  assistantChatIds: readonly string[],
  reason: AssistantBrainStopReason,
  now = new Date(),
): string[] {
  if (!ASSISTANT_BRAIN_STOP_REASONS.includes(reason)) {
    throw new AssistantBrainError("conflict", "停止原因无效");
  }
  return immediate(() => {
    const stopped: string[] = [];
    for (const assistantChatId of new Set(assistantChatIds)) {
      const brainRow = rawBrainByChat(assistantChatId);
      if (!brainRow) continue;
      const rows = db
        .select()
        .from(assistantBrainTask)
        .where(
          and(
            eq(assistantBrainTask.brainId, brainRow.id),
            inArray(assistantBrainTask.status, ["queued", "running", "retrying"]),
          ),
        )
        .orderBy(asc(assistantBrainTask.sequence))
        .all();
      for (const row of rows) {
        const cancelled = cancelTaskRow(row, reason, now);
        stopped.push(cancelled.id);
      }
    }
    return stopped;
  });
}

export function getAssistantBrainResult(resultId: string): AssistantBrainResultRecord {
  const row = rawStoredResultById(resultId);
  if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
  if (!storedResultAssociationValid(row)) {
    throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
  }
  try {
    return storedResultFromRow(row);
  } catch {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
}

export function getAssistantBrainResultForTask(taskId: string): AssistantBrainResultRecord | null {
  const row = rawStoredResultByTaskId(taskId);
  if (!row) return null;
  if (!storedResultAssociationValid(row)) {
    throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
  }
  try {
    return storedResultFromRow(row);
  } catch {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
}

export function listAssistantBrainResults(assistantChatId: string): AssistantBrainResultRecord[] {
  const results: AssistantBrainResultRecord[] = [];
  for (const row of rawStoredResultRows(assistantChatId, false)) {
    if (!storedResultAssociationValid(row)) {
      warnCorruptStoredRow(
        "assistant_brain_result",
        row.id,
        "任务或尝试关联、最新尝试或 steer 水位不一致",
      );
      continue;
    }
    try {
      results.push(storedResultFromRow(row));
    } catch (error) {
      warnCorruptStoredRow("assistant_brain_result", row.id, error);
    }
  }
  return results;
}

export function listPendingAssistantBrainResults(
  assistantChatId: string,
): AssistantBrainResultRecord[] {
  const results: AssistantBrainResultRecord[] = [];
  for (const row of rawStoredResultRows(assistantChatId, true)) {
    if (!storedResultAssociationValid(row)) {
      warnCorruptStoredRow(
        "assistant_brain_result",
        row.id,
        "任务或尝试关联、最新尝试或 steer 水位不一致",
      );
      continue;
    }
    let record: AssistantBrainResultRecord;
    try {
      record = storedResultFromRow(row);
    } catch (error) {
      warnCorruptStoredRow("assistant_brain_result", row.id, error);
      continue;
    }
    if (record.result.kind === "question" && record.answeredByTaskId !== null) continue;
    results.push(record);
  }
  return results;
}

function requireRunningForegroundRun(assistantChatId: string, runId: string) {
  const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get();
  if (!run || run.chatId !== assistantChatId || run.status !== "running") {
    throw new AssistantBrainError("conflict", "只有当前运行中的前台 run 可以操作大脑结果");
  }
  return run;
}

/**
 * M3 前台领取：只把结果预留给当前 run，不提前标记已公开投递。
 * 真正公开 assistant 消息落库时由 `completeAssistantBrainResultDeliveryForRun` 在同一事务提交。
 */
export function claimAssistantBrainResultForRun(
  resultId: string,
  runId: string,
  now = new Date(),
): AssistantBrainResultDeliveryClaim {
  return immediate(() => {
    const row = rawStoredResultById(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    const brainRow = rawBrainById(row.brain_id);
    if (!brainRow) throw new AssistantBrainError("not_found", "大脑记录不存在");
    requireActiveAssistantDm(brainRow.assistantChatId);
    requireRunningForegroundRun(brainRow.assistantChatId, runId);
    const current = requireValidStoredResult(row);
    if (row.kind === "question" && row.answered_by_task_id !== null) {
      throw new AssistantBrainError("conflict", "已回答的问题不能作为待投递结果领取");
    }
    if (row.delivery_status === "delivered" || row.delivery_status === "acknowledged") {
      return { claimed: false, result: current };
    }
    if (row.delivery_status !== "pending") {
      throw new AssistantBrainError("conflict", "只有待投递结果可以领取");
    }
    if (assistantBrainResultFreshnessView(brainRow.assistantChatId, current).stale)
      throw new AssistantBrainError("conflict", "大脑结果已经过期，不能领取投递");
    if (row.delivery_claim_run_id === runId) {
      return { claimed: true, result: current };
    }
    if (row.delivery_claim_run_id) {
      const owner = db
        .select({ status: agentRun.status })
        .from(agentRun)
        .where(eq(agentRun.id, row.delivery_claim_run_id))
        .get();
      if (owner && (owner.status === "queued" || owner.status === "running")) {
        return { claimed: false, result: current };
      }
    }
    const updated = db
      .update(assistantBrainResult)
      .set({ deliveryClaimRunId: runId, claimedAt: now })
      .where(
        and(
          eq(assistantBrainResult.id, row.id),
          eq(assistantBrainResult.deliveryStatus, "pending"),
        ),
      )
      .returning({ id: assistantBrainResult.id })
      .get();
    if (!updated) {
      const latest = rawStoredResultById(resultId);
      if (!latest) throw new AssistantBrainError("not_found", "大脑结果不存在");
      const latestRecord = requireValidStoredResult(latest);
      if (latest.delivery_status === "delivered" || latest.delivery_status === "acknowledged") {
        return { claimed: false, result: latestRecord };
      }
      throw new AssistantBrainError("conflict", "结果领取状态已变更");
    }
    const storedUpdated = rawStoredResultById(resultId);
    if (!storedUpdated) throw new AssistantBrainError("conflict", "大脑结果数据损坏");
    return { claimed: true, result: requireValidStoredResult(storedUpdated) };
  });
}

export function acknowledgeAssistantBrainResultForRun(
  resultId: string,
  runId: string,
): AssistantBrainResultRecord {
  return immediate(() => {
    const row = rawStoredResultById(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    const brainRow = rawBrainById(row.brain_id);
    if (!brainRow) throw new AssistantBrainError("not_found", "大脑记录不存在");
    requireRunningForegroundRun(brainRow.assistantChatId, runId);
    const current = requireValidStoredResult(row);
    if (row.delivery_status === "acknowledged") return current;
    if (row.delivery_status === "pending" && row.delivery_claim_run_id === runId) {
      return current;
    }
    throw new AssistantBrainError("conflict", "结果尚未由当前 run 领取或错误地提前确认");
  });
}

/**
 * 在接待 run 正常完成并已把 assistant 公开回复写入同一事务时提交投递确认。
 * 失败/中断/取消/作废或已 stale 的结果保持 pending，可由后续 run 重新领取。
 */
export function completeAssistantBrainResultDeliveryForRun(
  runId: string,
  assistantMessageId: string,
  resultIds: readonly string[],
  now = new Date(),
): void {
  immediate(() => {
    const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get();
    if (!run) throw new AssistantBrainError("conflict", "前台 run 不存在");
    const claimedRows = db
      .select()
      .from(assistantBrainResult)
      .where(
        and(
          eq(assistantBrainResult.deliveryClaimRunId, runId),
          eq(assistantBrainResult.deliveryStatus, "pending"),
        ),
      )
      .all();
    const selected = new Set(resultIds);
    if (
      selected.size !== resultIds.length ||
      resultIds.some((id) => !claimedRows.some((row: { id: string }) => row.id === id))
    ) {
      throw new AssistantBrainError("conflict", "公开回复包含未由当前 run 领取的大脑结果");
    }
    if (selected.size === 0) return;
    const publicMessage = sqlite
      .prepare(
        "select id, chat_id as chatId, sender_kind as senderKind, sender_id as senderId from message where id = ?",
      )
      .get(assistantMessageId) as
      | { id: string; chatId: string; senderKind: string; senderId: string }
      | undefined;
    if (
      !publicMessage ||
      publicMessage.chatId !== run.chatId ||
      publicMessage.senderKind !== "agent"
    ) {
      throw new AssistantBrainError("conflict", "公开 assistant 回复无效，不能确认大脑结果");
    }
    for (const candidate of claimedRows) {
      if (!selected.has(candidate.id)) continue;
      const row = rawStoredResultById(candidate.id);
      if (!row || row.delivery_status !== "pending" || row.delivery_claim_run_id !== runId) {
        throw new AssistantBrainError("conflict", "大脑结果领取状态已变更");
      }
      const brainRow = rawBrainById(row.brain_id);
      if (
        !brainRow ||
        brainRow.assistantChatId !== run.chatId ||
        publicMessage.senderId !== brainRow.agentProfileId
      ) {
        throw new AssistantBrainError("conflict", "大脑结果不属于当前会话");
      }
      const freshness = assistantBrainResultFreshnessView(
        run.chatId,
        requireValidStoredResult(row),
      );
      if (freshness.stale)
        throw new AssistantBrainError("conflict", "大脑结果已经过期，不能公开投递");
      const updated = db
        .update(assistantBrainResult)
        .set({
          deliveryStatus: "acknowledged",
          deliveredAt: now,
          acknowledgedAt: now,
          deliveredMessageId: assistantMessageId,
          deliveryClaimRunId: null,
          claimedAt: null,
        })
        .where(
          and(
            eq(assistantBrainResult.id, row.id),
            eq(assistantBrainResult.deliveryStatus, "pending"),
            eq(assistantBrainResult.deliveryClaimRunId, runId),
          ),
        )
        .returning({ id: assistantBrainResult.id })
        .get();
      if (!updated) throw new AssistantBrainError("conflict", "大脑结果投递状态已变更");
      appendBrainEvent(
        row.brain_id,
        row.task_id,
        {
          kind: "result_delivered",
          taskId: row.task_id,
          resultId: row.id,
          resultSequence: row.sequence,
        },
        now,
      );
      appendBrainEvent(
        row.brain_id,
        row.task_id,
        {
          kind: "result_acknowledged",
          taskId: row.task_id,
          resultId: row.id,
          resultSequence: row.sequence,
        },
        now,
      );
    }
  });
}

/**
 * 将已经公开呈现的结果标记为 delivered。前台 run 使用其专属的原子投递接口。
 */
export function claimAssistantBrainResultForDelivery(
  resultId: string,
  now = new Date(),
  publicMessageId?: string,
): AssistantBrainResultDeliveryClaim {
  return immediate(() => {
    const row = rawStoredResultById(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    const brainRow = rawBrainById(row.brain_id);
    if (!brainRow) throw new AssistantBrainError("not_found", "大脑记录不存在");
    requireActiveAssistantDm(brainRow.assistantChatId);
    const current = requireValidStoredResult(row);
    if (row.kind === "question" && row.answered_by_task_id !== null) {
      throw new AssistantBrainError("conflict", "已回答的问题不能作为待投递结果领取");
    }
    if (row.delivery_status === "delivered" || row.delivery_status === "acknowledged") {
      return { claimed: false, result: current };
    }
    if (row.delivery_status !== "pending") {
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记已投递");
    }
    if (row.delivery_claim_run_id !== null) {
      return { claimed: false, result: current };
    }
    const presented =
      publicMessageId && db.select().from(message).where(eq(message.id, publicMessageId)).get();
    if (
      !presented ||
      presented.chatId !== brainRow.assistantChatId ||
      presented.senderKind !== "agent" ||
      presented.senderId !== brainRow.agentProfileId
    )
      throw new AssistantBrainError("conflict", "大脑结果必须绑定已公开的助理回复");
    const updated = db
      .update(assistantBrainResult)
      .set({ deliveryStatus: "delivered", deliveredAt: now, deliveredMessageId: publicMessageId })
      .where(
        and(
          eq(assistantBrainResult.id, row.id),
          eq(assistantBrainResult.deliveryStatus, "pending"),
        ),
      )
      .returning({ id: assistantBrainResult.id })
      .get();
    if (!updated) {
      const latest = rawStoredResultById(resultId);
      if (!latest) throw new AssistantBrainError("not_found", "大脑结果不存在");
      const latestRecord = requireValidStoredResult(latest);
      if (latest.delivery_status === "delivered" || latest.delivery_status === "acknowledged") {
        return { claimed: false, result: latestRecord };
      }
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记已投递");
    }
    appendBrainEvent(
      row.brain_id,
      row.task_id,
      {
        kind: "result_delivered",
        taskId: row.task_id,
        resultId: row.id,
        resultSequence: row.sequence,
      },
      now,
    );
    const storedUpdated = rawStoredResultById(resultId);
    if (!storedUpdated) throw new AssistantBrainError("conflict", "大脑结果数据损坏");
    return { claimed: true, result: requireValidStoredResult(storedUpdated) };
  });
}

/** 严格投递包装：只有本次成功领取才返回结果，已被领取过则冲突，不重复写事件。 */
export function markAssistantBrainResultDelivered(
  resultId: string,
  now = new Date(),
  publicMessageId?: string,
): AssistantBrainResultRecord {
  const claim = claimAssistantBrainResultForDelivery(resultId, now, publicMessageId);
  if (!claim.claimed) {
    throw new AssistantBrainError("conflict", "大脑结果已被其他投递方领取");
  }
  return claim.result;
}

export function acknowledgeAssistantBrainResult(
  resultId: string,
  now = new Date(),
): AssistantBrainResultRecord {
  return immediate(() => {
    const row = rawStoredResultById(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    const current = requireValidStoredResult(row);
    if (row.delivery_status === "acknowledged") return current;
    if (row.delivery_status !== "delivered") {
      throw new AssistantBrainError("conflict", "只有已投递结果可以确认");
    }
    const updated = db
      .update(assistantBrainResult)
      .set({ deliveryStatus: "acknowledged", acknowledgedAt: now })
      .where(
        and(
          eq(assistantBrainResult.id, row.id),
          eq(assistantBrainResult.deliveryStatus, "delivered"),
        ),
      )
      .returning({ id: assistantBrainResult.id })
      .get();
    if (!updated) throw new AssistantBrainError("conflict", "只有已投递结果可以确认");
    appendBrainEvent(
      row.brain_id,
      row.task_id,
      {
        kind: "result_acknowledged",
        taskId: row.task_id,
        resultId: row.id,
        resultSequence: row.sequence,
      },
      now,
    );
    const storedUpdated = rawStoredResultById(resultId);
    if (!storedUpdated) throw new AssistantBrainError("conflict", "大脑结果数据损坏");
    return requireValidStoredResult(storedUpdated);
  });
}

/** M3 判断结果已过期时使用；仅待投递结果可作废，已投递/已确认不得被静默替换。 */
export function supersedeAssistantBrainResult(
  resultId: string,
  rawReason: string,
  now = new Date(),
): AssistantBrainResultRecord {
  const { reason } = assistantBrainResultSupersedeInputSchema.parse({ reason: rawReason });
  return immediate(() => {
    const row = rawStoredResultById(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    const current = requireValidStoredResult(row);
    if (row.delivery_status === "superseded") return current;
    if (row.kind === "question" && row.answered_by_task_id !== null) {
      throw new AssistantBrainError("conflict", "已回答的问题不能标记过期作废");
    }
    if (row.delivery_status !== "pending") {
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记过期作废");
    }
    const updated = db
      .update(assistantBrainResult)
      .set({
        deliveryStatus: "superseded",
        supersededAt: now,
        supersededReason: reason,
        deliveryClaimRunId: null,
        claimedAt: null,
        deliveredMessageId: null,
      })
      .where(
        and(
          eq(assistantBrainResult.id, row.id),
          eq(assistantBrainResult.deliveryStatus, "pending"),
          sql`(${assistantBrainResult.kind} <> 'question' or ${assistantBrainResult.answeredByTaskId} is null)`,
        ),
      )
      .returning({ id: assistantBrainResult.id })
      .get();
    if (!updated) {
      const latest = rawStoredResultById(resultId);
      if (!latest) throw new AssistantBrainError("not_found", "大脑结果不存在");
      if (latest.kind === "question" && latest.answered_by_task_id !== null) {
        throw new AssistantBrainError("conflict", "已回答的问题不能标记过期作废");
      }
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记过期作废");
    }
    appendBrainEvent(
      row.brain_id,
      row.task_id,
      {
        kind: "result_superseded",
        taskId: row.task_id,
        resultId: row.id,
        resultSequence: row.sequence,
        reason,
      },
      now,
    );
    const storedUpdated = rawStoredResultById(resultId);
    if (!storedUpdated) throw new AssistantBrainError("conflict", "大脑结果数据损坏");
    return requireValidStoredResult(storedUpdated);
  });
}

export function listAssistantBrainEvents(assistantChatId: string): AssistantBrainEvent[] {
  const events: AssistantBrainEvent[] = [];
  for (const row of rawStoredEventRows(assistantChatId)) {
    try {
      events.push(storedEventFromRow(row));
    } catch (error) {
      warnCorruptStoredRow("assistant_brain_event", row.id, error);
    }
  }
  return events;
}

export function assistantBrainOverview(assistantChatId: string): AssistantBrainOverview {
  const brain = getAssistantBrain(assistantChatId);
  if (!brain) {
    return assistantBrainOverviewSchema.parse({
      brain: null,
      activeTask: null,
      queuedTasks: [],
      pendingResults: [],
      usage: EMPTY_ASSISTANT_BRAIN_USAGE,
    });
  }
  const tasks = listAssistantBrainTasks(assistantChatId);
  const activeTask =
    tasks.find((task) => task.status === "running" || task.status === "retrying") ?? null;
  const usage = tasks.reduce(
    (total, task) => addAssistantBrainUsage(total, task.usage),
    EMPTY_ASSISTANT_BRAIN_USAGE,
  );
  return assistantBrainOverviewSchema.parse({
    brain,
    activeTask,
    queuedTasks: tasks.filter((task) => task.status === "queued"),
    pendingResults: listPendingAssistantBrainResults(assistantChatId),
    usage,
  });
}
