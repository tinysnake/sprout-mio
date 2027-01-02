import { projectRunAttentionPolicy, runAttentionFacts } from "./run-attention";
import { crewResourcesReady, hasCrewResourceGate, freezeCrewResources } from "./crew-resource";
import { markChannelReplyIncomplete } from "./channel-delivery";
import { cancelInvalidAssistantInputs } from "./assistant";
import { isAssistantWorkingDm, relayAssistantWork } from "./assistant-dispatch";
import { enrollChatWatches } from "./assistant-interest";
import { automationSourceFor } from "./automation-source";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type {
  AgentRun,
  AgentRunInput,
  AgentRunStatus,
  ChatRunActivity,
  ChatRunSummary,
  RunConfigSnapshot,
} from "../contracts/agent-run";
import type { AgentInstance, Chat, Message } from "../contracts/chat";
import { AGENT_SIDE, sideForChatRun } from "../contracts/agent-execution";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { currentHistoryRevision } from "./chat-history";
import { publicMessageKindCondition } from "./message-visibility";
import { publishProjectChange } from "./change-feed";
import {
  agentInstance,
  agentProfile,
  agentRun,
  agentRunInput,
  approvalDelivery,
  chat,
  chatThread,
  diagnosticEvent,
  message,
  projectMember,
  task,
  collabParticipant,
  project,
} from "../db/schema";
import { ProjectAccessError } from "./access";
import type { ProjectContext } from "./access";
import { getChat, ensureInstance, readCrewLeadId, sendMessage } from "./chat";
import { cancelInvalidAutomationInputs } from "./automation-input";
import { cancelInvalidTaskStartInputs } from "./task-input";
import { signalSchedulerChange } from "./scheduler-signal";
import {
  cancelUnsentSessionSummaries,
  recordMainReplyCompleted,
  resetSessionAfterContextOverflow,
} from "./session-continuity";
import { ensureSessionPointer } from "./session-pointer";
import { taskResponsibilityFacts, TaskError } from "./task-capabilities";
import {
  clearRunActivity,
  readRunReplyText,
  settleRunActivity,
} from "../server/pi-host/run-activity";
import { interruptApprovalCardsForRunInput, stopApprovalCardsForRun } from "./approval-interrupt";

import { handleRunOutcome } from "./fault-store";

export class AgentRunError extends Error {
  constructor(
    readonly code: "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "AgentRunError";
  }
}

const NEXT: Record<AgentRunStatus, readonly AgentRunStatus[]> = {
  queued: ["running", "failed", "aborted", "interrupted"],
  running: ["completed", "failed", "aborted", "interrupted"],
  completed: [],
  failed: [],
  aborted: [],
  interrupted: [],
};

