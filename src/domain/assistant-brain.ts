import { and, asc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import {
  ASSISTANT_BRAIN_CANCEL_REASONS,
  ASSISTANT_BRAIN_MAX_ATTEMPTS,
  ASSISTANT_BRAIN_STOP_REASONS,
  addAssistantBrainUsage,
  assistantBrainAttemptSchema,
  assistantBrainBriefSchema,
  assistantBrainEventPayloadSchema,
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
  assistantBrain,
  assistantBrainAttempt,
  assistantBrainEvent,
  assistantBrainResult,
  assistantBrainSteer,
  assistantBrainTask,
  chat,
  chatEffectiveMember,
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

function toResult(row: typeof assistantBrainResult.$inferSelect): AssistantBrainResultRecord {
  return assistantBrainResultRecordSchema.parse({
    id: row.id,
    brainId: row.brainId,
    taskId: row.taskId,
    attemptId: row.attemptId,
    sequence: row.sequence,
    result: row.content,
    consumedSteerSequence: row.consumedSteerSequence,
    deliveryStatus: row.deliveryStatus,
    createdAt: row.createdAt.toISOString(),
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
    supersededAt: row.supersededAt?.toISOString() ?? null,
    supersededReason: row.supersededReason,
    answeredByTaskId: row.answeredByTaskId,
  });
}

function toEvent(row: typeof assistantBrainEvent.$inferSelect): AssistantBrainEvent {
  return {
    id: row.id,
    brainId: row.brainId,
    sequence: row.sequence,
    taskId: row.taskId,
    at: row.at.toISOString(),
    payload: assistantBrainEventPayloadSchema.parse(row.payload),
  };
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

function rawResult(resultId: string) {
  try {
    return db
      .select()
      .from(assistantBrainResult)
      .where(eq(assistantBrainResult.id, resultId))
      .get();
  } catch {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
}

function resultAssociationValid(row: typeof assistantBrainResult.$inferSelect): boolean {
  const task = rawTask(row.taskId);
  if (!task || task.brainId !== row.brainId || task.status !== "completed") return false;
  const attempt = rawAttemptById(row.attemptId);
  if (
    !attempt ||
    attempt.taskId !== row.taskId ||
    attempt.status !== "succeeded" ||
    attempt.attemptNumber !== task.attemptCount
  ) {
    return false;
  }
  return true;
}

function parseResultRow(row: typeof assistantBrainResult.$inferSelect): AssistantBrainResultRecord {
  try {
    return toResult(row);
  } catch {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
}

function tryToResult(
  row: typeof assistantBrainResult.$inferSelect,
): AssistantBrainResultRecord | null {
  try {
    return toResult(row);
  } catch {
    return null;
  }
}

function tryToEvent(row: typeof assistantBrainEvent.$inferSelect): AssistantBrainEvent | null {
  try {
    return toEvent(row);
  } catch {
    return null;
  }
}

function releaseAnsweredQuestionForTask(taskId: string): void {
  db.update(assistantBrainResult)
    .set({ answeredByTaskId: null })
    .where(eq(assistantBrainResult.answeredByTaskId, taskId))
    .run();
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
function requireActiveAssistantDm(assistantChatId: string) {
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
  const updated = db
    .update(assistantBrainTask)
    .set({
      status: "cancelled",
      finishedAt: at,
      nextAttemptAt: null,
      errorCode: null,
      errorMessage: null,
      cancelReason: reason,
      updatedAt: at,
    })
    .where(eq(assistantBrainTask.id, taskRow.id))
    .returning()
    .get();
  if (!updated) throw new AssistantBrainError("not_found", "大脑任务不存在");
  if (taskRow.status === "running") {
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

/** 首次任务时懒创建；同一 DM 永远复用同一大脑记录，不新增 Chat/成员/角色。 */
export function ensureAssistantBrain(assistantChatId: string, now = new Date()): AssistantBrain {
  return immediate(() => {
    const { current, profile } = requireActiveAssistantDm(assistantChatId);
    const existing = rawBrainByChat(assistantChatId);
    if (existing) {
      if (existing.projectId !== current.projectId || existing.agentProfileId !== profile.id) {
        throw new AssistantBrainError("conflict", "大脑记录与助理身份不一致");
      }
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
    return toBrain(row);
  });
}

export function resolveAssistantBrainModelForChat(
  assistantChatId: string,
): AssistantProfileModelResolution {
  const { profile } = requireActiveAssistantDm(assistantChatId);
  return resolveAssistantBrainProfile(profile);
}

export function enqueueAssistantBrainTask(
  assistantChatId: string,
  rawInput: Parameters<typeof enqueueAssistantBrainTaskInputSchema.parse>[0],
  now = new Date(),
): AssistantBrainTask {
  const input = enqueueAssistantBrainTaskInputSchema.parse(rawInput);
  const brief = assistantBrainBriefSchema.parse(input.brief);
  return immediate(() => {
    const { current, profile } = requireActiveAssistantDm(assistantChatId);
    const existingBrain = rawBrainByChat(assistantChatId);
    if (
      existingBrain &&
      (existingBrain.projectId !== current.projectId || existingBrain.agentProfileId !== profile.id)
    ) {
      throw new AssistantBrainError("conflict", "大脑记录与助理身份不一致");
    }
    const resolution = resolveAssistantBrainProfile(profile);
    if (!resolution.enabled) {
      throw new AssistantBrainError("conflict", "当前 profile 不是 assistant，不能启用大脑");
    }
    // 所有可失败前置校验都在首次写入（含懒创建大脑）之前完成。
    let question: typeof assistantBrainResult.$inferSelect | null = null;
    if (input.replyToResultId) {
      if (!existingBrain) {
        throw new AssistantBrainError("conflict", "只能回答本大脑中尚未回答的澄清问题");
      }
      const candidate = rawResult(input.replyToResultId);
      if (
        !candidate ||
        candidate.brainId !== existingBrain.id ||
        candidate.kind !== "question" ||
        candidate.answeredByTaskId !== null ||
        candidate.deliveryStatus === "superseded" ||
        !resultAssociationValid(candidate)
      ) {
        throw new AssistantBrainError("conflict", "只能回答本大脑中尚未回答的澄清问题");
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
    .map((row: { task: typeof assistantBrainTask.$inferSelect }) => toTask(row.task));
}

export function getAssistantBrainTask(taskId: string): AssistantBrainTask {
  return toTask(requireTask(taskId));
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
  return row ? toTask(row.task) : null;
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
  return row ? toTask(row.task) : null;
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
  return db
    .select()
    .from(assistantBrainAttempt)
    .where(eq(assistantBrainAttempt.taskId, taskId))
    .orderBy(asc(assistantBrainAttempt.attemptNumber))
    .all()
    .map(toAttempt);
}

function requireActiveTaskBrain(taskRow: typeof assistantBrainTask.$inferSelect) {
  const brainRow = rawBrainById(taskRow.brainId);
  if (!brainRow) throw new AssistantBrainError("not_found", "大脑记录不存在");
  requireActiveAssistantDm(brainRow.assistantChatId);
  return brainRow;
}

/**
 * 仅当大脑没有运行中/等待重试的任务时，按 FIFO 领取最早的 queued 任务并开始第 1 次尝试。
 * 当前任务取消或到终态后，宿主再次调用即可推进队列；排队项本身保持不变。
 */
export function claimNextAssistantBrainTask(
  assistantChatId: string,
  now = new Date(),
  rawResolved?: AssistantBrainResolvedModel | null,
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
    // 显式 profile 快照优先；只有 null 字段才接受宿主解析出的真实默认值。
    const model = next.model ?? resolved?.model ?? null;
    const effort = next.effort ?? resolved?.effort ?? null;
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
        model,
        effort,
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
        model,
        effort,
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
    const attemptNumber = taskRow.attemptCount + 1;
    if (attemptNumber > ASSISTANT_BRAIN_MAX_ATTEMPTS) {
      throw new AssistantBrainError("conflict", "重试次数已达上限");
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
        model: taskRow.model,
        effort: taskRow.effort,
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
): AssistantBrainSteer {
  const body = assistantBrainTextSchema.parse(rawBody);
  return immediate(() => {
    const taskRow = requireTask(taskId);
    if (taskRow.status !== "running" && taskRow.status !== "retrying") {
      throw new AssistantBrainError("conflict", "只有活跃大脑任务可以追加 steer 输入");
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
  const usage = assistantBrainUsageSchema.parse(input.usage ?? EMPTY_ASSISTANT_BRAIN_USAGE);
  return immediate(() => {
    const taskRow = requireTask(taskId);
    const attemptNumber = parseAttemptNumber(input.attemptNumber);
    const attemptRow = requireCurrentRunningAttempt(taskRow, attemptNumber);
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
    return {
      task: toTask(taskUpdated),
      attempt: toAttempt(attemptUpdated),
      result: parseResultRow(resultRow),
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
  const usage = assistantBrainUsageSchema.parse(input.usage ?? EMPTY_ASSISTANT_BRAIN_USAGE);
  return immediate(() => {
    const taskRow = requireTask(taskId);
    const attemptNumber = parseAttemptNumber(input.attemptNumber);
    const attemptRow = requireCurrentRunningAttempt(taskRow, attemptNumber);
    if (requireLatestConsumedSteer)
      requireConsumedLatestSteer(taskRow.id, consumedSteerSequence);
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
  const row = rawResult(resultId);
  if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
  if (!resultAssociationValid(row)) {
    throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
  }
  return parseResultRow(row);
}

export function getAssistantBrainResultForTask(taskId: string): AssistantBrainResultRecord | null {
  let row: typeof assistantBrainResult.$inferSelect | undefined;
  try {
    row = db
      .select()
      .from(assistantBrainResult)
      .where(eq(assistantBrainResult.taskId, taskId))
      .get();
  } catch {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
  if (!row) return null;
  if (!resultAssociationValid(row)) {
    throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
  }
  return parseResultRow(row);
}

export function listAssistantBrainResults(assistantChatId: string): AssistantBrainResultRecord[] {
  return db
    .select({ result: assistantBrainResult })
    .from(assistantBrainResult)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainResult.brainId))
    .innerJoin(
      assistantBrainTask,
      and(
        eq(assistantBrainTask.id, assistantBrainResult.taskId),
        eq(assistantBrainTask.brainId, assistantBrainResult.brainId),
        eq(assistantBrainTask.status, "completed"),
      ),
    )
    .innerJoin(
      assistantBrainAttempt,
      and(
        eq(assistantBrainAttempt.id, assistantBrainResult.attemptId),
        eq(assistantBrainAttempt.taskId, assistantBrainResult.taskId),
        eq(assistantBrainAttempt.status, "succeeded"),
        sql`${assistantBrainAttempt.attemptNumber} = ${assistantBrainTask.attemptCount}`,
      ),
    )
    .where(
      and(
        eq(assistantBrain.assistantChatId, assistantChatId),
        sql`json_valid(${assistantBrainResult.content})`,
      ),
    )
    .orderBy(asc(assistantBrainResult.sequence))
    .all()
    .map((row: { result: typeof assistantBrainResult.$inferSelect }) => tryToResult(row.result))
    .filter(
      (result: AssistantBrainResultRecord | null): result is AssistantBrainResultRecord =>
        result !== null,
    );
}

export function listPendingAssistantBrainResults(
  assistantChatId: string,
): AssistantBrainResultRecord[] {
  return db
    .select({ result: assistantBrainResult })
    .from(assistantBrainResult)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainResult.brainId))
    .innerJoin(
      assistantBrainTask,
      and(
        eq(assistantBrainTask.id, assistantBrainResult.taskId),
        eq(assistantBrainTask.brainId, assistantBrainResult.brainId),
        eq(assistantBrainTask.status, "completed"),
      ),
    )
    .innerJoin(
      assistantBrainAttempt,
      and(
        eq(assistantBrainAttempt.id, assistantBrainResult.attemptId),
        eq(assistantBrainAttempt.taskId, assistantBrainResult.taskId),
        eq(assistantBrainAttempt.status, "succeeded"),
        sql`${assistantBrainAttempt.attemptNumber} = ${assistantBrainTask.attemptCount}`,
      ),
    )
    .where(
      and(
        eq(assistantBrain.assistantChatId, assistantChatId),
        eq(assistantBrainResult.deliveryStatus, "pending"),
        sql`(${assistantBrainResult.kind} <> 'question' or ${assistantBrainResult.answeredByTaskId} is null)`,
        sql`json_valid(${assistantBrainResult.content})`,
      ),
    )
    .orderBy(asc(assistantBrainResult.sequence))
    .all()
    .map((row: { result: typeof assistantBrainResult.$inferSelect }) => tryToResult(row.result))
    .filter(
      (result: AssistantBrainResultRecord | null): result is AssistantBrainResultRecord =>
        result !== null,
    );
}

/**
 * 原子领取一条待投递结果：只有返回 `claimed: true` 的调用方可以执行本次投递并写事件。
 * 已由其他调用方领取的结果返回 `claimed: false`；DM 在读取后归档/移除或结果已失效则直接失败。
 */
export function claimAssistantBrainResultForDelivery(
  resultId: string,
  now = new Date(),
): AssistantBrainResultDeliveryClaim {
  return immediate(() => {
    const row = rawResult(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    const brainRow = rawBrainById(row.brainId);
    if (!brainRow) throw new AssistantBrainError("not_found", "大脑记录不存在");
    requireActiveAssistantDm(brainRow.assistantChatId);
    if (!resultAssociationValid(row)) {
      throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
    }
    const current = parseResultRow(row);
    if (row.kind === "question" && row.answeredByTaskId !== null) {
      throw new AssistantBrainError("conflict", "已回答的问题不能作为待投递结果领取");
    }
    if (row.deliveryStatus === "delivered" || row.deliveryStatus === "acknowledged") {
      return { claimed: false, result: current };
    }
    if (row.deliveryStatus !== "pending") {
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记已投递");
    }
    const updated = db
      .update(assistantBrainResult)
      .set({ deliveryStatus: "delivered", deliveredAt: now })
      .where(
        and(
          eq(assistantBrainResult.id, row.id),
          eq(assistantBrainResult.deliveryStatus, "pending"),
        ),
      )
      .returning()
      .get();
    if (!updated) {
      const latest = rawResult(resultId);
      if (
        latest &&
        (latest.deliveryStatus === "delivered" || latest.deliveryStatus === "acknowledged")
      ) {
        return { claimed: false, result: parseResultRow(latest) };
      }
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记已投递");
    }
    appendBrainEvent(
      row.brainId,
      row.taskId,
      {
        kind: "result_delivered",
        taskId: row.taskId,
        resultId: row.id,
        resultSequence: row.sequence,
      },
      now,
    );
    return { claimed: true, result: parseResultRow(updated) };
  });
}

/** 严格投递包装：只有本次成功领取才返回结果，已被领取过则冲突，不重复写事件。 */
export function markAssistantBrainResultDelivered(
  resultId: string,
  now = new Date(),
): AssistantBrainResultRecord {
  const claim = claimAssistantBrainResultForDelivery(resultId, now);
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
    const row = rawResult(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    if (!resultAssociationValid(row)) {
      throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
    }
    if (row.deliveryStatus === "acknowledged") return parseResultRow(row);
    if (row.deliveryStatus !== "delivered") {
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
      .returning()
      .get();
    if (!updated) throw new AssistantBrainError("conflict", "只有已投递结果可以确认");
    appendBrainEvent(
      row.brainId,
      row.taskId,
      {
        kind: "result_acknowledged",
        taskId: row.taskId,
        resultId: row.id,
        resultSequence: row.sequence,
      },
      now,
    );
    return parseResultRow(updated);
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
    const row = rawResult(resultId);
    if (!row) throw new AssistantBrainError("not_found", "大脑结果不存在");
    if (!resultAssociationValid(row)) {
      throw new AssistantBrainError("conflict", "大脑结果关联的任务或尝试无效");
    }
    if (row.deliveryStatus === "superseded") return parseResultRow(row);
    if (row.deliveryStatus !== "pending") {
      throw new AssistantBrainError("conflict", "只有待投递结果可以标记过期作废");
    }
    const updated = db
      .update(assistantBrainResult)
      .set({
        deliveryStatus: "superseded",
        supersededAt: now,
        supersededReason: reason,
      })
      .where(
        and(
          eq(assistantBrainResult.id, row.id),
          eq(assistantBrainResult.deliveryStatus, "pending"),
        ),
      )
      .returning()
      .get();
    if (!updated) throw new AssistantBrainError("conflict", "只有待投递结果可以标记过期作废");
    appendBrainEvent(
      row.brainId,
      row.taskId,
      {
        kind: "result_superseded",
        taskId: row.taskId,
        resultId: row.id,
        resultSequence: row.sequence,
        reason,
      },
      now,
    );
    return parseResultRow(updated);
  });
}

export function listAssistantBrainEvents(assistantChatId: string): AssistantBrainEvent[] {
  return db
    .select({ event: assistantBrainEvent })
    .from(assistantBrainEvent)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainEvent.brainId))
    .where(
      and(
        eq(assistantBrain.assistantChatId, assistantChatId),
        sql`json_valid(${assistantBrainEvent.payload})`,
      ),
    )
    .orderBy(asc(assistantBrainEvent.sequence))
    .all()
    .map((row: { event: typeof assistantBrainEvent.$inferSelect }) => tryToEvent(row.event))
    .filter((event: AssistantBrainEvent | null): event is AssistantBrainEvent => event !== null);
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
