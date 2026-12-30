import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import type { AgentSide } from "../contracts/agent-execution";
import { AGENT_SIDE } from "../contracts/agent-execution";
import { ID_PREFIXES, newId } from "../contracts/ids";
import {
  CHAT_COMMAND_KINDS,
  COMPRESS_COMMAND_TIMEOUT_MS,
  type ChatCommandAvailability,
  type ChatCommandDisabledReason,
  type ChatCommandKind,
  type ChatCommandOperationView,
  type ChatCommandResult,
  type ChatCommandState,
} from "../contracts/chat-command";
import {
  SESSION_SUMMARY_MAX_OUTPUT_TOKENS,
  type SessionSummaryRunnerInput,
} from "../contracts/session-continuity";
import { db, sqlite } from "../db";
import {
  agentInstance,
  agentRun,
  agentSessionGeneration,
  agentSessionPointer,
  chat,
  chatCommandOperation,
  chatEffectiveMember,
  chatReadMarker,
  collabDelivery,
  collabParticipant,
  message,
  piRequestUsage,
  sessionSummary,
  sessionSummarySchedule,
} from "../db/schema";
import type { ProjectContext } from "./access";
import { publishProjectChange } from "./change-feed";
import { ChatError, getChat } from "./chat";
import { signalSchedulerChange } from "./scheduler-signal";
import {
  buildHandoffFromCompletedSummary,
  finalizeSessionSummary,
  markSessionSummaryRequestSent,
  registerNewSessionGeneration,
} from "./session-continuity";
import { buildSessionSummaryInstruction } from "./session-summary";
import { ensureSessionPointer, moveSessionPointer, readSessionPointer } from "./session-pointer";

export const CHAT_COMMAND_ACTIVE_RUN_STATUSES = ["queued", "running"] as const;

type ChatRow = typeof chat.$inferSelect;
type PointerRow = typeof agentSessionPointer.$inferSelect;
type OperationRow = typeof chatCommandOperation.$inferSelect;

type Target = {
  instanceId: string;
  side: AgentSide;
  /** 指针所属入口 Chat（协作 Chat 的参与者入口）。 */
  chatId: string;
  projectId: string;
  sessionId: string;
  previousSessionId: string | null;
  hasPointer: boolean;
  pendingHandoff: PointerRow["pendingHandoff"];
  pendingHandoffSummaryId: string | null;
};

type CompressTargetInput = {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId: string;
  previousSessionId: string | null;
  replyRunId: string;
  summaryId: string;
  oldSessionFile: string | null;
  originalInputTokens: number;
  instruction: string;
  maxOutputTokens: number;
  expectedReusableTokens: number;
  generation: number;
  lineagePreviousSessionId: string | null;
};

type OperationPayload = {
  targets?: CompressTargetInput[];
  summaryIds?: string[];
  newSessions?: {
    instanceId: string;
    side: AgentSide;
    previousSessionId: string;
    sessionId: string;
  }[];
};

function payloadOf(row: OperationRow): OperationPayload {
  return (row.payload ?? {}) as OperationPayload;
}

function isSupportedChat(row: ChatRow): boolean {
  if (row.kind === "dm" || row.kind === "crew") return true;
  return row.kind === "collab" && row.collabKind !== "system";
}

function assertHumanMember(chatId: string, ctx: ProjectContext): void {
  if (ctx.agent) throw new ChatError("forbidden", "只有 Human 可以操作命令菜单");
  const member = db
    .select({ id: chatEffectiveMember.memberId })
    .from(chatEffectiveMember)
    .where(
      and(
        eq(chatEffectiveMember.chatId, chatId),
        eq(chatEffectiveMember.memberKind, "human"),
        eq(chatEffectiveMember.memberId, ctx.userId),
      ),
    )
    .get();
  if (!member) throw new ChatError("not_found", "对话成员不存在");
}

function readChatRow(chatId: string, ctx: ProjectContext): ChatRow {
  const row = db.select().from(chat).where(eq(chat.id, chatId)).get();
  if (!row) throw new ChatError("not_found", "对话不存在");
  try {
    getChat(chatId, ctx);
  } catch {
    throw new ChatError("not_found", "对话不存在");
  }
  assertHumanMember(chatId, ctx);
  return row;
}