function toRun(row: typeof agentRun.$inferSelect): AgentRun {
  const attention = runAttentionFacts(row, new Date());
  return {
    ...(attention ? { attention } : {}),
    id: row.id,
    side: row.side,
    ...(row.originRunId ? { originRunId: row.originRunId } : {}),
    instanceId: row.instanceId,
    chatId: row.chatId,
    projectId: row.projectId,
    requestId: row.requestId,
    status: row.status,
    queuedAt: row.queuedAt.toISOString(),
    sessionId: row.sessionId,
    ...(row.startedAt ? { startedAt: row.startedAt.toISOString() } : {}),
    ...(row.settledAt ? { settledAt: row.settledAt.toISOString() } : {}),
    ...(row.stopReason ? { stopReason: row.stopReason } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    ...(row.configSnapshot ? { configSnapshot: row.configSnapshot } : {}),
    ...(row.activity ? { activity: row.activity } : {}),
    ...(row.assistantMessageId ? { assistantMessageId: row.assistantMessageId } : {}),
  };
}

function runRow(id: string, ctx: ProjectContext): typeof agentRun.$inferSelect {
  const found = db
    .select({ run: agentRun, owner: chat })
    .from(agentRun)
    .innerJoin(chat, and(eq(chat.id, agentRun.chatId), eq(chat.projectId, agentRun.projectId)))
    .where(and(eq(agentRun.id, id), eq(agentRun.historyRevision, chat.historyRevision)))
    .get();
  if (!found) throw new ProjectAccessError();
  const current = getChat(found.owner.id, ctx);
  if (current.projectId !== found.run.projectId) throw new ProjectAccessError();
  return found.run;
}

export function getAgentRun(id: string, ctx: ProjectContext): AgentRun {
  return toRun(runRow(id, ctx));
}

export function listAgentRuns(chatId: string, ctx: ProjectContext): AgentRun[] {
  const current = getChat(chatId, ctx);
  return db
    .select()
    .from(agentRun)
    .where(
      and(
        eq(agentRun.chatId, chatId),
        eq(agentRun.projectId, current.projectId),
        eq(agentRun.historyRevision, current.historyRevision ?? 0),
      ),
    )
    .orderBy(asc(agentRun.queuedAt), asc(sql`rowid`))
    .all()
    .map(toRun);
}

function toChatRunSummary(row: typeof agentRun.$inferSelect): ChatRunSummary {
  const { configSnapshot, activity, ...run } = toRun(row);
  return {
    ...run,
    ...(configSnapshot?.sessionFile ? { sessionFile: configSnapshot.sessionFile } : {}),
    // 有产出消息的记录已在消息底部呈现，轮询不再重复搬运；
    // 失败/中止 run 没有消息，只能从 latest 摘要里读到自己的记录。
    ...(activity && !run.assistantMessageId ? { activity } : {}),
  };
}

/** 详情页每 tick 只观察活跃 run：已结算的 run 状态不会再变。 */
export function listActiveAgentRuns(
  chatId: string,
  ctx: ProjectContext,
  side?: AgentRun["side"],
): ChatRunSummary[] {
  const current = getChat(chatId, ctx);
  return db
    .select()
    .from(agentRun)
    .where(
      and(
        eq(agentRun.chatId, chatId),
        eq(agentRun.projectId, current.projectId),
        eq(agentRun.historyRevision, current.historyRevision ?? 0),
        side && eq(agentRun.side, side),
        inArray(agentRun.status, ["queued", "running"]),
      ),
    )
    .orderBy(asc(agentRun.queuedAt), asc(sql`rowid`))
    .all()
    .map(toChatRunSummary);
}

/** 状态标签与失败原因看的是最近一条 run，与它是否还在跑无关。 */
export function latestAgentRun(
  chatId: string,
  ctx: ProjectContext,
  side?: AgentRun["side"],
): ChatRunSummary | null {
  const current = getChat(chatId, ctx);
  const row = db
    .select()
    .from(agentRun)
    .where(
      and(
        eq(agentRun.chatId, chatId),
        eq(agentRun.projectId, current.projectId),
        eq(agentRun.historyRevision, current.historyRevision ?? 0),
        side && eq(agentRun.side, side),
      ),
    )
    .orderBy(desc(agentRun.queuedAt), desc(sql`rowid`))
    .limit(1)
    .get();
  return row ? toChatRunSummary(row) : null;
}

export function listChatRunActivities(chatId: string, ctx: ProjectContext): ChatRunActivity[] {
  const current = getChat(chatId, ctx);
  return db
    .select()
    .from(agentRun)
    .where(
      and(
        eq(agentRun.chatId, chatId),
        eq(agentRun.projectId, current.projectId),
        eq(agentRun.historyRevision, current.historyRevision ?? 0),
        isNotNull(agentRun.activity),
        or(isNotNull(agentRun.assistantMessageId), isNotNull(agentRun.originRunId)),
      ),
    )
    .orderBy(asc(agentRun.queuedAt), asc(sql`rowid`))
    .all()
    .flatMap((row: typeof agentRun.$inferSelect) =>
      row.activity && (row.assistantMessageId || row.originRunId)
        ? [
            {
              runId: row.id,
              instanceId: row.instanceId,
              side: row.side,
              queuedAt: row.queuedAt.toISOString(),
              ...(row.originRunId ? { originRunId: row.originRunId } : {}),
              ...(row.assistantMessageId ? { assistantMessageId: row.assistantMessageId } : {}),
              status: row.status,
              ...(runAttentionFacts(row, new Date())
                ? { attention: runAttentionFacts(row, new Date())! }
                : {}),
              activity: row.activity,
            },
          ]
        : [],
    );
}

export function listAgentRunInputs(id: string, ctx: ProjectContext): AgentRunInput[] {
  runRow(id, ctx);
  return db
    .select({ input: agentRunInput })
    .from(agentRunInput)
    .innerJoin(message, eq(message.id, agentRunInput.messageId))
    .where(and(eq(agentRunInput.runId, id), publicMessageKindCondition()))
    .orderBy(asc(message.createdAt), asc(sql`${message}.rowid`))
    .all()
    .map(({ input }: { input: typeof agentRunInput.$inferSelect }) => ({
      runId: input.runId,
      messageId: input.messageId,
      disposition: input.disposition,
      admittedAt: input.admittedAt?.toISOString(),
      deliveredAt: input.deliveredAt?.toISOString(),
      cancelledAt: input.cancelledAt?.toISOString(),
      cancelReason: input.cancelReason ?? undefined,
    }));
}

function diagnostic(
  row: typeof agentRun.$inferSelect,
  event: string,
  detail: string,
  level: "info" | "warn" | "error" = "info",
  now: Date = new Date(),
) {
  db.insert(diagnosticEvent)
    .values({
      id: newId(ID_PREFIXES.diagnostic),
      at: now,
      level,
      event,
      requestId: row.requestId,
      projectId: row.projectId,
      chatId: row.chatId,
      instanceId: row.instanceId,
      runId: row.id,
      message: detail,
    })
    .run();
}

type RunScope = {
  instanceId: string;
  chatId: string;
  projectId: string;
  side?: AgentRun["side"];
  originRunId?: string;
};

function scopeSide(scope: RunScope): AgentRun["side"] {
  if (scope.side === AGENT_SIDE.working) return AGENT_SIDE.working;
  const current = db.select().from(chat).where(eq(chat.id, scope.chatId)).get();
  const instance = db
    .select()
    .from(agentInstance)
    .where(eq(agentInstance.id, scope.instanceId))
    .get();
  const profile =
    instance &&
    db.select().from(agentProfile).where(eq(agentProfile.id, instance.agentProfileId)).get();
  const humanDm = current?.kind === "dm" && current.ownerKind === "human";
  if (scope.side === AGENT_SIDE.chat && (!humanDm || !profile?.chatSideEnabled)) {
    throw new AgentRunError("conflict", "对话侧只在已启用的 Human DM 中运行");
  }
  return profile && humanDm ? sideForChatRun(profile) : AGENT_SIDE.working;
}

/** 同一侧先接入运行中的 run，再复用最早排队的 run。每个 DM 交办单独排队。 */
function activeRunFor(
  scope: RunScope,
  requestId: string,
  now?: Date,
): typeof agentRun.$inferSelect {
  const side = scopeSide(scope);
  const active = db
    .select()
    .from(agentRun)
    .where(
      and(
        eq(agentRun.instanceId, scope.instanceId),
        eq(agentRun.side, side),
        inArray(agentRun.status, ["queued", "running"]),
      ),
    )
    .orderBy(desc(sql`${agentRun.status} = 'running'`), asc(agentRun.queuedAt), asc(sql`rowid`))
    .get();
  if (active && !scope.originRunId) {
    if (active.chatId !== scope.chatId || active.projectId !== scope.projectId) {
      throw new AgentRunError("conflict", "Run 归属不一致");
    }
    return active;
  }
  const pointer = ensureSessionPointer({
    instanceId: scope.instanceId,
    side,
    chatId: scope.chatId,
    projectId: scope.projectId,
    sessionId: side === AGENT_SIDE.chat ? `${scope.instanceId}-${side}` : scope.instanceId,
    now: (now ?? new Date()).getTime(),
  });
  const sessionId = pointer.sessionId;
  const created = db
    .insert(agentRun)
    .values({
      id: newId(ID_PREFIXES.run),
      instanceId: scope.instanceId,
      chatId: scope.chatId,
      historyRevision: currentHistoryRevision(scope.chatId),
      projectId: scope.projectId,
      requestId,
      status: "queued",
      side,
      originRunId: scope.originRunId,
      sessionId,
      ...(now ? { queuedAt: now } : {}),
    })
    .returning()
    .get();
  enrollChatWatches(created, now ?? new Date());
  diagnostic(created, "agent_run.queued", "Agent run 已排队", "info", now);
  return created;
}

/** 这条消息是否已经属于该 instance 的某条 run（任何状态）。 */
function runIdOfMessage(messageId: string, instanceId: string): string | undefined {
  return db
    .select({ runId: agentRunInput.runId })
    .from(agentRunInput)
    .innerJoin(agentRun, eq(agentRun.id, agentRunInput.runId))
    .where(and(eq(agentRunInput.messageId, messageId), eq(agentRun.instanceId, instanceId)))
    .get()?.runId;
}

/**
 * 把一条人类消息挂到某个 instance 的活跃 run 上；没有活跃 run 就排队一条新 run。
 * DM 与群/频道派发共用这一步，保证「同一 instance 串行」只有一份实现。
 *
 * 幂等（N01）：同一 (message, agentProfile) 在整条生命周期里至多一条 run、一条输入
 * （instance 与 agent profile 在一条对话里一一对应，因此按 instance 判即可）。
 * 重复投递同一个已保存的消息——活跃 run 上重投、或两条 run 都已终结后重投——
 * 返回既有结果，既不抛 `SQLITE_CONSTRAINT_PRIMARYKEY`，也不为每个 Agent 再开第二条 run。
 */
export function attachMessageToRun(
  saved: Pick<Message, "id">,
  current: Chat,
  instance: Pick<AgentInstance, "id">,
  ctx: ProjectContext,
  options: { skipInterrupt?: boolean; side?: AgentRun["side"] } = {},
): void {
  if (runIdOfMessage(saved.id, instance.id)) return;
  const scope = {
    instanceId: instance.id,
    chatId: current.id,
    projectId: current.projectId,
    side: options.side,
  };
  const side = scopeSide(scope);
  const activeBefore = db
    .select({ id: agentRun.id, status: agentRun.status })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.instanceId, instance.id),
        eq(agentRun.side, side),
        eq(agentRun.chatId, current.id),
        eq(agentRun.projectId, current.projectId),
        inArray(agentRun.status, ["queued", "running"]),
      ),
    )
    .get();
  const run = activeRunFor({ ...scope, side }, ctx.requestId);
  db.insert(agentRunInput)
    .values({ runId: run.id, messageId: saved.id, disposition: "pending" })
    .run();
  if (activeBefore && !options.skipInterrupt) {
    interruptApprovalCardsForRunInput(run.id, saved.id);
  }
}

