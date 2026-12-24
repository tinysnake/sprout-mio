import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import {
  assistantBrainResultSchema,
  type AssistantBrainResult,
} from "../contracts/assistant-brain";
import { randomUUID } from "node:crypto";
import { db, sqlite } from "../db";
import {
  assistantBrain,
  assistantBrainAttempt,
  assistantBrainSession,
  assistantBrainSteer,
  assistantBrainTask,
  assistantBrainUsageReceipt,
  message,
} from "../db/schema";
import { assistantBrainUsageSchema, type AssistantBrainUsage } from "../contracts/assistant-brain";

export class AssistantBrainRuntimeError extends Error {
  constructor(
    readonly code: "not_found" | "conflict" | "inactive",
    message: string,
  ) {
    super(message);
    this.name = "AssistantBrainRuntimeError";
  }
}

export type AssistantBrainSessionRecord = typeof assistantBrainSession.$inferSelect;

export function getAssistantBrainSession(brainId: string): AssistantBrainSessionRecord | null {
  return (
    db
      .select()
      .from(assistantBrainSession)
      .where(eq(assistantBrainSession.brainId, brainId))
      .get() ?? null
  );
}

/** 首次执行时固定一个大脑专属 Pi 会话身份；同一 brain 永远复用它。 */
export function ensureAssistantBrainSession(
  brainId: string,
  input: { sessionId: string; sessionDirectory: string; now: Date },
): AssistantBrainSessionRecord {
  return sqlite
    .transaction(() => {
      const brain = db.select().from(assistantBrain).where(eq(assistantBrain.id, brainId)).get();
      if (!brain) throw new AssistantBrainRuntimeError("not_found", "大脑不存在");
      db.insert(assistantBrainSession)
        .values({
          brainId,
          sessionId: input.sessionId,
          sessionDirectory: input.sessionDirectory,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
        .run();
      return db
        .select()
        .from(assistantBrainSession)
        .where(eq(assistantBrainSession.brainId, brainId))
        .get()!;
    })
    .immediate();
}

export function recordAssistantBrainSessionSync(
  brainId: string,
  input: {
    sessionId: string;
    sessionDirectory: string;
    sessionFile: string | null;
    seeded: boolean;
    lastRowId: number | null;
    now: Date;
  },
): AssistantBrainSessionRecord {
  return sqlite
    .transaction(() => {
      const current = db
        .select()
        .from(assistantBrainSession)
        .where(eq(assistantBrainSession.brainId, brainId))
        .get();
      if (!current) throw new AssistantBrainRuntimeError("not_found", "大脑会话不存在");
      if (current.sessionId !== input.sessionId)
        throw new AssistantBrainRuntimeError("conflict", "大脑 Pi 会话身份不匹配");
      if (current.sessionDirectory !== input.sessionDirectory)
        throw new AssistantBrainRuntimeError("conflict", "大脑 Pi 会话目录不匹配");
      if (!input.sessionFile || !input.sessionFile.trim())
        throw new AssistantBrainRuntimeError("conflict", "大脑 Pi 会话文件无效");
      if (current.sessionFile && current.sessionFile !== input.sessionFile)
        throw new AssistantBrainRuntimeError("conflict", "大脑 Pi 会话文件身份不匹配");
      const previousCursor = current.historyCursor === null ? null : Number(current.historyCursor);
      if (
        input.lastRowId !== null &&
        (!Number.isSafeInteger(input.lastRowId) ||
          input.lastRowId < 0 ||
          (previousCursor !== null && input.lastRowId < previousCursor))
      )
        throw new AssistantBrainRuntimeError("conflict", "大脑历史同步水位非法");
      const cursor = input.lastRowId === null ? current.historyCursor : String(input.lastRowId);
      db.update(assistantBrainSession)
        .set({
          sessionFile: input.sessionFile,
          ...(input.seeded ? { seededAt: current.seededAt ?? input.now } : {}),
          ...(input.lastRowId !== null
            ? { historyCursor: cursor, historySyncedAt: input.now }
            : {}),
          updatedAt: input.now,
        })
        .where(eq(assistantBrainSession.brainId, brainId))
        .run();
      return db
        .select()
        .from(assistantBrainSession)
        .where(eq(assistantBrainSession.brainId, brainId))
        .get()!;
    })
    .immediate();
}

export type AssistantBrainHistoryEntry = {
  rowId: number;
  messageId: string;
  role: "human" | "assistant";
  text: string;
};

/**
 * 只读取这个 assistant DM 中公开可见的 Human/助理对话。事件卡片、提案、工作流控制消息、
 * 其他 agent 的消息不属于大脑可见历史。
 */
export function listAssistantBrainPublicHistory(
  brainId: string,
  afterRowId: number | null,
): AssistantBrainHistoryEntry[] {
  const brain = db.select().from(assistantBrain).where(eq(assistantBrain.id, brainId)).get();
  if (!brain) throw new AssistantBrainRuntimeError("not_found", "大脑不存在");
  const rows = db
    .select({
      rowId: sql<number>`${message}.rowid`,
      messageId: message.id,
      senderKind: message.senderKind,
      text: message.body,
    })
    .from(message)
    .where(
      and(
        eq(message.chatId, brain.assistantChatId),
        or(
          eq(message.senderKind, "human"),
          and(eq(message.senderKind, "agent"), eq(message.senderId, brain.agentProfileId)),
        ),
        isNull(message.assistantEventId),
        isNull(message.assistantProposalId),
        isNull(message.taskId),
        isNull(message.delegationId),
        isNull(message.automationTriggerId),
        afterRowId === null ? undefined : sql`${message}.rowid > ${afterRowId}`,
      ),
    )
    .orderBy(asc(sql`${message}.rowid`))
    .all();
  return rows.map(
    (row: { rowId: number; messageId: string; senderKind: string; text: string }) => ({
      rowId: Number(row.rowId),
      messageId: row.messageId,
      role: row.senderKind === "human" ? "human" : "assistant",
      text: row.text,
    }),
  );
}

export function getAssistantBrainAttemptRuntime(attemptId: string) {
  const attempt = db
    .select()
    .from(assistantBrainAttempt)
    .where(eq(assistantBrainAttempt.id, attemptId))
    .get();
  if (!attempt) throw new AssistantBrainRuntimeError("not_found", "尝试不存在");
  const task = db
    .select()
    .from(assistantBrainTask)
    .where(eq(assistantBrainTask.id, attempt.taskId))
    .get();
  if (!task) throw new AssistantBrainRuntimeError("not_found", "任务不存在");
  const brain = db.select().from(assistantBrain).where(eq(assistantBrain.id, task.brainId)).get();
  if (!brain) throw new AssistantBrainRuntimeError("not_found", "大脑不存在");
  return { attempt, task, brain };
}

/** 仅一个执行器可取得 running attempt；数据库条件更新是并发保护。 */
export function claimAssistantBrainAttemptExecutor(
  attemptId: string,
  taskId: string,
  executorId: string,
): boolean {
  const result = db
    .update(assistantBrainAttempt)
    .set({ executorId })
    .where(
      and(
        eq(assistantBrainAttempt.id, attemptId),
        eq(assistantBrainAttempt.taskId, taskId),
        eq(assistantBrainAttempt.status, "running"),
        or(
          isNull(assistantBrainAttempt.executorId),
          eq(assistantBrainAttempt.executorId, executorId),
        ),
      ),
    )
    .run();
  return result.changes === 1;
}

export function listDeliverableAssistantBrainSteers(
  taskId: string,
): Array<typeof assistantBrainSteer.$inferSelect> {
  return db
    .select()
    .from(assistantBrainSteer)
    .where(and(eq(assistantBrainSteer.taskId, taskId), isNull(assistantBrainSteer.deliveredAt)))
    .orderBy(asc(assistantBrainSteer.sequence))
    .all();
}

export function listAssistantBrainSteersForTask(
  taskId: string,
): Array<typeof assistantBrainSteer.$inferSelect> {
  return db
    .select()
    .from(assistantBrainSteer)
    .where(eq(assistantBrainSteer.taskId, taskId))
    .orderBy(asc(assistantBrainSteer.sequence))
    .all();
}

export function markAssistantBrainSteerDelivered(
  steerId: string,
  taskId: string,
  attemptId: string,
  now: Date,
): void {
  sqlite
    .transaction(() => {
      const active = db
        .select({ attempt: assistantBrainAttempt })
        .from(assistantBrainAttempt)
        .innerJoin(assistantBrainTask, eq(assistantBrainTask.id, assistantBrainAttempt.taskId))
        .where(
          and(
            eq(assistantBrainAttempt.id, attemptId),
            eq(assistantBrainAttempt.taskId, taskId),
            eq(assistantBrainAttempt.status, "running"),
            eq(assistantBrainTask.status, "running"),
          ),
        )
        .get();
      if (!active) throw new AssistantBrainRuntimeError("inactive", "大脑尝试已不在运行");
      const updated = db
        .update(assistantBrainSteer)
        .set({ deliveredAt: now, deliveredAttemptId: attemptId })
        .where(
          and(
            eq(assistantBrainSteer.id, steerId),
            eq(assistantBrainSteer.taskId, taskId),
            isNull(assistantBrainSteer.deliveredAt),
          ),
        )
        .run();
      if (updated.changes !== 1) {
        const existing = db
          .select()
          .from(assistantBrainSteer)
          .where(and(eq(assistantBrainSteer.id, steerId), eq(assistantBrainSteer.taskId, taskId)))
          .get();
        if (!existing?.deliveredAt)
          throw new AssistantBrainRuntimeError("conflict", "大脑 steer 投递记录冲突");
        return;
      }
      const steer = db
        .select()
        .from(assistantBrainSteer)
        .where(eq(assistantBrainSteer.id, steerId))
        .get()!;
      const current = active.attempt.dispatchedSteerSequence;
      if (steer.sequence > current) {
        db.update(assistantBrainAttempt)
          .set({ dispatchedSteerSequence: steer.sequence, executorHeartbeatAt: now })
          .where(
            and(
              eq(assistantBrainAttempt.id, attemptId),
              eq(assistantBrainAttempt.taskId, taskId),
              eq(assistantBrainAttempt.status, "running"),
            ),
          )
          .run();
      }
    })
    .immediate();
}

/** 记录本轮 prompt 已结束、其期间被 Pi 接受的 steer 已进入会话上下文。 */
export function advanceAssistantBrainAppliedSteerSequence(
  attemptId: string,
  taskId: string,
  sequence: number,
  now: Date,
): void {
  if (!Number.isSafeInteger(sequence) || sequence < 0)
    throw new AssistantBrainRuntimeError("conflict", "大脑 steer 消费水位非法");
  sqlite
    .transaction(() => {
      const active = db
        .select({ attempt: assistantBrainAttempt })
        .from(assistantBrainAttempt)
        .innerJoin(assistantBrainTask, eq(assistantBrainTask.id, assistantBrainAttempt.taskId))
        .where(
          and(
            eq(assistantBrainAttempt.id, attemptId),
            eq(assistantBrainAttempt.taskId, taskId),
            eq(assistantBrainAttempt.status, "running"),
            eq(assistantBrainTask.status, "running"),
          ),
        )
        .get();
      if (!active) throw new AssistantBrainRuntimeError("inactive", "大脑尝试已不在运行");
      const latest = currentAssistantBrainSteerSequence(taskId);
      if (sequence > latest)
        throw new AssistantBrainRuntimeError("conflict", "大脑 steer 消费水位超过最新输入");
      if (sequence <= active.attempt.appliedSteerSequence) return;
      db.update(assistantBrainAttempt)
        .set({ appliedSteerSequence: sequence, executorHeartbeatAt: now })
        .where(
          and(
            eq(assistantBrainAttempt.id, attemptId),
            eq(assistantBrainAttempt.taskId, taskId),
            eq(assistantBrainAttempt.status, "running"),
          ),
        )
        .run();
    })
    .immediate();
}

export function heartbeatAssistantBrainAttempt(
  attemptId: string,
  executorId: string,
  now: Date,
): boolean {
  return (
    db
      .update(assistantBrainAttempt)
      .set({ executorHeartbeatAt: now })
      .where(
        and(
          eq(assistantBrainAttempt.id, attemptId),
          eq(assistantBrainAttempt.status, "running"),
          eq(assistantBrainAttempt.executorId, executorId),
        ),
      )
      .run().changes === 1
  );
}

export function listRunningAssistantBrainAttempts() {
  return db
    .select({ attempt: assistantBrainAttempt, task: assistantBrainTask })
    .from(assistantBrainAttempt)
    .innerJoin(assistantBrainTask, eq(assistantBrainTask.id, assistantBrainAttempt.taskId))
    .where(
      and(eq(assistantBrainAttempt.status, "running"), eq(assistantBrainTask.status, "running")),
    )
    .all();
}

export function currentAssistantBrainSteerSequence(taskId: string): number {
  return (
    db
      .select({ value: sql<number>`coalesce(max(${assistantBrainSteer.sequence}), 0)` })
      .from(assistantBrainSteer)
      .where(eq(assistantBrainSteer.taskId, taskId))
      .get()?.value ?? 0
  );
}

/**
 * 工具提交只写 attempt 私有列。旧结果被新 steer 追上后，允许大脑在同一 attempt 里重提覆盖；
 * 没有新 steer 时重复提交同内容幂等，改内容拒绝。
 */
export function recordAssistantBrainSubmission(
  attemptId: string,
  result: AssistantBrainResult,
  steerSequence: number,
  now: Date,
): { accepted: true } {
  const parsed = assistantBrainResultSchema.parse(result);
  if (!Number.isSafeInteger(steerSequence) || steerSequence < 0)
    throw new AssistantBrainRuntimeError("conflict", "大脑提交水位非法");
  return sqlite
    .transaction(() => {
      const runtime = getAssistantBrainAttemptRuntime(attemptId);
      if (runtime.attempt.status !== "running" || runtime.task.status !== "running")
        throw new AssistantBrainRuntimeError("inactive", "大脑任务已不在运行");
      // appliedSteerSequence 是服务端已确认消费的可信上界；旧工具调用可以携带更早的
      // 上下文水位（<= applied）迟到提交，但不能用最新 steer 序号越级提交。
      if (steerSequence > runtime.attempt.appliedSteerSequence)
        throw new AssistantBrainRuntimeError("conflict", "大脑提交水位超过已应用输入");
      const existingKind = runtime.attempt.submittedKind;
      const existingText = runtime.attempt.submittedText;
      const existingSequence = runtime.attempt.submittedSteerSequence;
      if (existingKind !== null && existingText !== null) {
        if (existingKind === parsed.kind && existingText === parsed.text) {
          if (steerSequence > existingSequence) {
            db.update(assistantBrainAttempt)
              .set({ submittedSteerSequence: steerSequence, submittedAt: now })
              .where(eq(assistantBrainAttempt.id, attemptId))
              .run();
          }
          return { accepted: true as const };
        }
        if (steerSequence <= existingSequence)
          throw new AssistantBrainRuntimeError("conflict", "同一消费水位不能覆盖已提交结果");
      }
      const updated = db
        .update(assistantBrainAttempt)
        .set({
          submittedKind: parsed.kind,
          submittedText: parsed.text,
          submittedSteerSequence: steerSequence,
          submittedAt: now,
        })
        .where(
          and(eq(assistantBrainAttempt.id, attemptId), eq(assistantBrainAttempt.status, "running")),
        )
        .run();
      if (updated.changes !== 1)
        throw new AssistantBrainRuntimeError("inactive", "大脑尝试已不在运行");
      return { accepted: true as const };
    })
    .immediate();
}

/** steer 已被 Pi 持久化进模型上下文后的单一原子提交：deliveredAt 与 applied 水位一起推进。 */
export function markAssistantBrainSteerConsumed(
  steerId: string,
  taskId: string,
  attemptId: string,
  sequence: number,
  now: Date,
): number {
  if (!Number.isSafeInteger(sequence) || sequence < 0)
    throw new AssistantBrainRuntimeError("conflict", "大脑 steer 消费水位非法");
  return sqlite
    .transaction(() => {
      const active = db
        .select({ attempt: assistantBrainAttempt })
        .from(assistantBrainAttempt)
        .innerJoin(assistantBrainTask, eq(assistantBrainTask.id, assistantBrainAttempt.taskId))
        .where(
          and(
            eq(assistantBrainAttempt.id, attemptId),
            eq(assistantBrainAttempt.taskId, taskId),
            eq(assistantBrainAttempt.status, "running"),
            eq(assistantBrainTask.status, "running"),
          ),
        )
        .get();
      if (!active) throw new AssistantBrainRuntimeError("inactive", "大脑尝试已不在运行");
      const steer = db
        .select()
        .from(assistantBrainSteer)
        .where(and(eq(assistantBrainSteer.id, steerId), eq(assistantBrainSteer.taskId, taskId)))
        .get();
      if (!steer || steer.sequence !== sequence)
        throw new AssistantBrainRuntimeError("conflict", "大脑 steer 消费记录不匹配");
      if (steer.deliveredAt === null) {
        db.update(assistantBrainSteer)
          .set({ deliveredAt: now, deliveredAttemptId: attemptId })
          .where(and(eq(assistantBrainSteer.id, steerId), isNull(assistantBrainSteer.deliveredAt)))
          .run();
      }
      const current = active.attempt;
      const dispatched = Math.max(current.dispatchedSteerSequence, sequence);
      let applied = 0;
      for (const item of listAssistantBrainSteersForTask(taskId)) {
        if (item.deliveredAt === null) break;
        applied = item.sequence;
      }
      db.update(assistantBrainAttempt)
        .set({
          dispatchedSteerSequence: dispatched,
          appliedSteerSequence: applied,
          executorHeartbeatAt: now,
        })
        .where(
          and(
            eq(assistantBrainAttempt.id, attemptId),
            eq(assistantBrainAttempt.taskId, taskId),
            eq(assistantBrainAttempt.status, "running"),
          ),
        )
        .run();
      return applied;
    })
    .immediate();
}

/** Reconcile the current attempt against durable, host-authored SDK context records. */
export function reconcileAssistantBrainSteerDelivery(
  attemptId: string,
  ids: ReadonlySet<string>,
  now: Date,
): number {
  return sqlite
    .transaction(() => {
      const { task, attempt } = getAssistantBrainAttemptRuntime(attemptId);
      if (task.status !== "running" || attempt.status !== "running")
        throw new AssistantBrainRuntimeError("inactive", "大脑尝试已结束");
      let applied = 0;
      let continuous = true;
      for (const steer of listAssistantBrainSteersForTask(task.id)) {
        if (!ids.has(steer.id)) {
          continuous = false;
          if (steer.deliveredAt !== null)
            db.update(assistantBrainSteer)
              .set({ deliveredAt: null, deliveredAttemptId: null })
              .where(eq(assistantBrainSteer.id, steer.id))
              .run();
        } else {
          if (steer.deliveredAt === null)
            db.update(assistantBrainSteer)
              .set({ deliveredAt: now, deliveredAttemptId: attemptId })
              .where(eq(assistantBrainSteer.id, steer.id))
              .run();
          if (continuous) applied = steer.sequence;
        }
      }
      db.update(assistantBrainAttempt)
        .set({
          dispatchedSteerSequence: applied,
          appliedSteerSequence: applied,
          submittedKind: null,
          submittedText: null,
          submittedAt: null,
          submittedSteerSequence: 0,
        })
        .where(eq(assistantBrainAttempt.id, attemptId))
        .run();
      return applied;
    })
    .immediate();
}

/** 将工具调用所在模型上下文实际已消费的 steer IDs 映射为可信连续水位（只接受本任务 steer）。 */
export function resolveAssistantBrainContextSteerSequence(
  attemptId: string,
  messageIds: string[],
): number {
  const runtime = getAssistantBrainAttemptRuntime(attemptId);
  const ids = new Set(messageIds);
  const steers = listAssistantBrainSteersForTask(runtime.task.id);
  const deliveredIds = new Set(
    steers.filter((steer) => steer.deliveredAt !== null).map((steer) => steer.id),
  );
  if (ids.size !== messageIds.length || messageIds.some((id) => !deliveredIds.has(id))) {
    throw new AssistantBrainRuntimeError("conflict", "提交包含未确认消费或不属于当前任务的 steer");
  }
  let sequence = 0;
  for (const steer of steers) {
    if (!ids.has(steer.id) || steer.deliveredAt === null) break;
    sequence = steer.sequence;
  }
  return sequence;
}

/** 每次真实轮次 usage 回执幂等累计到 attempt；终端之后到达的晚回执不再改终态。 */
export function recordAssistantBrainUsageReceipt(
  attemptId: string,
  receiptId: string,
  rawUsage: AssistantBrainUsage,
  now: Date,
): AssistantBrainUsage | null {
  const usage = assistantBrainUsageSchema.parse(rawUsage);
  const id = receiptId.trim();
  if (id.length < 1 || id.length > 200)
    throw new AssistantBrainRuntimeError("conflict", "usage 回执 ID 无效");
  return sqlite
    .transaction(() => {
      const attempt = db
        .select()
        .from(assistantBrainAttempt)
        .where(eq(assistantBrainAttempt.id, attemptId))
        .get();
      if (!attempt) return null;
      if (attempt.phase !== "execution")
        throw new AssistantBrainRuntimeError("conflict", "预检尝试不能记录模型 usage");
      const inserted = db
        .insert(assistantBrainUsageReceipt)
        .values({ attemptId, receiptId: id, ...usage, createdAt: now })
        .onConflictDoNothing()
        .run();
      if (inserted.changes !== 1) {
        const prior = db
          .select()
          .from(assistantBrainUsageReceipt)
          .where(
            and(
              eq(assistantBrainUsageReceipt.attemptId, attemptId),
              eq(assistantBrainUsageReceipt.receiptId, id),
            ),
          )
          .get();
        if (
          !prior ||
          Object.entries(usage).some(
            ([key, count]) => prior[key as keyof AssistantBrainUsage] !== count,
          )
        )
          throw new AssistantBrainRuntimeError("conflict", "同一 usage 回执 ID 的数据不一致");
        return {
          inputTokens: attempt.inputTokens,
          outputTokens: attempt.outputTokens,
          cacheReadTokens: attempt.cacheReadTokens,
          cacheWriteTokens: attempt.cacheWriteTokens,
          totalTokens: attempt.totalTokens,
        };
      }
      const next = {
        inputTokens: attempt.inputTokens + usage.inputTokens,
        outputTokens: attempt.outputTokens + usage.outputTokens,
        cacheReadTokens: attempt.cacheReadTokens + usage.cacheReadTokens,
        cacheWriteTokens: attempt.cacheWriteTokens + usage.cacheWriteTokens,
        totalTokens: attempt.totalTokens + usage.totalTokens,
      };
      if (Object.values(usage).every((count) => count === 0)) return next;
      db.update(assistantBrainAttempt)
        .set(next)
        .where(eq(assistantBrainAttempt.id, attemptId))
        .run();
      if (attempt.status !== "running") {
        db.update(assistantBrainTask)
          .set({
            inputTokens: sql`${assistantBrainTask.inputTokens} + ${usage.inputTokens}`,
            outputTokens: sql`${assistantBrainTask.outputTokens} + ${usage.outputTokens}`,
            cacheReadTokens: sql`${assistantBrainTask.cacheReadTokens} + ${usage.cacheReadTokens}`,
            cacheWriteTokens: sql`${assistantBrainTask.cacheWriteTokens} + ${usage.cacheWriteTokens}`,
            totalTokens: sql`${assistantBrainTask.totalTokens} + ${usage.totalTokens}`,
          })
          .where(eq(assistantBrainTask.id, attempt.taskId))
          .run();
      }
      return next;
    })
    .immediate();
}

export function assistantBrainAttemptUsage(attemptId: string): AssistantBrainUsage | null {
  const row = db
    .select()
    .from(assistantBrainAttempt)
    .where(eq(assistantBrainAttempt.id, attemptId))
    .get();
  if (!row) return null;
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    totalTokens: row.totalTokens,
  };
}

export function latestDeliveredAssistantBrainSteerSequence(taskId: string): number {
  return (
    db
      .select({ value: sql<number>`coalesce(max(${assistantBrainSteer.sequence}), 0)` })
      .from(assistantBrainSteer)
      .where(
        and(
          eq(assistantBrainSteer.taskId, taskId),
          sql`${assistantBrainSteer.deliveredAt} is not null`,
        ),
      )
      .get()?.value ?? 0
  );
}

export function validateAssistantBrainSubmission(input: {
  submittedKind: string | null;
  submittedText: string | null;
  submittedSteerSequence: number;
  latestSteerSequence: number;
}): AssistantBrainResult | null {
  if (
    input.submittedKind === null ||
    input.submittedText === null ||
    input.submittedSteerSequence < input.latestSteerSequence
  )
    return null;
  const parsed = assistantBrainResultSchema.safeParse({
    kind: input.submittedKind,
    text: input.submittedText,
  });
  return parsed.success ? parsed.data : null;
}

export function assistantBrainExecutorNewId(): string {
  return `sprout-brain:${randomUUID()}`;
}