/** 命令影响的实例：DM/Crew 自己，协作 Chat 为所有参与者入口所属实例。 */
function relatedInstances(
  row: ChatRow,
): { instanceId: string; chatId: string; projectId: string }[] {
  let chatIds = [row.id];
  if (row.kind === "collab") {
    const participants = db
      .select({ entryChatId: collabParticipant.entryChatId })
      .from(collabParticipant)
      .where(eq(collabParticipant.collabChatId, row.id))
      .all();
    chatIds = [
      ...new Set([row.id, ...participants.map((p: { entryChatId: string }) => p.entryChatId)]),
    ];
  }
  const instances = db
    .select({
      id: agentInstance.id,
      chatId: agentInstance.chatId,
      projectId: agentInstance.projectId,
    })
    .from(agentInstance)
    .where(inArray(agentInstance.chatId, chatIds))
    .orderBy(asc(agentInstance.createdAt), asc(sql`${agentInstance}.rowid`))
    .all();
  // 兜底：有些测试/历史数据只留下 run，没有 instance 行也能找到。
  const runs = db
    .select({
      instanceId: agentRun.instanceId,
      chatId: agentRun.chatId,
      projectId: agentRun.projectId,
    })
    .from(agentRun)
    .where(inArray(agentRun.chatId, chatIds))
    .all();
  const map = new Map<string, { instanceId: string; chatId: string; projectId: string }>();
  for (const instance of instances)
    map.set(instance.id, {
      instanceId: instance.id,
      chatId: instance.chatId,
      projectId: instance.projectId,
    });
  for (const run of runs)
    if (!map.has(run.instanceId))
      map.set(run.instanceId, {
        instanceId: run.instanceId,
        chatId: run.chatId,
        projectId: run.projectId,
      });
  return [...map.values()];
}

function resolveTargets(row: ChatRow): Target[] {
  const targets: Target[] = [];
  for (const instance of relatedInstances(row)) {
    for (const side of [AGENT_SIDE.working, AGENT_SIDE.chat] as const) {
      const pointer = readSessionPointer(instance.instanceId, side);
      if (pointer) {
        targets.push({
          instanceId: instance.instanceId,
          side,
          chatId: pointer.chatId,
          projectId: pointer.projectId,
          sessionId: pointer.sessionId,
          previousSessionId: pointer.previousSessionId,
          hasPointer: true,
          pendingHandoff: pointer.pendingHandoff,
          pendingHandoffSummaryId: pointer.pendingHandoffSummaryId,
        });
        continue;
      }
      const run = db
        .select()
        .from(agentRun)
        .where(and(eq(agentRun.instanceId, instance.instanceId), eq(agentRun.side, side)))
        .orderBy(desc(agentRun.queuedAt), desc(sql`${agentRun}.rowid`))
        .get();
      if (run) {
        const generation = db
          .select()
          .from(agentSessionGeneration)
          .where(
            and(
              eq(agentSessionGeneration.instanceId, instance.instanceId),
              eq(agentSessionGeneration.side, side),
              eq(agentSessionGeneration.sessionId, run.sessionId),
            ),
          )
          .orderBy(desc(agentSessionGeneration.generation))
          .get();
        targets.push({
          instanceId: instance.instanceId,
          side,
          chatId: run.chatId,
          projectId: run.projectId,
          sessionId: run.sessionId,
          previousSessionId: generation?.previousSessionId ?? null,
          hasPointer: false,
          pendingHandoff: null,
          pendingHandoffSummaryId: null,
        });
        continue;
      }
      const generation = db
        .select()
        .from(agentSessionGeneration)
        .where(
          and(
            eq(agentSessionGeneration.instanceId, instance.instanceId),
            eq(agentSessionGeneration.side, side),
          ),
        )
        .orderBy(desc(agentSessionGeneration.generation))
        .get();
      if (generation) {
        targets.push({
          instanceId: instance.instanceId,
          side,
          chatId: generation.chatId,
          projectId: generation.projectId,
          sessionId: generation.sessionId,
          previousSessionId: generation.previousSessionId,
          hasPointer: false,
          pendingHandoff: null,
          pendingHandoffSummaryId: null,
        });
      }
    }
  }
  return targets;
}

function sessionHasRuns(targets: Target[]): boolean {
  return targets.some((target) =>
    Boolean(
      db
        .select({ id: agentRun.id })
        .from(agentRun)
        .where(
          and(
            eq(agentRun.instanceId, target.instanceId),
            eq(agentRun.side, target.side),
            eq(agentRun.sessionId, target.sessionId),
          ),
        )
        .limit(1)
        .get(),
    ),
  );
}