/**
 * 恢复路径专用：把一条已有输入从终态 run 迁到当前活跃或新排的 run。
 * 因为 admitted 输入不能原地改回 pending（数据库触发器保护），这里只删除内部输入行再按首次投递插入；
 * 同一 instance 已有活跃 run 持有该消息时直接复用，不重复创建输入/run。
 */
export function reattachMessageToRun(
  messageId: string,
  current: Chat,
  instance: Pick<AgentInstance, "id">,
  ctx: ProjectContext,
  options: { skipInterrupt?: boolean; side?: AgentRun["side"] } = {},
): { runId: string; reusedActive: boolean } {
  const existing = db
    .select({
      runId: agentRunInput.runId,
      runStatus: agentRun.status,
      instanceId: agentRun.instanceId,
    })
    .from(agentRunInput)
    .innerJoin(agentRun, eq(agentRun.id, agentRunInput.runId))
    .where(and(eq(agentRunInput.messageId, messageId), eq(agentRun.instanceId, instance.id)))
    .all();
  const activeExisting = existing.find(
    (row: { runId: string; runStatus: string; instanceId: string }) =>
      row.runStatus === "queued" || row.runStatus === "running",
  );
  if (activeExisting) {
    return { runId: activeExisting.runId, reusedActive: true };
  }
  for (const row of existing) {
    db.delete(agentRunInput)
      .where(and(eq(agentRunInput.runId, row.runId), eq(agentRunInput.messageId, messageId)))
      .run();
  }
  const scope = {
    instanceId: instance.id,
    chatId: current.id,
    projectId: current.projectId,
    side: options.side,
  };
  const side = scopeSide(scope);
  const activeBefore = db
    .select({ id: agentRun.id })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.instanceId, instance.id),
        eq(agentRun.side, side),
        eq(agentRun.chatId, current.id),
        eq(agentRun.projectId, current.projectId),
        inArray(agentRun.status, ["queued", "running"]),
      ),
    )
    .get();
  const run = activeRunFor({ ...scope, side }, ctx.requestId);
  db.insert(agentRunInput).values({ runId: run.id, messageId, disposition: "pending" }).run();
  if (activeBefore && !options.skipInterrupt) {
    interruptApprovalCardsForRunInput(run.id, messageId);
  }
  return { runId: run.id, reusedActive: Boolean(activeBefore) };
}

/**
 * 审批卡结果按「原 Agent / 原 Chat」显式输入：不按 Crew lead 或提及规则改投其他 Agent。
 * 调用方先检查权限、显式停止与失权；这里只保证实例归属与输入幂等。
 */
export function appendApprovalRunInput(
  messageId: string,
  target: { projectId: string; chatId: string; instanceId: string; profileId: string },
  requestId: string,
): string {
  return sqlite
    .transaction(() => {
      const saved = db
        .select({ id: message.id })
        .from(message)
        .where(eq(message.id, messageId))
        .get();
      if (!saved) throw new AgentRunError("not_found", "审批结果消息不存在");
      const instance = db
        .select()
        .from(agentInstance)
        .where(eq(agentInstance.id, target.instanceId))
        .get();
      if (
        !instance ||
        instance.chatId !== target.chatId ||
        instance.projectId !== target.projectId ||
        instance.agentProfileId !== target.profileId
      )
        throw new AgentRunError("conflict", "审批结果目标实例不匹配");
      const existing = runIdOfMessage(messageId, target.instanceId);
      if (existing) return existing;
      const run = activeRunFor(
        {
          instanceId: target.instanceId,
          chatId: target.chatId,
          projectId: target.projectId,
          side: AGENT_SIDE.working,
        },
        requestId,
      );
      db.insert(agentRunInput).values({ runId: run.id, messageId, disposition: "pending" }).run();
      return run.id;
    })
    .immediate();
}

/**
 * Delegation delivery attaches a prompt message that lives in the child delegation Chat but is
 * consumed by the lead's run in the parent Crew Chat. `delegationPromptForChatId` is the explicit
 * alias read by `firstPendingRunInput`; the message never appears in the Crew timeline.
 */
export function attachDelegationInput(
  messageId: string,
  chatId: string,
  instanceId: string,
  projectId: string,
): string {
  const current = db.select().from(chat).where(eq(chat.id, chatId)).get();
  if (!current || current.projectId !== projectId)
    throw new AgentRunError("not_found", "委派对话不存在");
  const run = activeRunFor(
    { instanceId, chatId: current.id, projectId: current.projectId, side: AGENT_SIDE.working },
    "delegation-delivery",
  );
  const exists = db
    .select({ messageId: agentRunInput.messageId })
    .from(agentRunInput)
    .where(and(eq(agentRunInput.runId, run.id), eq(agentRunInput.messageId, messageId)))
    .get();
  if (!exists)
    db.insert(agentRunInput).values({ runId: run.id, messageId, disposition: "pending" }).run();
  return run.id;
}

/** 撤销一条尚未 admit 的准入行；判为不可投递的输入靠它让选择循环前进。 */
export function dropRunInput(runId: string, messageId: string): void {
  db.delete(agentRunInput)
    .where(
      and(
        eq(agentRunInput.runId, runId),
        eq(agentRunInput.messageId, messageId),
        eq(agentRunInput.disposition, "pending"),
        isNull(agentRunInput.admittedAt),
      ),
    )
    .run();
}

/** Worker dispatch input: the handoff message and the worker run commit together. */
export function ensureDelegationWorkerRun(
  childChatId: string,
  workerProfileId: string,
  messageId: string,
  ctx: ProjectContext,
): string {
  const current = getChat(childChatId, ctx);
  const instance = ensureInstance(current.id, workerProfileId, ctx);
  attachMessageToRun({ id: messageId }, current, instance, ctx, { side: AGENT_SIDE.working });
  return runIdOfMessage(messageId, instance.id)!;
}

/** Dedicated Task delivery: re-read persisted responsibility; never use chat wake routing. */
export function appendTaskStartRunInput(messageId: string, ctx: ProjectContext): string {
  return sqlite
    .transaction(() => {
      const saved = db.select().from(message).where(eq(message.id, messageId)).get();
      const currentTask = saved?.taskId
        ? db.select().from(task).where(eq(task.id, saved.taskId)).get()
        : undefined;
      if (
        !saved ||
        saved.taskRecordKind !== "start" ||
        saved.senderKind !== "human" ||
        ctx.agent ||
        saved.senderId !== ctx.userId ||
        !currentTask ||
        currentTask.status !== "assigned" ||
        currentTask.chatId !== saved.chatId ||
        currentTask.projectId !== saved.taskProjectId ||
        currentTask.assignmentRevision !== saved.taskAssignmentRevision
      )
        throw new TaskError("conflict", "开始消息的任务上下文已变化");
      const current = getChat(saved.chatId, ctx);
      const responsibility = taskResponsibilityFacts(current.id, ctx);
      const governance = db.select().from(chat).where(eq(chat.id, current.id)).get()!;
      if (
        responsibility.kind !== "agent" ||
        responsibility.agentProfileId !== saved.taskStartRecipientId ||
        governance.governanceRevision !== saved.taskGovernanceRevision
      )
        throw new TaskError("conflict", "开始消息的负责人已变化");
      const instance = ensureInstance(current.id, responsibility.agentProfileId, ctx);
      attachMessageToRun({ id: saved.id }, current, instance, ctx, { side: AGENT_SIDE.working });
      return runIdOfMessage(saved.id, instance.id)!;
    })
    .immediate();
}

/**
 * I-P8b T3/T7：挂靠超时提醒唤醒 Group 的 Agent owner。
 *
 * 这是「直接唤醒」：不经 LLM/JEV 判定，直接把提醒消息挂到 owner 在本对话的 instance 上
 * （与人工消息共用一个原语，因此幂等与「同一 instance 串行」的语义完全一致）。
 * 排队出来的 run 由 `queuedRunWork` 交给执行面，唤醒内容就是那条提醒消息本身。
 *
 * 失败（owner 已不在本对话的成员表里、或对话不可达）会抛出，由调用方按 T8 复用既有
 * 重试规则重试；这里不新造退避与次数。
 */
export function appendSystemOwnerRunInput(
  messageId: string,
  agentProfileId: string,
  ctx: ProjectContext,
): string {
  return sqlite
    .transaction(() => {
      const saved = db.select().from(message).where(eq(message.id, messageId)).get();
      if (!saved) throw new AgentRunError("not_found", "系统提醒消息不存在");
      const current = getChat(saved.chatId, ctx);
      const instance = ensureInstance(current.id, agentProfileId, ctx);
      attachMessageToRun({ id: saved.id }, current, instance, ctx, { side: AGENT_SIDE.working });
      return runIdOfMessage(saved.id, instance.id)!;
    })
    .immediate();
}

export function appendEscrowTimeoutOwnerRunInput(
  messageId: string,
  agentProfileId: string,
  ctx: ProjectContext,
): string {
  return appendSystemOwnerRunInput(messageId, agentProfileId, ctx);
}

/**
 * `completed` 的 run 把仍未投递的输入交给同一 instance 的下一轮
 * （`docs/communication-decisions.md` 的「当前一轮结束前仍未处理的消息进入下一轮」）。
 *
 * 这是 A01 的唯一解释点：交接靠**改挂输入行**（`run_id` 换成下一轮的 run），不是复制——
 * 一条消息在整条生命周期里只有一条 `agent_run_input`，否则「每条人类消息恰一条输入」就不再成立。
 *
 * 边界：只有 `completed` 交接。`failed` / `aborted` / `interrupted` 保持现状不动，
 * 因为（1）失败可能发生在输入投递之前，自动开下一轮会变成无限重试（A02 的必败 run 就是这种）；
 * （2）人类停止不能被自动开的下一轮抵消（d10/d11，`o-turn-semantics` 也钉住 aborted 后 pending 仍为 pending）。
 * 这两类的处置语义归后续阶段，不在这里用猜测的理由取消。
 */
function carryPendingInputsToNextRound(
  run: typeof agentRun.$inferSelect,
  requestId: string,
  internalOnly: boolean,
): void {
  const pending = db
    .select({ messageId: agentRunInput.messageId })
    .from(agentRunInput)
    .innerJoin(message, eq(message.id, agentRunInput.messageId))
    .where(
      and(
        internalOnly ? eq(message.senderKind, "assistant_work_input") : undefined,
        eq(agentRunInput.runId, run.id),
        eq(agentRunInput.disposition, "pending"),
        isNull(agentRunInput.admittedAt),
      ),
    )
    .all();
  if (pending.length === 0) return;
  // 下一轮就是「同 instance 没有活跃 run」时新排的那条 run；所有未投递输入共用它。
  const next = activeRunFor(
    { instanceId: run.instanceId, chatId: run.chatId, projectId: run.projectId, side: run.side },
    requestId,
  );
  for (const entry of pending) {
    db.update(agentRunInput)
      .set({ runId: next.id, assistantContext: null, assistantContextSubmittedAt: null })
      .where(and(eq(agentRunInput.runId, run.id), eq(agentRunInput.messageId, entry.messageId)))
      .run();
  }
  diagnostic(
    next,
    "agent_run.inputs_carried",
    `上一轮结束时未投递的 ${pending.length} 条输入已交给下一轮`,
  );
}