function hasVisibleContent(row: ChatRow, targets: Target[]): boolean {
  const found = db
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.chatId, row.id), eq(message.historyRevision, row.historyRevision)))
    .limit(1)
    .get();
  return Boolean(found) || sessionHasRuns(targets);
}

function sessionCanCompress(row: ChatRow, targets: Target[]): boolean {
  if (targets.length === 0) return false;
  const visible = db
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.chatId, row.id), eq(message.historyRevision, row.historyRevision)))
    .limit(1)
    .get();
  if (!visible) return false;
  return targets.every((target) =>
    Boolean(
      db
        .select({ id: agentRun.id })
        .from(agentRun)
        .where(
          and(
            eq(agentRun.instanceId, target.instanceId),
            eq(agentRun.side, target.side),
            eq(agentRun.sessionId, target.sessionId),
            isNotNull(agentRun.configSnapshot),
          ),
        )
        .limit(1)
        .get(),
    ),
  );
}

function hasAutoSummaryRunning(targets: Target[]): boolean {
  return targets.some((target) =>
    Boolean(
      db
        .select({ summaryId: sessionSummarySchedule.summaryId })
        .from(sessionSummarySchedule)
        .where(
          and(
            eq(sessionSummarySchedule.instanceId, target.instanceId),
            eq(sessionSummarySchedule.side, target.side),
            eq(sessionSummarySchedule.state, "dispatched"),
          ),
        )
        .limit(1)
        .get(),
    ),
  );
}

export function chatHasActiveRun(row: ChatRow, targets: Target[]): boolean {
  const instanceIds = [...new Set(targets.map((t) => t.instanceId))];
  const condition = or(
    eq(agentRun.chatId, row.id),
    instanceIds.length ? inArray(agentRun.instanceId, instanceIds) : sql`0 = 1`,
  );
  return Boolean(
    db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(and(condition, inArray(agentRun.status, [...CHAT_COMMAND_ACTIVE_RUN_STATUSES])))
      .limit(1)
      .get(),
  );
}

function cancelScheduledSummaries(targets: Target[], now: number): void {
  for (const target of targets) {
    db.update(sessionSummarySchedule)
      .set({
        state: "canceled",
        reason: "chat_command",
        nextAttemptAt: null,
        summaryId: null,
        dispatchedAt: null,
        updatedAt: new Date(now),
      })
      .where(
        and(
          eq(sessionSummarySchedule.instanceId, target.instanceId),
          eq(sessionSummarySchedule.side, target.side),
          eq(sessionSummarySchedule.state, "scheduled"),
        ),
      )
      .run();
  }
}

function preemptDispatchedAutoSummaries(targets: Target[], now: number): void {
  for (const target of targets) {
    const schedule = db
      .select()
      .from(sessionSummarySchedule)
      .where(
        and(
          eq(sessionSummarySchedule.instanceId, target.instanceId),
          eq(sessionSummarySchedule.side, target.side),
          eq(sessionSummarySchedule.state, "dispatched"),
        ),
      )
      .get();
    if (!schedule) continue;
    if (schedule.summaryId) {
      db.update(sessionSummary)
        .set({
          status: "failed",
          errorCode: "manual_compress_preempted",
          errorMessage: "手动压缩已优先执行，本次自动摘要结果已丢弃",
          updatedAt: new Date(now),
        })
        .where(
          and(eq(sessionSummary.id, schedule.summaryId), eq(sessionSummary.status, "dispatched")),
        )
        .run();
    }
    db.update(sessionSummarySchedule)
      .set({
        state: "canceled",
        reason: "chat_command",
        nextAttemptAt: null,
        summaryId: null,
        dispatchedAt: null,
        updatedAt: new Date(now),
      })
      .where(
        and(
          eq(sessionSummarySchedule.instanceId, target.instanceId),
          eq(sessionSummarySchedule.side, target.side),
          eq(sessionSummarySchedule.state, "dispatched"),
        ),
      )
      .run();
  }
}

function operationView(row: OperationRow): ChatCommandOperationView {
  return {
    id: row.id,
    chatId: row.chatId,
    kind: row.kind,
    state: row.state,
    startedAt: row.startedAt.toISOString(),
    deadlineAt: row.deadlineAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    errorCode: row.errorCode ?? null,
    resultSessionId: row.resultSessionId ?? null,
  };
}