/**
 * DM 里唯一的 Agent 是否还在这条对话上（A02）：对话未归档，且该 Agent 仍是 Project 成员。
 *
 * 不能只靠 `chat_effective_member`：它的 DM 分支为了让历史可读，对历史成员放行、不查
 * `project_member`（d19 在 `sendMessage` 里已经补了同一层判定，这是排队入口的那一份）。
 * 少了它，Agent 移出 Project 后旧 DM 仍会接受 Human 消息、落库、排一条必败的 run——
 * 先成功再失败（`remote_run_inactive`），正是 A02 的缺陷。
 */
function assertDmAgentParticipates(current: Chat, agentProfileId: string): void {
  if (current.archivedAt) throw new AgentRunError("conflict", "对话已归档，不能继续发送消息");
  const membership = db
    .select({ addedBy: projectMember.addedBy })
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, current.projectId),
        eq(projectMember.agentProfileId, agentProfileId),
      ),
    )
    .get();
  if (!membership) throw new AgentRunError("conflict", "该 Agent 已不在 Project，对话不可继续");
}

/**
 * 自动化消息的输入入口：调用方已按目标解析出具体 Agent（Crew 上是 lead），
 * 这里只负责把它接到该 Agent 在本对话的 instance 上。
 */
export function appendAutomationRunInput(
  messageId: string,
  agentProfileId: string,
  ctx: ProjectContext,
): void {
  const saved = db.select().from(message).where(eq(message.id, messageId)).get();
  if (!saved || saved.senderKind !== "automation" || !saved.automationTriggerId)
    throw new AgentRunError("conflict", "来源消息不存在");
  const current = getChat(saved.chatId, ctx);
  const instance = ensureInstance(current.id, agentProfileId, ctx);
  attachMessageToRun(
    {
      ...saved,
      senderKind: "automation",
      automationSource: automationSourceFor(saved.automationTriggerId),
      taskRecord: undefined,
      createdAt: saved.createdAt.toISOString(),
      mentions: [],
      skills: [],
    },
    current,
    instance,
    ctx,
    { side: AGENT_SIDE.working },
  );
}

/** 与 human message 共用事务，输入失败就回滚消息。 */
export function appendHumanRunInput(saved: Message, ctx: ProjectContext): void {
  const current = getChat(saved.chatId, ctx);
  if (saved.senderKind !== "human") return;
  if (current.kind === "thread") {
    const thread = db.select().from(chatThread).where(eq(chatThread.chatId, current.id)).get();
    if (!thread) throw new AgentRunError("not_found", "话题不存在");
    const member = db
      .select({ agentProfileId: projectMember.agentProfileId })
      .from(projectMember)
      .where(
        and(
          eq(projectMember.projectId, current.projectId),
          eq(projectMember.agentProfileId, thread.agentProfileId),
        ),
      )
      .get();
    if (!member) throw new AgentRunError("conflict", "话题绑定的 Agent 已不在 Project");
    const instance = ensureInstance(current.id, thread.agentProfileId, ctx);
    attachMessageToRun(saved, current, instance, ctx);
    return;
  }
  // DM 保持「一条消息一条 run」的既有语义：对话里恰有一个 instance，不看唤醒规则。
  if (current.kind === "dm") {
    const instance = db
      .select()
      .from(agentInstance)
      .where(eq(agentInstance.chatId, current.id))
      .get();
    if (!instance) throw new AgentRunError("not_found", "Instance 不存在");
    // 参与权先于排队：拒绝发生在写入之前，不靠执行时再失败。
    assertDmAgentParticipates(current, instance.agentProfileId);
    attachMessageToRun(saved, current, instance, ctx);
    return;
  }
  if (current.kind === "collab") {
    const row = db.select().from(chat).where(eq(chat.id, current.id)).get();
    if (row?.collabKind === "system") {
      const leadProfileId = db
        .select({ leadProfileId: project.leadProfileId })
        .from(project)
        .where(eq(project.id, current.projectId))
        .get()?.leadProfileId;
      if (!leadProfileId) return;
      const member = db
        .select()
        .from(projectMember)
        .where(
          and(
            eq(projectMember.projectId, current.projectId),
            eq(projectMember.agentProfileId, leadProfileId),
          ),
        )
        .get();
      if (!member) return;
      const instance = ensureInstance(current.id, leadProfileId, ctx);
      attachMessageToRun(saved, current, instance, ctx);
      return;
    }
    const parts = db
      .select()
      .from(collabParticipant)
      .where(eq(collabParticipant.collabChatId, current.id))
      .all();
    for (const part of parts) {
      const profileId =
        part.endpointKind === "agent"
          ? part.endpointProfileId
          : (readCrewLeadId(part.entryChatId) ?? null);
      if (!profileId) continue;
      const member = db
        .select()
        .from(projectMember)
        .where(
          and(
            eq(projectMember.projectId, current.projectId),
            eq(projectMember.agentProfileId, profileId),
          ),
        )
        .get();
      if (!member) continue;
      const instance = ensureInstance(current.id, profileId, ctx);
      attachMessageToRun(saved, current, instance, ctx);
    }
    return;
  }
  // Crew 只把人类消息交给 lead：Worker 从 lead 的显式委派得到输入，不按成员广播。
  const leadProfileId = readCrewLeadId(current.id);
  if (!leadProfileId) throw new AgentRunError("conflict", "Crew 还没有 lead，请先添加 Agent 成员");
  const leadInstance = ensureInstance(current.id, leadProfileId, ctx);
  attachMessageToRun(saved, current, leadInstance, ctx);
}

type TransitionData = {
  configSnapshot?: RunConfigSnapshot;
  stopReason?: string;
  errorCode?: string;
  errorMessage?: string;
  assistantMessageId?: string;
  originRunId?: string;
};

function assistantDmOrigin(row: typeof agentRun.$inferSelect, ctx: ProjectContext) {
  if (!isAssistantWorkingDm(row)) return undefined;
  return (
    latestAgentRun(row.chatId, ctx, AGENT_SIDE.chat)?.id ??
    activeRunFor(
      {
        instanceId: row.instanceId,
        chatId: row.chatId,
        projectId: row.projectId,
        side: AGENT_SIDE.chat,
      },
      row.requestId,
    ).id
  );
}

export function transitionAgentRun(
  id: string,
  status: AgentRunStatus,
  data: TransitionData,
  ctx: ProjectContext,
  workReply?: string,
): AgentRun {
  let settledActivity: ChatRunActivity["activity"] | undefined;
  let endedAt: Date | undefined;
  const run = sqlite
    .transaction(() => {
      const row = runRow(id, ctx);
      if (status === "running" && !crewResourcesReady(id))
        throw new AgentRunError("conflict", "Crew 资源尚未分配");
      if (!NEXT[row.status].includes(status))
        throw new AgentRunError("conflict", `Run 不能从 ${row.status} 变为 ${status}`);
      if (
        status === "running" &&
        (!data.configSnapshot || data.configSnapshot.sessionId !== row.sessionId)
      ) {
        throw new AgentRunError("conflict", "Run 缺少实际执行配置");
      }
      const terminal = status !== "queued" && status !== "running";
      const originRunId =
        data.originRunId ?? row.originRunId ?? (terminal ? assistantDmOrigin(row, ctx) : undefined);
      if (
        status === "completed" &&
        (data.stopReason !== "stop" ||
          (!data.assistantMessageId && !(originRunId && workReply?.trim())))
      ) {
        throw new AgentRunError("conflict", "Run 缺少正常完成结果");
      }
      if (status === "failed" && (!data.errorCode || !data.errorMessage?.trim())) {
        throw new AgentRunError("conflict", "Run 缺少失败原因");
      }
      // 收尾时把进程内的工作记录一并落库；终态之后的记录不再变化，
      // 因此由状态机自己取快照，调用方不需要记得传。收口时间与 settledAt 用同一个值。
      if (terminal) {
        endedAt = new Date();
        settledActivity = settleRunActivity(id, status, endedAt.getTime());
        if (originRunId) {
          const updatedAt = endedAt.toISOString();
          const reply = workReply ?? readRunReplyText(id);
          settledActivity = {
            current: null,
            entries: [],
            updatedAt,
            ...settledActivity,
            ...(reply
              ? { responseStream: { text: reply, updatedAt }, latestKind: "response_stream" }
              : {}),
          };
        }
      }
      const updated = db
        .update(agentRun)
        .set({
          ...data,
          ...(originRunId ? { originRunId } : {}),
          ...(settledActivity ? { activity: settledActivity } : {}),
          status,
          ...(status === "running"
            ? {
                startedAt: new Date(),
                attentionPolicySnapshot: projectRunAttentionPolicy(row.projectId),
              }
            : { settledAt: endedAt ?? new Date() }),
        })
        .where(and(eq(agentRun.id, id), eq(agentRun.status, row.status)))
        .returning()
        .get();
      if (!updated) throw new AgentRunError("conflict", "Run 状态已变更");
      if (status === "running") {
        cancelUnsentSessionSummaries(
          { instanceId: updated.instanceId, side: updated.side },
          "run_active",
          (endedAt ?? new Date()).getTime(),
        );
      }
      diagnostic(
        updated,
        `agent_run.${status}`,
        `Agent run ${status}`,
        status === "failed" ? "error" : status === "interrupted" ? "warn" : "info",
      );
      if (terminal) {
        relayAssistantWork(
          updated,
          workReply ?? readRunReplyText(id) ?? data.errorMessage ?? "",
          endedAt ?? new Date(),
        );
        freezeCrewResources({ runId: id }, "run_terminal");
        if (endedAt) {
          db.update(chatThread)
            .set({ lastActivityAt: endedAt })
            .where(eq(chatThread.chatId, row.chatId))
            .run();
          if (status === "completed") {
            recordMainReplyCompleted({
              runId: updated.id,
              instanceId: updated.instanceId,
              side: updated.side,
              chatId: updated.chatId,
              projectId: updated.projectId,
              sessionId: updated.sessionId,
              sessionFile: updated.configSnapshot?.sessionFile ?? null,
              replyEndedAt: endedAt.getTime(),
            });
          }
        }
      }
      return toRun(updated);
    })
    .immediate();
  // 只有在最外层事务里才能确认已经提交。嵌在外层事务时先保留内存快照，
  // 由外层提交后的调用方清理；外层回滚时下一次收尾仍能取到历史。
  if (settledActivity && !sqlite.inTransaction) clearRunActivity(id);
  // Run 状态是页面最在意的那条变化：一次转移同时影响对话与 Project 的运行列表。
  // 终态还驱动委派收尾，立即唤醒 scheduler 而不是等心跳。
  signalSchedulerChange(status !== "running");
  if (status === "failed" || status === "completed")
    handleRunOutcome(id, status, endedAt ?? new Date());
  publishProjectChange(run.projectId, run.chatId);
  return run;
}

/** Trusted internal allocator; callers revalidate control and responsibility under the writer lock. */
export function allocateRunFor(scope: RunScope, requestId: string, now: Date) {
  return activeRunFor(scope, requestId, now);
}

export function markAssistantWorkInputAdmitted(runId: string, messageId: string): void {
  db.update(agentRunInput)
    .set({ admittedAt: new Date() })
    .where(
      and(
        eq(agentRunInput.runId, runId),
        eq(agentRunInput.messageId, messageId),
        eq(agentRunInput.disposition, "pending"),
        isNull(agentRunInput.admittedAt),
      ),
    )
    .run();
}

export function markRunInputDelivered(
  id: string,
  messageId: string,
  ctx: ProjectContext,
  assistantContextHash?: string,
): void {
  sqlite
    .transaction(() => {
      const run = runRow(id, ctx);
      if (run.status !== "running") throw new AgentRunError("conflict", "Run 未运行");
      const input = db
        .select()
        .from(agentRunInput)
        .where(and(eq(agentRunInput.runId, id), eq(agentRunInput.messageId, messageId)))
        .get();
      if (input?.assistantContext?.contentHash !== assistantContextHash)
        throw new Error("assistant_context_receipt_mismatch");
      const changed = db
        .update(agentRunInput)
        .set({
          disposition: "delivered",
          deliveredAt: new Date(),
          ...(assistantContextHash ? { assistantContextSubmittedAt: new Date() } : {}),
        })
        .where(
          and(
            eq(agentRunInput.runId, id),
            eq(agentRunInput.messageId, messageId),
            eq(agentRunInput.disposition, "pending"),
          ),
        )
        .run();
      if (!changed.changes) throw new AgentRunError("conflict", "Run 输入不存在或已投递");
    })
    .immediate();
}

// Deferred approval answers are carried by the ordinary completed-run handoff.
function approvalInputAvailable(runId: string) {
  return sql`not exists (select 1 from ${approvalDelivery}
    where ${approvalDelivery.messageId} = ${agentRunInput.messageId}
    and ${approvalDelivery.runId} = ${runId}
    and ${approvalDelivery.state} = 'bound' and ${approvalDelivery.reason} = 'next_round')`;
}