function failOperationInTx(
  op: OperationRow,
  now: number,
  errorCode: string,
  failedSummaryCode = errorCode,
): OperationRow {
  const summaryIds = new Set<string>();
  if (op.summaryId) summaryIds.add(op.summaryId);
  for (const id of payloadOf(op).summaryIds ?? []) summaryIds.add(id);
  for (const id of summaryIds) {
    const summary = db.select().from(sessionSummary).where(eq(sessionSummary.id, id)).get();
    if (!summary) continue;
    if (summary.status === "completed" || summary.status === "dispatched") {
      db.update(sessionSummary)
        .set({
          status: "failed",
          detailedSummary: null,
          briefSummary: null,
          detailedTokens: null,
          briefTokens: null,
          errorCode: failedSummaryCode,
          errorMessage: "命令未成功完成，本次摘要结果已丢弃",
          updatedAt: new Date(now),
        })
        .where(eq(sessionSummary.id, id))
        .run();
    }
  }
  if (op.state !== "running") return op;
  return db
    .update(chatCommandOperation)
    .set({
      state: "failed",
      finishedAt: new Date(now),
      errorCode,
    })
    .where(and(eq(chatCommandOperation.id, op.id), eq(chatCommandOperation.state, "running")))
    .returning()
    .get()!;
}

/** 到期的 running 操作标为失败，并丢弃其全部摘要结果（迟到结果不可再用）。 */
export function expireChatCommandOperations(now: number): number {
  // 读路径和调度心跳都会调用这里；没有到期操作时不能开写事务，避免跨进程 SQLITE_BUSY。
  const expired = db
    .select({ id: chatCommandOperation.id })
    .from(chatCommandOperation)
    .where(
      and(
        eq(chatCommandOperation.state, "running"),
        lte(chatCommandOperation.deadlineAt, new Date(now)),
      ),
    )
    .limit(1)
    .get();
  if (!expired) return 0;
  let changed = 0;
  sqlite.transaction(() => {
    const running = db
      .select()
      .from(chatCommandOperation)
      .where(eq(chatCommandOperation.state, "running"))
      .all();
    for (const op of running) {
      if (op.deadlineAt.getTime() > now) continue;
      failOperationInTx(
        op,
        now,
        op.kind === "compress" ? "compress_timeout" : "command_timeout",
        "compress_timeout",
      );
      changed += 1;
    }
  })();
  if (changed) signalSchedulerChange();
  return changed;
}

/** runtime 重启：所有未终态命令直接失败，不卡进行中；摘要结果一并丢弃。 */
export function recoverChatCommandOperations(now: number): number {
  const running = db
    .select({ id: chatCommandOperation.id })
    .from(chatCommandOperation)
    .where(eq(chatCommandOperation.state, "running"))
    .limit(1)
    .get();
  if (!running) return 0;
  let changed = 0;
  sqlite.transaction(() => {
    const running = db
      .select()
      .from(chatCommandOperation)
      .where(eq(chatCommandOperation.state, "running"))
      .all();
    for (const op of running) {
      failOperationInTx(op, now, "host_interrupted", "host_interrupted");
      changed += 1;
    }
  })();
  if (changed) signalSchedulerChange();
  return changed;
}

function latestOperation(chatId: string): OperationRow | undefined {
  return db
    .select()
    .from(chatCommandOperation)
    .where(eq(chatCommandOperation.chatId, chatId))
    .orderBy(desc(chatCommandOperation.startedAt), desc(sql`${chatCommandOperation}.rowid`))
    .get();
}

export function getChatCommandState(
  chatId: string,
  ctx: ProjectContext,
  now: number,
): ChatCommandState {
  expireChatCommandOperations(now);
  const row = readChatRow(chatId, ctx);
  const supported = isSupportedChat(row);
  const targets = supported ? resolveTargets(row) : [];
  const hasContent = supported && hasVisibleContent(row, targets);
  const canCompress = supported && sessionCanCompress(row, targets);
  const activeRun = supported && chatHasActiveRun(row, targets);
  const autoSummaryRunning = supported && hasAutoSummaryRunning(targets);
  const op = latestOperation(chatId);
  const running = op?.state === "running";
  const availability = (
    extraReason: ChatCommandDisabledReason | null = null,
  ): ChatCommandAvailability => {
    const reason: ChatCommandDisabledReason | null = !supported
      ? "unsupported"
      : !hasContent
        ? "new_chat"
        : activeRun
          ? "active_run"
          : autoSummaryRunning
            ? "auto_summary_running"
            : running
              ? "command_running"
              : extraReason;
    return reason
      ? { enabled: false, disabledReason: reason }
      : { enabled: true, disabledReason: null };
  };
  return {
    chatId,
    historyRevision: row.historyRevision,
    supported,
    hasContent,
    activeRun,
    operation: op ? operationView(op) : null,
    commands: {
      compress: availability(canCompress ? null : "empty_session"),
      new_session: availability(),
      clear_history: availability(),
    },
  };
}