export function pendingRunInputs(
  id: string,
  ctx: ProjectContext,
): {
  messageId: string;
  text: string;
  taskRecordKind: typeof message.$inferSelect.taskRecordKind;
  automationTriggerId: string | null;
  assistantProposalId: string | null;
  delegationPromptForChatId: string | null;
  senderKind: typeof message.$inferSelect.senderKind;
}[] {
  const row = runRow(id, ctx);
  cancelInvalidTaskStartInputs(id);
  cancelInvalidAutomationInputs(id);
  cancelInvalidAssistantInputs(id);
  return db
    .select({
      messageId: agentRunInput.messageId,
      text: message.body,
      taskRecordKind: message.taskRecordKind,
      automationTriggerId: message.automationTriggerId,
      assistantProposalId: message.assistantProposalId,
      delegationPromptForChatId: message.delegationPromptForChatId,
      senderKind: message.senderKind,
    })
    .from(agentRunInput)
    .innerJoin(
      message,
      and(
        eq(message.id, agentRunInput.messageId),
        or(eq(message.chatId, row.chatId), eq(message.delegationPromptForChatId, row.chatId)),
      ),
    )
    .where(
      and(
        eq(agentRunInput.runId, id),
        eq(agentRunInput.disposition, "pending"),
        isNull(agentRunInput.admittedAt),
        eq(
          message.historyRevision,
          sql`(select history_revision from chat where id = ${message.chatId})`,
        ),
        approvalInputAvailable(id),
      ),
    )
    .orderBy(asc(message.createdAt), asc(sql`${message}.rowid`))
    .all();
}

export function recordRunInputDeliveryFailure(
  runId: string,
  messageId: string,
  reason: string,
  ctx: ProjectContext,
): void {
  diagnostic(
    runRow(runId, ctx),
    "agent_run.input_delivery_failed",
    `Run 输入 ${messageId} 投递失败：${reason}`,
    "warn",
  );
}

export function abortAgentRun(id: string, ctx: ProjectContext, reply?: string): AgentRun {
  return settleAgentRun(id, { status: "aborted", stopReason: "aborted", reply }, ctx);
}

export function completeAgentRun(
  id: string,
  body: string,
  stopReason: string,
  ctx: ProjectContext,
): AgentRun {
  if (stopReason !== "stop") throw new AgentRunError("conflict", "Run 未返回有效的正常回复");
  // 回复流文本是唯一正文来源；runner 文本只在回复流为空时兜底，由 settleAgentRun 统一清洗。
  const reply = readRunReplyText(id) ?? body;
  return settleAgentRun(id, { status: "completed", stopReason, reply }, ctx);
}

export function settleAgentRun(
  id: string,
  outcome:
    | { status: "completed"; stopReason: "stop"; reply: string }
    | {
        status: "failed";
        errorCode: string;
        errorMessage: string;
        stopReason?: string;
        reply?: string;
      }
    | { status: "aborted"; reply?: string; stopReason?: "aborted" }
    | { status: "interrupted"; errorCode: string; errorMessage: string; reply?: string },
  ctx: ProjectContext,
): AgentRun {
  const settled = sqlite
    .transaction(() => {
      const row = runRow(id, ctx);
      if (
        row.status !== "running" &&
        !(
          row.status === "queued" &&
          (outcome.status === "aborted" || outcome.status === "interrupted")
        )
      )
        throw new AgentRunError("conflict", `Run 不能从 ${row.status} 变为 ${outcome.status}`);
      const { reply, status, ...data } = outcome;
      const body = readRunReplyText(id) ?? reply?.trim();
      if (status === "completed" && (outcome.stopReason !== "stop" || !body))
        throw new AgentRunError("conflict", "Run 未返回有效的正常回复");
      const assistantDmWork = row.originRunId !== null || isAssistantWorkingDm(row);
      let assistantMessageId = row.assistantMessageId ?? undefined;
      if (row.status === "running" && body && !assistantMessageId && !assistantDmWork) {
        const instance = db
          .select()
          .from(agentInstance)
          .where(
            and(
              eq(agentInstance.id, row.instanceId),
              eq(agentInstance.chatId, row.chatId),
              eq(agentInstance.projectId, row.projectId),
            ),
          )
          .get();
        if (!instance) throw new AgentRunError("not_found", "Instance 不存在");
        // 回复由 run 自己的 instance 分身发出；带上 run 身份，让发送资格判定与宿主执行同一套。
        const message = sendMessage(
          row.chatId,
          {
            senderKind: "agent",
            senderId: instance.agentProfileId,
            body,
          },
          {
            ...ctx,
            agent: {
              agentProfileId: instance.agentProfileId,
              instanceId: row.instanceId,
              runId: id,
            },
          },
        );
        assistantMessageId = message.id;
        if (status !== "completed") markChannelReplyIncomplete(message.id);
      }
      if (status === "completed") {
        cancelInvalidTaskStartInputs(id);
        cancelInvalidAutomationInputs(id);
        cancelInvalidAssistantInputs(id);
        const uncertain = db
          .select()
          .from(agentRunInput)
          .where(
            and(
              eq(agentRunInput.runId, id),
              eq(agentRunInput.disposition, "pending"),
              sql`${agentRunInput.admittedAt} is not null`,
            ),
          )
          .all();
        if (uncertain.length)
          diagnostic(
            row,
            "agent_run.task_delivery_unconfirmed",
            `${uncertain.length} 条 Task 输入已尝试发送但未收到 ACK，保留原 run 且不重投`,
            "warn",
          );
      }
      const settled = transitionAgentRun(id, status, { ...data, assistantMessageId }, ctx, body);
      if (status === "aborted") stopApprovalCardsForRun(id);
      // 正常结束时仍未投递的输入交给下一轮（A01）。先落终态再交接：交接要找「同 instance
      // 的活跃 run」，自己刚变成 completed 才算离开活跃集合，否则会把输入改挂回自己。
      if (status === "completed" || (row.side === AGENT_SIDE.chat && row.status === "running")) {
        carryPendingInputsToNextRound(row, ctx.requestId, status !== "completed");
      }
      return settled;
    })
    .immediate();
  if (outcome.status === "failed" && outcome.errorCode === "context_overflow") {
    const at = settled.settledAt ? new Date(settled.settledAt).getTime() : Date.now();
    const resetSessionId = resetSessionAfterContextOverflow({
      instanceId: settled.instanceId,
      side: settled.side,
      chatId: settled.chatId,
      projectId: settled.projectId,
      sessionId: settled.sessionId,
      now: at,
    });
    if (resetSessionId) {
      diagnostic(
        runRow(id, ctx),
        "agent_run.context_overflow_session_reset",
        `上下文超过模型上限，已开启新 session ${resetSessionId}`,
        "warn",
        new Date(at),
      );
    }
  }
  // carry 与终态属于同一个事务；只有最外层才确认提交，嵌套时留给外层调用方。
  if (!sqlite.inTransaction) clearRunActivity(id);
  return settled;
}

/** 只供受管宿主调用。actor 与 project 归属从 chat 推导；执行身份另取 run 自己的记录。 */
export function queuedRunWork(): {
  run: typeof agentRun.$inferSelect;
  profile: typeof agentProfile.$inferSelect;
  ownerId: string;
  agentProfileId: string;
}[] {
  return db
    .select({
      run: agentRun,
      profile: agentProfile,
      ownerId: chat.createdBy,
      agentProfileId: agentInstance.agentProfileId,
    })
    .from(agentRun)
    .innerJoin(chat, and(eq(chat.id, agentRun.chatId), eq(chat.projectId, agentRun.projectId)))
    .innerJoin(
      agentInstance,
      and(eq(agentInstance.id, agentRun.instanceId), eq(agentInstance.chatId, chat.id)),
    )
    .innerJoin(agentProfile, eq(agentProfile.id, agentInstance.agentProfileId))
    .where(
      and(
        eq(agentRun.status, "queued"),
        eq(agentRun.historyRevision, chat.historyRevision),
        sql`not exists (
      select 1 from agent_run as running where running.instance_id = ${agentRun.instanceId}
      and running.side = ${agentRun.side} and running.status = 'running'
    )`,
      ),
    )
    .orderBy(asc(agentRun.queuedAt), asc(sql`${agentRun}.rowid`))
    .all()
    .filter(({ run }: { run: typeof agentRun.$inferSelect }) => crewResourcesReady(run.id));
}

export function firstPendingRunInput(id: string, ctx: ProjectContext) {
  const row = runRow(id, ctx);
  cancelInvalidTaskStartInputs(id);
  cancelInvalidAutomationInputs(id);
  cancelInvalidAssistantInputs(id);
  return db
    .select({ input: agentRunInput, message })
    .from(agentRunInput)
    .innerJoin(
      message,
      and(
        eq(message.id, agentRunInput.messageId),
        or(eq(message.chatId, row.chatId), eq(message.delegationPromptForChatId, row.chatId)),
      ),
    )
    .where(
      and(
        eq(agentRunInput.runId, id),
        eq(agentRunInput.disposition, "pending"),
        isNull(agentRunInput.admittedAt),
        eq(
          message.historyRevision,
          sql`(select history_revision from chat where id = ${message.chatId})`,
        ),
        approvalInputAvailable(id),
      ),
    )
    .orderBy(asc(message.createdAt), asc(sql`${message}.rowid`))
    .get();
}

export function previousSessionFile(runId: string, ctx: ProjectContext): string | undefined {
  const current = runRow(runId, ctx);
  return db
    .select({ snapshot: agentRun.configSnapshot })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.instanceId, current.instanceId),
        eq(agentRun.chatId, current.chatId),
        eq(agentRun.projectId, current.projectId),
        eq(agentRun.side, current.side),
        eq(agentRun.sessionId, current.sessionId),
        sql`coalesce(
          json_extract(${agentRun.configSnapshot}, '$.side'),
          case when json_extract(${agentRun.configSnapshot}, '$.purpose') = 'assistant'
            then ${AGENT_SIDE.chat} else ${AGENT_SIDE.working} end
        ) = ${current.side}`,
        isNotNull(agentRun.configSnapshot),
      ),
    )
    .orderBy(sql`${agentRun}.rowid desc`)
    .get()?.snapshot?.sessionFile;
}

/** 在 runtime 的恢复事务里执行，诊断失败必须回滚恢复。 */
function queuedAssistantInput(row: typeof agentRun.$inferSelect): boolean {
  if (row.status !== "queued") return false;
  return Boolean(
    db
      .select({ id: message.id })
      .from(agentRunInput)
      .innerJoin(message, eq(message.id, agentRunInput.messageId))
      .where(and(eq(agentRunInput.runId, row.id), eq(message.senderKind, "assistant_work_input")))
      .get(),
  );
}

export function recoverAgentRuns(): void {
  sqlite
    .transaction(() => {
      const rows = db
        .select()
        .from(agentRun)
        .where(inArray(agentRun.status, ["queued", "running"]))
        .all();
      for (const row of rows) {
        if (queuedAssistantInput(row)) continue;
        if (isAssistantWorkingDm(row) || row.side === AGENT_SIDE.chat) {
          const current = db
            .select({ ownerId: chat.createdBy })
            .from(chat)
            .where(eq(chat.id, row.chatId))
            .get();
          if (current) {
            settleAgentRun(
              row.id,
              {
                status: "interrupted",
                errorCode: "host_interrupted",
                errorMessage: "宿主上次未正常关闭",
              },
              {
                userId: current.ownerId,
                requestId: row.requestId,
              },
            );
            continue;
          }
        }
        const admitted = db
          .select()
          .from(agentRunInput)
          .where(and(eq(agentRunInput.runId, row.id), sql`${agentRunInput.admittedAt} IS NOT NULL`))
          .get();
        if (row.status === "queued" && !row.startedAt && !admitted && hasCrewResourceGate(row.id))
          continue;
        db.update(agentRun)
          .set({
            status: "interrupted",
            settledAt: new Date(),
            errorCode: "host_interrupted",
            errorMessage: "宿主上次未正常关闭",
          })
          .where(eq(agentRun.id, row.id))
          .run();
        freezeCrewResources({ runId: row.id }, "run_interrupted");
        diagnostic(row, "agent_run.interrupted", "恢复上次未正常关闭的 Agent run", "warn");
        publishProjectChange(row.projectId, row.chatId);
      }
    })
    .immediate();
}

export function interruptActiveAgentRuns(replyOf?: (runId: string) => string | undefined): void {
  const interrupted = sqlite
    .transaction(() => {
      const ids: string[] = [];
      for (const { row, ownerId } of db
        .select({ row: agentRun, ownerId: chat.createdBy })
        .from(agentRun)
        .innerJoin(chat, and(eq(chat.id, agentRun.chatId), eq(chat.projectId, agentRun.projectId)))
        .where(inArray(agentRun.status, ["queued", "running"]))
        .all()) {
        if (queuedAssistantInput(row)) continue;
        const ctx = { userId: ownerId, requestId: row.requestId };
        settleAgentRun(
          row.id,
          {
            status: "interrupted",
            errorCode: "host_stopping",
            errorMessage: "宿主正在关闭",
            reply: row.status === "running" ? replyOf?.(row.id) : undefined,
          },
          ctx,
        );
        ids.push(row.id);
      }
      return ids;
    })
    .immediate();
  for (const id of interrupted) clearRunActivity(id);
}