function lineageForTarget(target: Target, sessionFile: string | null, now: number) {
  const existing = db
    .select()
    .from(agentSessionGeneration)
    .where(
      and(
        eq(agentSessionGeneration.instanceId, target.instanceId),
        eq(agentSessionGeneration.side, target.side),
        eq(agentSessionGeneration.sessionId, target.sessionId),
      ),
    )
    .orderBy(desc(agentSessionGeneration.generation))
    .get();
  if (existing) return existing;
  return registerNewSessionGeneration({
    instanceId: target.instanceId,
    side: target.side,
    chatId: target.chatId,
    projectId: target.projectId,
    sessionId: target.sessionId,
    sessionFile,
    previousSessionId: target.previousSessionId,
    startedAt: now,
    now,
  });
}

function prepareCompressTargets(targets: Target[], now: number): CompressTargetInput[] {
  const prepared: CompressTargetInput[] = [];
  for (const target of targets) {
    const run = db
      .select()
      .from(agentRun)
      .where(
        and(
          eq(agentRun.instanceId, target.instanceId),
          eq(agentRun.side, target.side),
          eq(agentRun.sessionId, target.sessionId),
        ),
      )
      .orderBy(desc(agentRun.queuedAt), desc(sql`${agentRun}.rowid`))
      .all()
      .find((row: typeof agentRun.$inferSelect) => Boolean(row.configSnapshot));
    if (!run || !run.configSnapshot) {
      throw new ChatError("conflict", "当前会话缺少可压缩的配置快照");
    }
    const usage = db
      .select({ inputTokens: piRequestUsage.inputTokens })
      .from(piRequestUsage)
      .where(eq(piRequestUsage.runId, run.id))
      .orderBy(desc(piRequestUsage.turnIndex), desc(piRequestUsage.requestIndex))
      .get();
    const originalInputTokens = Math.max(1, usage?.inputTokens ?? 0);
    const lineage = lineageForTarget(target, run.configSnapshot.sessionFile ?? null, now);
    const previousSessionId = lineage.previousSessionId;
    const instruction = buildSessionSummaryInstruction({ previousSessionId });
    prepared.push({
      instanceId: target.instanceId,
      side: target.side,
      chatId: target.chatId,
      projectId: target.projectId,
      sessionId: target.sessionId,
      previousSessionId: target.previousSessionId,
      replyRunId: run.id,
      summaryId: newId(ID_PREFIXES.sessionSummary),
      oldSessionFile: run.configSnapshot.sessionFile ?? null,
      originalInputTokens,
      instruction,
      maxOutputTokens: SESSION_SUMMARY_MAX_OUTPUT_TOKENS,
      expectedReusableTokens: 0,
      generation: lineage.generation,
      lineagePreviousSessionId: previousSessionId,
    });
  }
  return prepared;
}

function createManualSummaryRow(
  target: CompressTargetInput,
  originalInputTokens: number,
  now: number,
): void {
  db.insert(sessionSummary)
    .values({
      id: target.summaryId,
      instanceId: target.instanceId,
      side: target.side,
      chatId: target.chatId,
      projectId: target.projectId,
      sessionId: target.sessionId,
      replyRunId: target.replyRunId,
      generation: target.generation,
      previousSessionId: target.lineagePreviousSessionId,
      provider: null,
      model: null,
      status: "dispatched",
      replyEndedAt: new Date(now),
      dispatchedAt: new Date(now),
      requestedAt: null,
      originalInputTokens,
      expectedReusableTokens: target.expectedReusableTokens,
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
}

function generateNewSessionId(): string {
  return `ses_${randomUUID()}`;
}

export function startChatCommand(input: {
  chatId: string;
  kind: ChatCommandKind;
  requestKey: string;
  ctx: ProjectContext;
  now: number;
}): ChatCommandResult {
  const now = input.now;
  expireChatCommandOperations(now);
  if (!CHAT_COMMAND_KINDS.includes(input.kind)) throw new ChatError("conflict", "未知命令");
  const row = readChatRow(input.chatId, input.ctx);
  const existing = db
    .select()
    .from(chatCommandOperation)
    .where(
      and(
        eq(chatCommandOperation.chatId, input.chatId),
        eq(chatCommandOperation.requestKey, input.requestKey),
      ),
    )
    .get();
  if (existing) {
    return {
      operation: operationView(existing),
      state: getChatCommandState(input.chatId, input.ctx, now),
    };
  }
  const state = getChatCommandState(input.chatId, input.ctx, now);
  if (!state.supported) throw new ChatError("forbidden", "该对话不支持命令菜单");
  if (!state.hasContent) throw new ChatError("conflict", "新对话暂无可操作内容");
  if (state.activeRun) throw new ChatError("conflict", "对话正在执行中");
  if (state.commands[input.kind].disabledReason === "auto_summary_running")
    throw new ChatError("conflict", "自动摘要进行中，请稍候");
  if (state.operation?.state === "running") throw new ChatError("conflict", "已有命令正在执行");
  const targets = resolveTargets(row);
  if (input.kind === "compress") {
    if (!state.commands.compress.enabled) throw new ChatError("conflict", "当前暂不能压缩对话");
  }
  // 注意：state 在上面的 getChatCommandState 里已经过期清理过，这里读取最新状态。
  let resultOperation: OperationRow;
  let touchedProject = row.projectId;
  if (input.kind === "compress") {
    const prepared = prepareCompressTargets(targets, now);
    resultOperation = sqlite.transaction(() => {
      cancelScheduledSummaries(targets, now);
      preemptDispatchedAutoSummaries(targets, now);
      for (const target of prepared) {
        target.expectedReusableTokens = 0;
        createManualSummaryRow(target, target.originalInputTokens, now);
      }
      const payload: OperationPayload = {
        targets: prepared,
        summaryIds: prepared.map((t) => t.summaryId),
      };
      const op = db
        .insert(chatCommandOperation)
        .values({
          id: newId(ID_PREFIXES.chatCommandOperation),
          chatId: row.id,
          kind: "compress",
          requestedBy: input.ctx.userId,
          requestKey: input.requestKey,
          state: "running",
          startedAt: new Date(now),
          deadlineAt: new Date(now + COMPRESS_COMMAND_TIMEOUT_MS),
          finishedAt: null,
          errorCode: null,
          resultSessionId: null,
          summaryId: prepared[0]?.summaryId ?? null,
          payload,
        })
        .returning()
        .get();
      return op;
    })();
    signalSchedulerChange();
  } else {
    resultOperation = sqlite.transaction(() => {
      cancelScheduledSummaries(targets, now);
      const newSessions: NonNullable<OperationPayload["newSessions"]> = [];
      for (const target of targets) {
        ensureSessionPointer({
          instanceId: target.instanceId,
          side: target.side,
          chatId: target.chatId,
          projectId: target.projectId,
          sessionId: target.sessionId,
          now,
        });
        const sessionId = generateNewSessionId();
        moveSessionPointer({
          instanceId: target.instanceId,
          side: target.side,
          chatId: target.chatId,
          projectId: target.projectId,
          previousSessionId: null,
          sessionId,
          pendingHandoff: null,
          pendingHandoffSummaryId: null,
          expectedSessionId: target.sessionId,
          now,
        });
        registerNewSessionGeneration({
          instanceId: target.instanceId,
          side: target.side,
          chatId: target.chatId,
          projectId: target.projectId,
          sessionId,
          sessionFile: null,
          previousSessionId: null,
          startedAt: now,
          now,
        });
        newSessions.push({
          instanceId: target.instanceId,
          side: target.side,
          previousSessionId: target.sessionId,
          sessionId,
        });
      }
      if (input.kind === "clear_history") {
        const nextRevision = row.historyRevision + 1;
        db.update(chat).set({ historyRevision: nextRevision }).where(eq(chat.id, row.id)).run();
        db.delete(chatReadMarker).where(eq(chatReadMarker.chatId, row.id)).run();
        db.update(collabDelivery)
          .set({ status: "cancelled", updatedAt: new Date(now) })
          .where(
            and(
              eq(collabDelivery.collabChatId, row.id),
              inArray(collabDelivery.status, ["queued", "waiting_lead"]),
            ),
          )
          .run();
      }
      const op = db
        .insert(chatCommandOperation)
        .values({
          id: newId(ID_PREFIXES.chatCommandOperation),
          chatId: row.id,
          kind: input.kind,
          requestedBy: input.ctx.userId,
          requestKey: input.requestKey,
          state: "succeeded",
          startedAt: new Date(now),
          deadlineAt: new Date(now + COMPRESS_COMMAND_TIMEOUT_MS),
          finishedAt: new Date(now),
          errorCode: null,
          resultSessionId: newSessions[0]?.sessionId ?? null,
          summaryId: null,
          payload: { newSessions },
        })
        .returning()
        .get();
      return op;
    })();
    signalSchedulerChange();
  }
  publishProjectChange(touchedProject, row.id);
  return {
    operation: operationView(resultOperation),
    state: getChatCommandState(input.chatId, input.ctx, now),
  };
}

/** 找到可执行的手动压缩摘要任务；每任务对应一条 operation payload。 */
export function listRunnableManualCompressTargets(now: number) {
  expireChatCommandOperations(now);
  const ops = db
    .select()
    .from(chatCommandOperation)
    .where(
      and(eq(chatCommandOperation.state, "running"), eq(chatCommandOperation.kind, "compress")),
    )
    .orderBy(asc(chatCommandOperation.startedAt), asc(chatCommandOperation.id))
    .all();
  const jobs: { op: OperationRow; target: CompressTargetInput; job: SessionSummaryJobShape }[] = [];
  for (const op of ops) {
    for (const target of payloadOf(op).targets ?? []) {
      const summary = db
        .select()
        .from(sessionSummary)
        .where(eq(sessionSummary.id, target.summaryId))
        .get();
      if (!summary || summary.status !== "dispatched") continue;
      jobs.push({
        op,
        target,
        job: {
          usageId: target.summaryId,
          scheduleInstanceId: target.instanceId,
          side: target.side,
          sessionId: target.sessionId,
          chatId: target.chatId,
          projectId: target.projectId,
          replyRunId: target.replyRunId,
          instruction: target.instruction,
          maxOutputTokens: target.maxOutputTokens,
          previousSessionId: target.lineagePreviousSessionId,
          expectedReusableTokens: target.expectedReusableTokens,
          generation: target.generation,
        },
      });
    }
  }
  return jobs;
}

export type SessionSummaryJobShape = SessionSummaryRunnerInput & {
  expectedReusableTokens: number;
  generation: number;
};

export function markManualSummaryRequestSent(
  opId: string,
  usageId: string,
  sentAt: number,
): boolean {
  const op = db.select().from(chatCommandOperation).where(eq(chatCommandOperation.id, opId)).get();
  if (!op || op.state !== "running" || op.deadlineAt.getTime() <= sentAt) return false;
  return markSessionSummaryRequestSent(usageId, sentAt);
}

/** 完成一次手动压缩摘要请求：未过期且 operation 仍 running 才推进，否则丢弃结果。 */
export function completeManualCompressTarget(input: {
  opId: string;
  target: CompressTargetInput;
  outcome: Parameters<typeof finalizeSessionSummary>[1];
  now: number;
}): void {
  const op = db
    .select()
    .from(chatCommandOperation)
    .where(eq(chatCommandOperation.id, input.opId))
    .get();
  if (!op || op.state !== "running" || op.deadlineAt.getTime() <= input.now) {
    sqlite.transaction(() => {
      if (op && op.state === "running")
        failOperationInTx(op, input.now, "compress_timeout", "compress_timeout");
      else markSummaryDropped(input.target.summaryId, input.now, "compress_timeout");
    })();
    return;
  }
  finalizeSessionSummary(input.target.summaryId, input.outcome, input.now);
}

function markSummaryDropped(summaryId: string, now: number, errorCode: string): void {
  const summary = db.select().from(sessionSummary).where(eq(sessionSummary.id, summaryId)).get();
  if (!summary) return;
  if (summary.status === "dispatched") {
    db.update(sessionSummary)
      .set({
        status: "failed",
        errorCode,
        errorMessage: "命令超时或已取消，摘要结果已丢弃",
        updatedAt: new Date(now),
      })
      .where(eq(sessionSummary.id, summaryId))
      .run();
  }
}

/** 一次操作的所有目标摘要都结束后统一提交：全部成功才原子切换全部目标。 */
export function finishManualCompressOperation(input: {
  opId: string;
  now: number;
}): OperationRow | undefined {
  expireChatCommandOperations(input.now);
  return sqlite.transaction(() => {
    const op = db
      .select()
      .from(chatCommandOperation)
      .where(eq(chatCommandOperation.id, input.opId))
      .get();
    if (!op) return undefined;
    const payload = payloadOf(op);
    const targets = payload.targets ?? [];
    if (op.state !== "running") return op;
    if (op.deadlineAt.getTime() <= input.now) {
      return failOperationInTx(op, input.now, "compress_timeout", "compress_timeout");
    }
    const summaries = targets.map((target) =>
      db.select().from(sessionSummary).where(eq(sessionSummary.id, target.summaryId)).get(),
    );
    if (summaries.some((s) => !s || s.status !== "completed")) {
      return failOperationInTx(op, input.now, "compress_failed", "compress_failed");
    }
    const chatRow = db.select().from(chat).where(eq(chat.id, op.chatId)).get();
    if (!chatRow) return failOperationInTx(op, input.now, "chat_missing", "compress_failed");
    const related = relatedInstances(chatRow);
    const instanceIds = related.map((r) => r.instanceId);
    const active = db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(
        and(
          inArray(agentRun.status, [...CHAT_COMMAND_ACTIVE_RUN_STATUSES]),
          instanceIds.length
            ? or(eq(agentRun.chatId, chatRow.id), inArray(agentRun.instanceId, instanceIds))
            : eq(agentRun.chatId, chatRow.id),
        ),
      )
      .limit(1)
      .get();
    if (active) return failOperationInTx(op, input.now, "active_run", "compress_failed");
    const newSessions: NonNullable<OperationPayload["newSessions"]> = [];
    const moved: {
      target: CompressTargetInput;
      newSessionId: string;
      handoff: ReturnType<typeof buildHandoffFromCompletedSummary>;
    }[] = [];
    for (const target of targets) {
      const pointer = readSessionPointer(target.instanceId, target.side);
      if (pointer?.sessionId !== target.sessionId)
        return failOperationInTx(op, input.now, "session_conflict", "compress_failed");
      const built = buildHandoffFromCompletedSummary({
        instanceId: target.instanceId,
        side: target.side,
        previousSessionId: target.sessionId,
        summaryId: target.summaryId,
        oldSessionFile: target.oldSessionFile,
        now: input.now,
      });
      if (!built.ok) {
        return failOperationInTx(op, input.now, `handoff_${built.reason}`, "handoff_failed");
      }
      moved.push({ target, newSessionId: generateNewSessionId(), handoff: built });
    }
    for (const item of moved) {
      const { target, newSessionId, handoff } = item;
      if (!handoff.ok) continue;
      ensureSessionPointer({
        instanceId: target.instanceId,
        side: target.side,
        chatId: target.chatId,
        projectId: target.projectId,
        sessionId: target.sessionId,
        now: input.now,
      });
      moveSessionPointer({
        instanceId: target.instanceId,
        side: target.side,
        chatId: target.chatId,
        projectId: target.projectId,
        previousSessionId: target.sessionId,
        sessionId: newSessionId,
        pendingHandoff: handoff.handoff,
        pendingHandoffSummaryId: handoff.summaryId,
        expectedSessionId: target.sessionId,
        now: input.now,
      });
      registerNewSessionGeneration({
        instanceId: target.instanceId,
        side: target.side,
        chatId: target.chatId,
        projectId: target.projectId,
        sessionId: newSessionId,
        sessionFile: null,
        previousSessionId: target.sessionId,
        startedAt: input.now,
        now: input.now,
      });
      newSessions.push({
        instanceId: target.instanceId,
        side: target.side,
        previousSessionId: target.sessionId,
        sessionId: newSessionId,
      });
    }
    const updated = db
      .update(chatCommandOperation)
      .set({
        state: "succeeded",
        finishedAt: new Date(input.now),
        resultSessionId: newSessions[0]?.sessionId ?? null,
        payload: { ...payload, newSessions },
      })
      .where(and(eq(chatCommandOperation.id, op.id), eq(chatCommandOperation.state, "running")))
      .returning()
      .get();
    return updated ?? failOperationInTx(op, input.now, "operation_conflict", "compress_failed");
  })();
}

/** 手工请求失败时把 op 标为失败并丢弃摘要。 */
export function failManualCompressOperation(
  opId: string,
  errorCode: string,
  now: number,
): OperationRow | undefined {
  return sqlite.transaction(() => {
    const op = db
      .select()
      .from(chatCommandOperation)
      .where(eq(chatCommandOperation.id, opId))
      .get();
    if (!op || op.state !== "running") return op;
    return failOperationInTx(op, now, errorCode, errorCode);
  })();
}

export function manualCompressOperationById(opId: string): OperationRow | undefined {
  return db.select().from(chatCommandOperation).where(eq(chatCommandOperation.id, opId)).get();
}
