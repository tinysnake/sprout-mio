import { relayAssistantWork } from "./assistant-dispatch";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  APPROVAL_CARD_LIMITS,
  approvalAwaitInputSchema,
  approvalAwaitResponseSchema,
  approvalCancelInputSchema,
  approvalCancelResponseSchema,
  approvalCardDetailInputSchema,
  approvalCardDetailSchema,
  approvalCardViewSchema,
  approvalCreateInputSchema,
  approvalCreateResponseSchema,
  approvalDashboardInputSchema,
  approvalDashboardSchema,
  approvalEditActionInputSchema,
  approvalGetInputSchema,
  approvalGetResponseSchema,
  approvalHistoryInputSchema,
  approvalHumanCancelInputSchema,
  approvalHistorySchema,
  approvalMarkReadInputSchema,
  approvalSourceWindowInputSchema,
  approvalStartEditInputSchema,
  approvalSubmitInputSchema,
  approvalCapsuleSchema,
  validateApprovalAnswers,
  type ApprovalAnswerItem,
  type ApprovalBlockingOutcome,
  type ApprovalCardDetail,
  type ApprovalCardView,
  type ApprovalCapsule,
  type ApprovalDashboard,
  type ApprovalEditSessionView,
  type ApprovalHistory,
  type ApprovalKind,
  type ApprovalStatus,
} from "../contracts/approval-card";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { currentHistoryRevision } from "./chat-history";
import {
  agentProfile,
  agentRun,
  agentRunInput,
  approvalAnswerRevision,
  approvalCard,
  approvalDelivery,
  approvalEditSession,
  approvalReadMarker,
  chat,
  chatEffectiveMember,
  crewControl,
  message,
  project,
  projectMember,
  systemCollabEvent,
} from "../db/schema";
import { readRunScope, type ProjectContext } from "./access";
import { appendApprovalRunInput } from "./agent-run";
import { publishProjectChange } from "./change-feed";
import { signalSchedulerChange } from "./scheduler-signal";
import { retryDelay } from "./retry";
import { readChat } from "./thread";

function publishApprovalChange(projectId: string, chatId?: string): void {
  publishProjectChange(projectId, chatId);
  signalSchedulerChange();
}

export class ApprovalError extends Error {
  constructor(
    readonly code: "not_found" | "forbidden" | "conflict" | "validation_failed",
    message: string,
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

const ARCHIVE_MS = APPROVAL_CARD_LIMITS.archiveDelayMs;
const EDIT_MS = APPROVAL_CARD_LIMITS.editSessionMs;
const CLAIM_MS = APPROVAL_CARD_LIMITS.waitClaimMs;

type CardRow = typeof approvalCard.$inferSelect;
type DeliveryRow = typeof approvalDelivery.$inferSelect;

function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

function iso(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

function plainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function kindLabel(kind: ApprovalKind): string {
  return kind === "blocking" ? "阻塞审批" : kind === "answer_needed" ? "待答复" : "只读报告";
}

function cardRow(cardId: string): CardRow | undefined {
  return db.select().from(approvalCard).where(eq(approvalCard.id, cardId)).get();
}

function formatAnswersBody(
  card: CardRow,
  revision: number,
  answers: readonly ApprovalAnswerItem[],
): string {
  const lines = [`【审批条目答复】${card.title}（第 ${revision} 版）`];
  const byId = new Map(answers.map((item) => [item.questionId, item.value]));
  for (const question of card.questions) {
    const value = byId.get(question.id);
    const questionText = plainText(question.html).slice(0, 160) || question.id;
    let rendered: string;
    if (Array.isArray(value)) {
      rendered =
        value.length > 0
          ? value
              .map((entry) => {
                const option = question.options?.find((opt) => opt.id === entry);
                return option?.label ?? entry;
              })
              .join("、")
          : "（未选择）";
    } else if (typeof value === "string") {
      const option = question.options?.find((opt) => opt.id === value);
      rendered = option?.label ?? (value.trim() || "（空）");
    } else {
      rendered = "（未填写）";
    }
    lines.push(`${question.id} · ${questionText}: ${rendered}`);
  }
  // 单条 Chat 消息保持可读，完整答案始终保存在 AnswerRevision。
  const body = lines.join("\n");
  if (body.length <= 8000) return body;
  return `${body.slice(0, 7950)}\n…（完整答案见条目）`;
}

function insertMessageTx(
  chatId: string,
  senderKind: "human" | "agent",
  senderId: string,
  body: string,
  now: Date,
): string {
  const id = newId(ID_PREFIXES.message);
  db.insert(message)
    .values({
      id,
      chatId,
      historyRevision: currentHistoryRevision(chatId),
      senderKind,
      senderId,
      body: body.trim().slice(0, 8000) || "（空消息）",
      createdAt: now,
    })
    .run();
  db.update(chat).set({ updatedAt: now }).where(eq(chat.id, chatId)).run();
  return id;
}

function requireProjectOwner(projectId: string, ctx: ProjectContext): string {
  if (ctx.agent) throw new ApprovalError("forbidden", "审批条目只能由项目创建者处理");
  const row = db
    .select({ createdBy: project.createdBy })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (!row) throw new ApprovalError("not_found", "Project 不存在");
  if (row.createdBy !== ctx.userId)
    throw new ApprovalError("forbidden", "审批条目只能由项目创建者处理");
  return row.createdBy;
}

export function isApprovalCardCurrent(card: CardRow): boolean {
  const row = db
    .select({ anchorRevision: message.historyRevision, chatRevision: chat.historyRevision })
    .from(message)
    .innerJoin(chat, eq(chat.id, message.chatId))
    .where(and(eq(message.id, card.anchorMessageId), eq(chat.id, card.chatId)))
    .get();
  return !!row && row.anchorRevision === row.chatRevision;
}

function requireCardForHuman(
  cardId: string,
  ctx: ProjectContext,
): { card: CardRow; ownerId: string } {
  if (ctx.agent) throw new ApprovalError("forbidden", "审批条目只能由项目创建者处理");
  const card = cardRow(cardId);
  if (!card || !isApprovalCardCurrent(card)) throw new ApprovalError("not_found", "审批条目不存在");
  const ownerId = requireProjectOwner(card.projectId, ctx);
  return { card, ownerId };
}

type AgentActor = {
  runId: string;
  profileId: string;
  instanceId: string;
  chatId: string;
  projectId: string;
};

function requireAgentRun(projectId: string, ctx: ProjectContext): AgentActor {
  if (!ctx.agent) throw new ApprovalError("forbidden", "需要工作 Agent 身份");
  const scope = readRunScope(ctx.agent.runId);
  if (
    !scope ||
    !scope.active ||
    scope.projectId !== projectId ||
    scope.instanceId !== ctx.agent.instanceId ||
    scope.agentProfileId !== ctx.agent.agentProfileId
  )
    throw new ApprovalError("forbidden", "Agent run 不在当前 Project 的活跃状态");
  const current = db.select().from(chat).where(eq(chat.id, scope.chatId)).get();
  if (!current || current.projectId !== projectId)
    throw new ApprovalError("not_found", "来源 Chat 不存在");
  if (current.kind === "delegation")
    throw new ApprovalError("forbidden", "委派子对话不能创建或处理审批条目");
  if (current.archivedAt) throw new ApprovalError("forbidden", "来源 Chat 已归档");
  const member = db
    .select({ memberId: chatEffectiveMember.memberId })
    .from(chatEffectiveMember)
    .where(
      and(
        eq(chatEffectiveMember.chatId, current.id),
        eq(chatEffectiveMember.projectId, projectId),
        eq(chatEffectiveMember.memberKind, "agent"),
        eq(chatEffectiveMember.memberId, scope.agentProfileId),
      ),
    )
    .get();
  if (!member) throw new ApprovalError("forbidden", "Agent 已不在来源 Chat 中");
  return {
    runId: scope.active ? ctx.agent.runId : ctx.agent.runId,
    profileId: scope.agentProfileId,
    instanceId: scope.instanceId,
    chatId: scope.chatId,
    projectId,
  };
}

function requireAgentCard(
  projectId: string,
  cardId: string,
  ctx: ProjectContext,
): { card: CardRow; agent: AgentActor } {
  const agent = requireAgentRun(projectId, ctx);
  const card = cardRow(cardId);
  if (
    !card ||
    card.projectId !== projectId ||
    card.chatId !== agent.chatId ||
    card.authorProfileId !== agent.profileId ||
    card.authorInstanceId !== agent.instanceId
  )
    throw new ApprovalError("not_found", "审批条目不存在或不属于当前 Agent");
  return { card, agent };
}

function latestSession(cardId: string) {
  return db
    .select()
    .from(approvalEditSession)
    .where(and(eq(approvalEditSession.cardId, cardId), eq(approvalEditSession.state, "active")))
    .get();
}

function toSessionView(row: typeof approvalEditSession.$inferSelect): ApprovalEditSessionView {
  return {
    id: row.id,
    userId: row.userId,
    startedAt: row.startedAt.toISOString(),
    lastActivityAt: row.lastActivityAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    baseRevision: row.baseRevision,
  };
}

function toCardView(card: CardRow, ownerId: string): ApprovalCardView {
  const read = db
    .select({ cardId: approvalReadMarker.cardId })
    .from(approvalReadMarker)
    .where(and(eq(approvalReadMarker.cardId, card.id), eq(approvalReadMarker.userId, ownerId)))
    .get();
  const profile = db
    .select({ name: agentProfile.name })
    .from(agentProfile)
    .where(eq(agentProfile.id, card.authorProfileId))
    .get();
  const latest =
    card.latestAnswerRevision > 0
      ? db
          .select()
          .from(approvalAnswerRevision)
          .where(
            and(
              eq(approvalAnswerRevision.cardId, card.id),
              eq(approvalAnswerRevision.revision, card.latestAnswerRevision),
            ),
          )
          .get()
      : undefined;
  const session = latestSession(card.id);
  return approvalCardViewSchema.parse({
    id: card.id,
    projectId: card.projectId,
    chatId: card.chatId,
    systemEventId: card.systemEventId ?? null,
    anchorMessageId: card.anchorMessageId,
    kind: card.kind,
    status: card.status,
    resolution: card.resolution ?? null,
    title: card.title,
    description: card.description,
    questions: card.questions,
    timeoutMessage: card.timeoutMessage ?? null,
    deadlineAt: iso(card.deadlineAt),
    author: {
      profileId: card.authorProfileId,
      profileName: profile?.name ?? "Agent",
      instanceId: card.authorInstanceId,
      runId: card.authorRunId,
    },
    createdAt: card.createdAt.toISOString(),
    updatedAt: card.updatedAt.toISOString(),
    resolvedAt: iso(card.resolvedAt),
    archiveAt: iso(card.archiveAt),
    archivedAt: iso(card.archivedAt),
    stateRevision: card.stateRevision,
    latestAnswerRevision: card.latestAnswerRevision,
    latestAnswers: latest ? latest.answers : null,
    read: Boolean(read),
    hiddenFromDashboard: card.hiddenFromDashboard,
    canceledAt: iso(card.canceledAt),
    canceledByKind: card.canceledByKind ?? null,
    canceledById: card.canceledById ?? null,
    cancelReason: card.cancelReason ?? null,
    interruptedReason: card.interruptedReason ?? null,
    interruptedByMessageId: card.interruptedByMessageId ?? null,
    editSession: session ? toSessionView(session) : null,
  });
}

function buildCardDetail(card: CardRow, ownerId: string): ApprovalCardDetail {
  const view = toCardView(card, ownerId);
  const revisionRows: Array<typeof approvalAnswerRevision.$inferSelect> = db
    .select()
    .from(approvalAnswerRevision)
    .where(eq(approvalAnswerRevision.cardId, card.id))
    .orderBy(asc(approvalAnswerRevision.revision))
    .all();
  const revisions = revisionRows.map((row) => ({
    id: row.id,
    revision: row.revision,
    answers: row.answers,
    submittedBy: row.submittedBy,
    submittedAt: row.submittedAt.toISOString(),
    messageId: row.messageId ?? null,
    editSessionId: row.editSessionId ?? null,
  }));
  return approvalCardDetailSchema.parse({ ...view, revisions });
}

function insertBlockingDeliveryTx(card: CardRow, now: Date, reserveWait: boolean): void {
  db.insert(approvalDelivery)
    .values({
      id: newId(ID_PREFIXES.approvalDelivery),
      projectId: card.projectId,
      cardId: card.id,
      kind: "blocking_outcome",
      dedupeKey: `blocking:${card.id}`,
      revision: 0,
      targetProfileId: card.authorProfileId,
      targetInstanceId: card.authorInstanceId,
      targetChatId: card.chatId,
      messageId: null,
      outcome: null,
      state: reserveWait ? "claimed" : "pending",
      claimRunId: reserveWait ? card.authorRunId : null,
      claimExpiresAt: reserveWait ? addMs(now, CLAIM_MS) : null,
      fallbackWake: false,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function blockingOutcome(
  resolution: "answered" | "canceled" | "timed_out" | "interrupted",
  status: ApprovalStatus,
  fields: {
    answerRevision?: number;
    answers?: ApprovalAnswerItem[] | null;
    timeoutMessage?: string | null;
    cancelReason?: string | null;
    interruptedReason?: string | null;
    resolvedAt: Date;
  },
): ApprovalBlockingOutcome {
  return {
    resolution,
    status: status as ApprovalBlockingOutcome["status"],
    answerRevision: fields.answerRevision ?? 0,
    answers: fields.answers ?? null,
    timeoutMessage: fields.timeoutMessage ?? null,
    cancelReason: fields.cancelReason ?? null,
    interruptedReason: fields.interruptedReason ?? null,
    resolvedAt: fields.resolvedAt.toISOString(),
    deliveredVia: null,
    deduplicated: false,
  };
}

function outcomeFromStored(value: unknown): ApprovalBlockingOutcome | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ApprovalBlockingOutcome>;
  if (
    typeof candidate.resolution !== "string" ||
    typeof candidate.status !== "string" ||
    typeof candidate.resolvedAt !== "string"
  )
    return null;
  return candidate as ApprovalBlockingOutcome;
}

export function createApprovalCard(
  projectId: string,
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
  reserveWait = false,
): ReturnType<typeof approvalCreateResponseSchema.parse> {
  const parsed = approvalCreateInputSchema.parse(input);
  if (parsed.deadlineAt && Date.parse(parsed.deadlineAt) <= now.getTime())
    throw new ApprovalError("validation_failed", "截止时间必须晚于当前时间");
  const agent = requireAgentRun(projectId, ctx);
  if (parsed.systemEventId) {
    const event = db
      .select()
      .from(systemCollabEvent)
      .where(
        and(
          eq(systemCollabEvent.id, parsed.systemEventId),
          eq(systemCollabEvent.projectId, projectId),
        ),
      )
      .get();
    if (!event) throw new ApprovalError("not_found", "系统事件不存在");
    if (event.collabChatId !== agent.chatId)
      throw new ApprovalError("validation_failed", "审批条目必须位于对应系统事件协作");
  }
  const questions = parsed.kind === "report" ? [] : (parsed.questions ?? []);
  const deadlineAt = parsed.deadlineAt ? new Date(parsed.deadlineAt) : null;
  const status: ApprovalStatus =
    parsed.kind === "blocking" ? "waiting" : parsed.kind === "report" ? "unread" : "pending";
  const cardId = newId(ID_PREFIXES.approvalCard);
  let anchorMessageId = "";
  sqlite
    .transaction(() => {
      const body = `【审批条目·${kindLabel(parsed.kind)}】${parsed.title}${
        parsed.description ? `\n${parsed.description}` : ""
      }`;
      anchorMessageId = insertMessageTx(agent.chatId, "agent", agent.profileId, body, now);
      db.insert(approvalCard)
        .values({
          id: cardId,
          projectId,
          chatId: agent.chatId,
          systemEventId: parsed.systemEventId ?? null,
          anchorMessageId,
          authorProfileId: agent.profileId,
          authorInstanceId: agent.instanceId,
          authorRunId: agent.runId,
          kind: parsed.kind,
          status,
          resolution: null,
          title: parsed.title,
          description: parsed.description ?? "",
          questions,
          timeoutMessage: parsed.timeoutMessage ?? null,
          deadlineAt,
          latestAnswerRevision: 0,
          stateRevision: 1,
          archiveAt: null,
          archivedAt: null,
          resolvedAt: null,
          canceledAt: null,
          canceledByKind: null,
          canceledById: null,
          cancelReason: null,
          interruptedReason: null,
          interruptedByMessageId: null,
          hiddenFromDashboard: false,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (parsed.kind === "blocking") {
        insertBlockingDeliveryTx(cardRow(cardId)!, now, reserveWait);
        const run = db.select().from(agentRun).where(eq(agentRun.id, agent.runId)).get();
        if (run) relayAssistantWork(run, `${parsed.title}\n${parsed.description ?? ""}`, now, true);
      }
    })
    .immediate();
  publishApprovalChange(projectId, agent.chatId);
  return approvalCreateResponseSchema.parse({
    projectId,
    cardId,
    chatId: agent.chatId,
    anchorMessageId,
    kind: parsed.kind,
    status,
    deadlineAt: iso(deadlineAt),
    createdAt: now.toISOString(),
  });
}

export function getApprovalCardForAgent(
  projectId: string,
  input: unknown,
  ctx: ProjectContext,
): ReturnType<typeof approvalGetResponseSchema.parse> {
  const parsed = approvalGetInputSchema.parse({ ...(input as object), projectId });
  const { card } = requireAgentCard(parsed.projectId, parsed.cardId, ctx);
  const owner = requireProjectOwnerRow(card.projectId);
  return approvalGetResponseSchema.parse({
    projectId: parsed.projectId,
    cardId: card.id,
    view: buildCardDetail(card, owner),
  });
}

function requireProjectOwnerRow(projectId: string): string {
  const row = db
    .select({ createdBy: project.createdBy })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (!row) throw new ApprovalError("not_found", "Project 不存在");
  return row.createdBy;
}

export function cancelApprovalCardByAgent(
  projectId: string,
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ReturnType<typeof approvalCancelResponseSchema.parse> {
  const parsed = approvalCancelInputSchema.parse({ ...(input as object), projectId });
  const { card } = requireAgentCard(parsed.projectId, parsed.cardId, ctx);
  const owner = requireProjectOwnerRow(card.projectId);
  const reason = parsed.reason ?? "Agent 已取消";
  let changed = false;
  sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      if (current.canceledAt) return;
      changed = true;
      const session = latestSession(current.id);
      if (session) {
        db.update(approvalEditSession)
          .set({ state: "ended", endedAt: now, endReason: "canceled" })
          .where(eq(approvalEditSession.id, session.id))
          .run();
      }
      const read = db
        .select({ cardId: approvalReadMarker.cardId })
        .from(approvalReadMarker)
        .where(and(eq(approvalReadMarker.cardId, current.id), eq(approvalReadMarker.userId, owner)))
        .get();
      const wasUnread = !read;
      if (current.status === "archived") {
        db.update(approvalCard)
          .set({
            canceledAt: current.canceledAt ?? now,
            canceledByKind: "agent",
            canceledById: ctx.agent!.agentProfileId,
            cancelReason: reason,
            stateRevision: current.stateRevision + 1,
            updatedAt: now,
          })
          .where(eq(approvalCard.id, current.id))
          .run();
        return;
      }
      const hidden = wasUnread || current.hiddenFromDashboard;
      const nextStatus: ApprovalStatus = "canceled";
      const resolvedAt = now;
      const archiveAt = addMs(now, ARCHIVE_MS);
      const updated = db
        .update(approvalCard)
        .set({
          status: nextStatus,
          resolution: "canceled",
          resolvedAt,
          archiveAt,
          canceledAt: now,
          canceledByKind: "agent",
          canceledById: ctx.agent!.agentProfileId,
          cancelReason: reason,
          hiddenFromDashboard: hidden,
          stateRevision: current.stateRevision + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(approvalCard.id, current.id),
            eq(approvalCard.stateRevision, current.stateRevision),
          ),
        )
        .returning()
        .get();
      if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
      if (current.kind === "blocking" && current.status === "waiting") {
        const delivery = db
          .select()
          .from(approvalDelivery)
          .where(
            and(
              eq(approvalDelivery.cardId, current.id),
              eq(approvalDelivery.kind, "blocking_outcome"),
            ),
          )
          .get();
        if (delivery) {
          db.update(approvalDelivery)
            .set({
              outcome: blockingOutcome("canceled", "canceled", {
                cancelReason: reason,
                resolvedAt: now,
              }),
              revision: 0,
              messageId: null,
              fallbackWake: false,
              state: delivery.state === "claimed" ? "claimed" : "pending",
              nextAttemptAt: null,
              updatedAt: now,
            })
            .where(eq(approvalDelivery.id, delivery.id))
            .run();
        }
      }
    })
    .immediate();
  if (changed) publishApprovalChange(card.projectId, card.chatId);
  const latest = cardRow(card.id)!;
  return approvalCancelResponseSchema.parse({
    projectId: latest.projectId,
    cardId: latest.id,
    status: latest.status,
    canceledAt: iso(latest.canceledAt),
    hiddenFromDashboard: latest.hiddenFromDashboard,
  });
}

function outcomeFromCard(card: CardRow, now: Date): ApprovalBlockingOutcome {
  if (card.status === "answered") {
    const latest =
      card.latestAnswerRevision > 0
        ? db
            .select()
            .from(approvalAnswerRevision)
            .where(
              and(
                eq(approvalAnswerRevision.cardId, card.id),
                eq(approvalAnswerRevision.revision, card.latestAnswerRevision),
              ),
            )
            .get()
        : undefined;
    return blockingOutcome("answered", "answered", {
      answerRevision: card.latestAnswerRevision,
      answers: latest?.answers ?? null,
      resolvedAt: card.resolvedAt ?? now,
    });
  }
  if (card.status === "timed_out")
    return blockingOutcome("timed_out", "timed_out", {
      timeoutMessage: card.timeoutMessage,
      resolvedAt: card.resolvedAt ?? now,
    });
  if (card.status === "interrupted")
    return blockingOutcome("interrupted", "interrupted", {
      interruptedReason: card.interruptedReason,
      resolvedAt: card.resolvedAt ?? now,
    });
  return blockingOutcome("canceled", card.status, {
    cancelReason: card.cancelReason,
    resolvedAt: card.resolvedAt ?? now,
  });
}

export async function awaitApprovalCard(
  projectId: string,
  input: unknown,
  ctx: ProjectContext,
  options: { signal?: AbortSignal; clock?: () => Date; elapsedClock?: () => number } = {},
): Promise<ReturnType<typeof approvalAwaitResponseSchema.parse>> {
  const parsed = approvalAwaitInputSchema.parse({ ...(input as object), projectId });
  const { agent } = requireAgentCard(parsed.projectId, parsed.cardId, ctx);
  const clock = options.clock ?? (() => new Date());
  const waitMs = Math.max(0, Math.min(parsed.waitMs ?? 20_000, 30_000));
  const elapsedClock = options.elapsedClock ?? Date.now;
  const startedAt = elapsedClock();
  let last: ReturnType<typeof approvalAwaitResponseSchema.parse> | null = null;
  let claimedByUs = false;
  for (;;) {
    const now = clock();
    const snapshot = sqlite
      .transaction(() => {
        const card = cardRow(parsed.cardId);
        if (!card) throw new ApprovalError("not_found", "审批条目不存在");
        const delivery = db
          .select()
          .from(approvalDelivery)
          .where(
            and(
              eq(approvalDelivery.cardId, card.id),
              eq(approvalDelivery.kind, "blocking_outcome"),
            ),
          )
          .get();
        if (!delivery) throw new ApprovalError("conflict", "阻塞条目缺少投递记录");
        const waitingOutcome = outcomeFromStored(delivery.outcome);
        if (card.status === "waiting" && !waitingOutcome) {
          if (
            delivery.state === "claimed" &&
            delivery.claimRunId !== agent.runId &&
            delivery.claimExpiresAt &&
            delivery.claimExpiresAt.getTime() > now.getTime()
          )
            return {
              response: approvalAwaitResponseSchema.parse({
                projectId: card.projectId,
                cardId: card.id,
                status: card.status,
                waiting: true,
                outcome: null,
              }),
              waiting: true,
              claimed: false,
            };
          db.update(approvalDelivery)
            .set({
              state: "claimed",
              claimRunId: agent.runId,
              claimExpiresAt: addMs(now, CLAIM_MS),
              attempts: delivery.attempts + 1,
              updatedAt: now,
            })
            .where(eq(approvalDelivery.id, delivery.id))
            .run();
          return {
            response: approvalAwaitResponseSchema.parse({
              projectId: card.projectId,
              cardId: card.id,
              status: card.status,
              waiting: true,
              outcome: null,
            }),
            waiting: true,
            claimed: true,
          };
        }
        const stored = waitingOutcome ?? outcomeFromCard(card, now);
        if (
          delivery.state === "claimed" &&
          delivery.claimRunId !== agent.runId &&
          delivery.claimExpiresAt &&
          delivery.claimExpiresAt.getTime() > now.getTime()
        )
          return {
            response: approvalAwaitResponseSchema.parse({
              projectId: card.projectId,
              cardId: card.id,
              status: card.status,
              waiting: true,
              outcome: null,
            }),
            waiting: true,
            claimed: false,
          };
        if (delivery.state === "delivered")
          return {
            response: approvalAwaitResponseSchema.parse({
              projectId: card.projectId,
              cardId: card.id,
              status: card.status,
              waiting: false,
              outcome: {
                ...stored,
                deliveredVia: delivery.deliveredVia ?? "tool_result",
                deduplicated: true,
              },
            }),
            waiting: false,
            claimed: false,
          };
        if (delivery.state === "bound")
          return {
            response: approvalAwaitResponseSchema.parse({
              projectId: card.projectId,
              cardId: card.id,
              status: card.status,
              waiting: false,
              outcome: {
                ...stored,
                deliveredVia: "chat_input",
                deduplicated: true,
              },
            }),
            waiting: false,
            claimed: false,
          };
        db.update(approvalDelivery)
          .set({
            state: "delivered",
            deliveredVia: "tool_result",
            deliveredAt: now,
            claimRunId: null,
            claimExpiresAt: null,
            attempts: delivery.attempts + 1,
            nextAttemptAt: null,
            updatedAt: now,
          })
          .where(eq(approvalDelivery.id, delivery.id))
          .run();
        return {
          response: approvalAwaitResponseSchema.parse({
            projectId: card.projectId,
            cardId: card.id,
            status: card.status,
            waiting: false,
            outcome: { ...stored, deliveredVia: "tool_result", deduplicated: false },
          }),
          waiting: false,
          claimed: false,
        };
      })
      .immediate();
    last = snapshot.response;
    claimedByUs = snapshot.claimed;
    if (!snapshot.waiting) return snapshot.response;
    if (options.signal?.aborted) break;
    const remainingMs = waitMs - (elapsedClock() - startedAt);
    if (remainingMs <= 0) break;
    await delay(Math.min(100, remainingMs));
    if (options.signal?.aborted) break;
  }
  if (options.signal?.aborted && claimedByUs) {
    const now = clock();
    sqlite
      .transaction(() => {
        const delivery = db
          .select()
          .from(approvalDelivery)
          .where(
            and(
              eq(approvalDelivery.cardId, parsed.cardId),
              eq(approvalDelivery.kind, "blocking_outcome"),
              eq(approvalDelivery.state, "claimed"),
              eq(approvalDelivery.claimRunId, agent.runId),
              isNull(approvalDelivery.outcome),
            ),
          )
          .get();
        if (delivery) {
          db.update(approvalDelivery)
            .set({
              state: "pending",
              claimRunId: null,
              claimExpiresAt: null,
              updatedAt: now,
            })
            .where(eq(approvalDelivery.id, delivery.id))
            .run();
        }
      })
      .immediate();
  }
  if (!last) throw new ApprovalError("conflict", "审批条目等待未产生结果");
  return last;
}

function resolveTimeoutTx(card: CardRow, now: Date): void {
  const updated = db
    .update(approvalCard)
    .set({
      status: "timed_out",
      resolution: "timed_out",
      resolvedAt: now,
      archiveAt: addMs(now, ARCHIVE_MS),
      stateRevision: card.stateRevision + 1,
      updatedAt: now,
    })
    .where(and(eq(approvalCard.id, card.id), eq(approvalCard.stateRevision, card.stateRevision)))
    .returning()
    .get();
  if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
  const delivery = db
    .select()
    .from(approvalDelivery)
    .where(and(eq(approvalDelivery.cardId, card.id), eq(approvalDelivery.kind, "blocking_outcome")))
    .get();
  const outcome = blockingOutcome("timed_out", "timed_out", {
    timeoutMessage: card.timeoutMessage,
    resolvedAt: now,
  });
  if (delivery) {
    db.update(approvalDelivery)
      .set({
        outcome,
        revision: 0,
        messageId: null,
        fallbackWake: false,
        state: delivery.state === "claimed" ? "claimed" : "pending",
        nextAttemptAt: null,
        updatedAt: now,
      })
      .where(eq(approvalDelivery.id, delivery.id))
      .run();
  }
}

function archiveCardTx(card: CardRow, now: Date): void {
  const session = latestSession(card.id);
  if (session) {
    db.update(approvalEditSession)
      .set({ state: "ended", endedAt: now, endReason: "archived" })
      .where(eq(approvalEditSession.id, session.id))
      .run();
  }
  const updated = db
    .update(approvalCard)
    .set({
      status: "archived",
      archivedAt: now,
      archiveAt: null,
      stateRevision: card.stateRevision + 1,
      updatedAt: now,
    })
    .where(and(eq(approvalCard.id, card.id), eq(approvalCard.stateRevision, card.stateRevision)))
    .returning()
    .get();
  if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
}

export function submitApprovalAnswer(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCardDetail {
  const parsed = approvalSubmitInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  let timedOut = false;
  sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      if (current.projectId !== card.projectId)
        throw new ApprovalError("not_found", "审批条目不存在");
      if (
        current.kind === "blocking" &&
        current.status === "waiting" &&
        current.deadlineAt &&
        current.deadlineAt.getTime() <= now.getTime()
      ) {
        resolveTimeoutTx(current, now);
        timedOut = true;
        return;
      }
      if (current.kind === "report") throw new ApprovalError("conflict", "只读报告无需提交答案");
      if (parsed.expectedRevision !== current.latestAnswerRevision)
        throw new ApprovalError("conflict", "答案版本已变化，请刷新后重试");
      if (
        current.status === "archived" ||
        current.status === "canceled" ||
        current.status === "timed_out" ||
        current.status === "interrupted" ||
        current.status === "read"
      )
        throw new ApprovalError("conflict", "当前状态不可提交答案");
      let session: typeof approvalEditSession.$inferSelect | undefined;
      if (parsed.expectedRevision === 0) {
        if (current.status !== "waiting" && current.status !== "pending")
          throw new ApprovalError("conflict", "当前状态不可提交答案");
      } else {
        if (current.status !== "answered") throw new ApprovalError("conflict", "条目已不可修正");
        if (!parsed.editSessionId)
          throw new ApprovalError("validation_failed", "修正答案需要编辑会话");
        session = db
          .select()
          .from(approvalEditSession)
          .where(
            and(
              eq(approvalEditSession.id, parsed.editSessionId),
              eq(approvalEditSession.cardId, current.id),
              eq(approvalEditSession.state, "active"),
            ),
          )
          .get();
        if (!session) throw new ApprovalError("conflict", "编辑会话已结束");
        if (session.userId !== ctx.userId)
          throw new ApprovalError("forbidden", "不能使用他人的编辑会话");
        if (session.baseRevision !== parsed.expectedRevision)
          throw new ApprovalError("conflict", "编辑会话版本不匹配");
        if (session.expiresAt.getTime() <= now.getTime())
          throw new ApprovalError("conflict", "编辑会话已超时");
      }
      const validated = validateApprovalAnswers(current.questions, parsed.answers);
      if (!validated.ok) throw new ApprovalError("validation_failed", validated.message);
      const revision = current.latestAnswerRevision + 1;
      const messageId = insertMessageTx(
        current.chatId,
        "human",
        ctx.userId,
        formatAnswersBody(current, revision, validated.answers),
        now,
      );
      db.insert(approvalAnswerRevision)
        .values({
          id: newId(ID_PREFIXES.approvalAnswer),
          cardId: current.id,
          projectId: current.projectId,
          revision,
          answers: validated.answers,
          submittedBy: ctx.userId,
          submittedAt: now,
          messageId,
          editSessionId: session?.id ?? null,
        })
        .run();
      if (session) {
        db.update(approvalEditSession)
          .set({ state: "ended", endedAt: now, endReason: "submitted" })
          .where(eq(approvalEditSession.id, session.id))
          .run();
      }
      const updated = db
        .update(approvalCard)
        .set({
          status: "answered",
          resolution: "answered",
          resolvedAt: current.resolvedAt ?? now,
          archiveAt: addMs(now, ARCHIVE_MS),
          latestAnswerRevision: revision,
          stateRevision: current.stateRevision + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(approvalCard.id, current.id),
            eq(approvalCard.stateRevision, current.stateRevision),
            eq(approvalCard.latestAnswerRevision, current.latestAnswerRevision),
          ),
        )
        .returning()
        .get();
      if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
      if (current.kind === "blocking" && revision === 1) {
        const outcome = blockingOutcome("answered", "answered", {
          answerRevision: 1,
          answers: validated.answers,
          resolvedAt: now,
        });
        const delivery = db
          .select()
          .from(approvalDelivery)
          .where(
            and(
              eq(approvalDelivery.cardId, current.id),
              eq(approvalDelivery.kind, "blocking_outcome"),
            ),
          )
          .get();
        if (!delivery) throw new ApprovalError("conflict", "阻塞条目缺少投递记录");
        db.update(approvalDelivery)
          .set({
            outcome,
            revision: 1,
            messageId,
            fallbackWake: true,
            state: delivery.state === "claimed" ? "claimed" : "pending",
            nextAttemptAt: null,
            updatedAt: now,
          })
          .where(eq(approvalDelivery.id, delivery.id))
          .run();
      } else {
        db.insert(approvalDelivery)
          .values({
            id: newId(ID_PREFIXES.approvalDelivery),
            projectId: current.projectId,
            cardId: current.id,
            kind: "answer_result",
            dedupeKey: `answer:${current.id}:${revision}`,
            revision,
            targetProfileId: current.authorProfileId,
            targetInstanceId: current.authorInstanceId,
            targetChatId: current.chatId,
            messageId,
            outcome: null,
            state: "pending",
            fallbackWake: false,
            nextAttemptAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
    })
    .immediate();
  publishApprovalChange(card.projectId, card.chatId);
  if (timedOut) {
    processApprovalDeliveries(now);
    throw new ApprovalError("conflict", "审批条目已超时");
  }
  processApprovalDeliveries(now);
  return buildCardDetail(cardRow(card.id)!, ownerId);
}

export function startApprovalEdit(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCardDetail {
  const parsed = approvalStartEditInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  let archived = false;
  sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      if (
        current.status !== "answered" ||
        current.resolution !== "answered" ||
        current.canceledAt ||
        current.archivedAt
      )
        throw new ApprovalError("conflict", "当前状态不可修正");
      if (parsed.expectedRevision !== current.latestAnswerRevision)
        throw new ApprovalError("conflict", "答案版本已变化");
      if (current.archiveAt && current.archiveAt.getTime() <= now.getTime()) {
        archiveCardTx(current, now);
        archived = true;
        return;
      }
      const existing = latestSession(current.id);
      if (existing) {
        if (existing.expiresAt.getTime() > now.getTime())
          throw new ApprovalError("conflict", "已有进行中的编辑会话");
        db.update(approvalEditSession)
          .set({
            state: "ended",
            endedAt: existing.expiresAt,
            endReason: "idle",
          })
          .where(eq(approvalEditSession.id, existing.id))
          .run();
      }
      db.insert(approvalEditSession)
        .values({
          id: newId(ID_PREFIXES.approvalEditSession),
          cardId: current.id,
          projectId: current.projectId,
          userId: ctx.userId,
          state: "active",
          startedAt: now,
          lastActivityAt: now,
          expiresAt: addMs(now, EDIT_MS),
          baseRevision: current.latestAnswerRevision,
        })
        .run();
      db.update(approvalCard)
        .set({
          archiveAt: null,
          stateRevision: current.stateRevision + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(approvalCard.id, current.id),
            eq(approvalCard.stateRevision, current.stateRevision),
          ),
        )
        .run();
    })
    .immediate();
  publishApprovalChange(card.projectId, card.chatId);
  if (archived) throw new ApprovalError("conflict", "审批条目已归档");
  return buildCardDetail(cardRow(card.id)!, ownerId);
}

export function touchApprovalEdit(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCardDetail {
  const parsed = approvalEditActionInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  const session = sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      if (current.status !== "answered" || current.canceledAt || current.archivedAt)
        throw new ApprovalError("conflict", "当前状态不可编辑");
      const active = db
        .select()
        .from(approvalEditSession)
        .where(
          and(
            eq(approvalEditSession.id, parsed.editSessionId),
            eq(approvalEditSession.cardId, current.id),
            eq(approvalEditSession.state, "active"),
          ),
        )
        .get();
      if (!active) throw new ApprovalError("conflict", "编辑会话已结束");
      if (active.userId !== ctx.userId)
        throw new ApprovalError("forbidden", "不能操作他人的编辑会话");
      if (active.expiresAt.getTime() <= now.getTime())
        throw new ApprovalError("conflict", "编辑会话已超时");
      return db
        .update(approvalEditSession)
        .set({ lastActivityAt: now, expiresAt: addMs(now, EDIT_MS) })
        .where(eq(approvalEditSession.id, active.id))
        .returning()
        .get()!;
    })
    .immediate();
  void session;
  return buildCardDetail(cardRow(card.id)!, ownerId);
}

export function exitApprovalEdit(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCardDetail {
  const parsed = approvalEditActionInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      const active = db
        .select()
        .from(approvalEditSession)
        .where(
          and(
            eq(approvalEditSession.id, parsed.editSessionId),
            eq(approvalEditSession.cardId, current.id),
            eq(approvalEditSession.state, "active"),
          ),
        )
        .get();
      if (!active) throw new ApprovalError("conflict", "编辑会话已结束");
      if (active.userId !== ctx.userId)
        throw new ApprovalError("forbidden", "不能操作他人的编辑会话");
      if (current.status !== "answered" || current.canceledAt || current.archivedAt)
        throw new ApprovalError("conflict", "当前状态不可退出编辑");
      db.update(approvalEditSession)
        .set({ state: "ended", endedAt: now, endReason: "exited" })
        .where(eq(approvalEditSession.id, active.id))
        .run();
      const updated = db
        .update(approvalCard)
        .set({
          archiveAt: addMs(now, ARCHIVE_MS),
          stateRevision: current.stateRevision + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(approvalCard.id, current.id),
            eq(approvalCard.stateRevision, current.stateRevision),
          ),
        )
        .returning()
        .get();
      if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
    })
    .immediate();
  publishApprovalChange(card.projectId, card.chatId);
  return buildCardDetail(cardRow(card.id)!, ownerId);
}

export function cancelApprovalCardByHuman(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCardDetail {
  const parsed = approvalHumanCancelInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  let timedOut = false;
  const reason = parsed.reason ?? "Human 已取消";
  sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      if (current.kind !== "blocking" || current.status !== "waiting")
        throw new ApprovalError("conflict", "只有等待首答的阻塞条目可由 Human 取消");
      if (
        parsed.expectedStateRevision !== undefined &&
        parsed.expectedStateRevision !== current.stateRevision
      )
        throw new ApprovalError("conflict", "审批条目已被并发修改");
      if (current.deadlineAt && current.deadlineAt.getTime() <= now.getTime()) {
        resolveTimeoutTx(current, now);
        timedOut = true;
        return;
      }
      const marker = db
        .select({ cardId: approvalReadMarker.cardId })
        .from(approvalReadMarker)
        .where(
          and(eq(approvalReadMarker.cardId, current.id), eq(approvalReadMarker.userId, ownerId)),
        )
        .get();
      if (!marker) {
        db.insert(approvalReadMarker)
          .values({ cardId: current.id, userId: ownerId, readAt: now })
          .run();
      }
      const cancelMessageId = insertMessageTx(
        current.chatId,
        "human",
        ctx.userId,
        `【审批条目已取消】${current.title}\n原因：${reason}`,
        now,
      );
      const outcome = blockingOutcome("canceled", "canceled", {
        cancelReason: reason,
        resolvedAt: now,
      });
      const delivery = db
        .select()
        .from(approvalDelivery)
        .where(
          and(
            eq(approvalDelivery.cardId, current.id),
            eq(approvalDelivery.kind, "blocking_outcome"),
          ),
        )
        .get();
      if (!delivery) throw new ApprovalError("conflict", "阻塞条目缺少投递记录");
      db.update(approvalDelivery)
        .set({
          outcome,
          revision: 0,
          messageId: cancelMessageId,
          fallbackWake: true,
          state: delivery.state === "claimed" ? "claimed" : "pending",
          nextAttemptAt: null,
          updatedAt: now,
        })
        .where(eq(approvalDelivery.id, delivery.id))
        .run();
      const updated = db
        .update(approvalCard)
        .set({
          status: "canceled",
          resolution: "canceled",
          resolvedAt: now,
          archiveAt: addMs(now, ARCHIVE_MS),
          canceledAt: now,
          canceledByKind: "human",
          canceledById: ctx.userId,
          cancelReason: reason,
          stateRevision: current.stateRevision + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(approvalCard.id, current.id),
            eq(approvalCard.stateRevision, current.stateRevision),
          ),
        )
        .returning()
        .get();
      if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
    })
    .immediate();
  publishApprovalChange(card.projectId, card.chatId);
  if (timedOut) {
    processApprovalDeliveries(now);
    throw new ApprovalError("conflict", "审批条目已超时");
  }
  processApprovalDeliveries(now);
  return buildCardDetail(cardRow(card.id)!, ownerId);
}

export function markApprovalCardRead(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCardDetail {
  const parsed = approvalMarkReadInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  let changed = false;
  sqlite
    .transaction(() => {
      const current = cardRow(card.id)!;
      const marker = db
        .select({ cardId: approvalReadMarker.cardId })
        .from(approvalReadMarker)
        .where(
          and(eq(approvalReadMarker.cardId, current.id), eq(approvalReadMarker.userId, ownerId)),
        )
        .get();
      if (!marker) {
        db.insert(approvalReadMarker)
          .values({ cardId: current.id, userId: ownerId, readAt: now })
          .run();
        changed = true;
      }
      if (current.kind === "report" && current.status === "unread") {
        const updated = db
          .update(approvalCard)
          .set({
            status: "archived",
            resolution: "read",
            archivedAt: now,
            archiveAt: null,
            stateRevision: current.stateRevision + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(approvalCard.id, current.id),
              eq(approvalCard.stateRevision, current.stateRevision),
            ),
          )
          .returning()
          .get();
        if (!updated) throw new ApprovalError("conflict", "审批条目已被并发修改");
        changed = true;
      }
    })
    .immediate();
  if (changed) publishApprovalChange(card.projectId, card.chatId);
  return buildCardDetail(cardRow(card.id)!, ownerId);
}

export function getApprovalCardDetail(input: unknown, ctx: ProjectContext): ApprovalCardDetail {
  const parsed = approvalCardDetailInputSchema.parse(input);
  const { ownerId, card } = requireCardForHuman(parsed.cardId, ctx);
  return buildCardDetail(card, ownerId);
}

export function getApprovalDashboard(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalDashboard {
  const parsed = approvalDashboardInputSchema.parse(input);
  const ownerId = requireProjectOwner(parsed.projectId, ctx);
  const rows: CardRow[] = db
    .select()
    .from(approvalCard)
    .where(eq(approvalCard.projectId, parsed.projectId))
    .all();
  const views: ApprovalCardView[] = rows
    .filter((row) => isApprovalCardCurrent(row))
    .map((row) => toCardView(row, ownerId));
  const blocking = views
    .filter((view) => view.kind === "blocking" && view.status === "waiting")
    .sort((a, b) => {
      const ad = a.deadlineAt ? Date.parse(a.deadlineAt) : Number.POSITIVE_INFINITY;
      const bd = b.deadlineAt ? Date.parse(b.deadlineAt) : Number.POSITIVE_INFINITY;
      if (ad !== bd) return ad - bd;
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    });
  const nonBlocking = views
    .filter(
      (view) =>
        view.kind !== "blocking" &&
        (view.status === "pending" || view.status === "unread" || view.status === "answered"),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const recent = views
    .filter(
      (view) =>
        !view.hiddenFromDashboard &&
        (view.status === "canceled" ||
          view.status === "timed_out" ||
          view.status === "interrupted"),
    )
    .sort(
      (a, b) => Date.parse(b.resolvedAt ?? b.updatedAt) - Date.parse(a.resolvedAt ?? a.updatedAt),
    );
  const visibleUnread = views.filter(
    (view) =>
      !view.read &&
      !view.hiddenFromDashboard &&
      view.status !== "archived" &&
      view.status !== "read",
  );
  return approvalDashboardSchema.parse({
    projectId: parsed.projectId,
    generatedAt: now.toISOString(),
    blocking,
    nonBlocking,
    recent,
    counts: {
      unreadCards: visibleUnread.length,
      blockingPending: blocking.length,
      blockingUnread: blocking.filter((view) => !view.read).length,
      nonBlockingUnread: nonBlocking.filter((view) => !view.read).length,
    },
  });
}

export function getApprovalCapsule(
  input: unknown,
  ctx: ProjectContext,
  now: Date = new Date(),
): ApprovalCapsule {
  const parsed = approvalDashboardInputSchema.parse(input);
  const ownerId = requireProjectOwner(parsed.projectId, ctx);
  const rows: CardRow[] = db
    .select()
    .from(approvalCard)
    .where(
      and(
        eq(approvalCard.projectId, parsed.projectId),
        eq(approvalCard.kind, "blocking"),
        eq(approvalCard.status, "waiting"),
      ),
    )
    .orderBy(desc(approvalCard.createdAt))
    .all();
  const items: ApprovalCardView[] = rows
    .filter((row) => isApprovalCardCurrent(row))
    .map((row) => toCardView(row, ownerId));
  return approvalCapsuleSchema.parse({
    projectId: parsed.projectId,
    generatedAt: now.toISOString(),
    items,
    pendingCount: items.length,
    unreadCount: items.filter((item) => !item.read).length,
  });
}

function encodeHistoryCursor(card: { archivedAt: Date | null; id: string }): string | null {
  if (!card.archivedAt) return null;
  return `${card.archivedAt.getTime()}:${card.id}`;
}

function decodeHistoryCursor(cursor: string): { at: Date; id: string } {
  const separator = cursor.indexOf(":");
  const raw = separator === -1 ? "" : cursor.slice(0, separator);
  const id = separator === -1 ? "" : cursor.slice(separator + 1);
  const ms = Number(raw);
  if (!Number.isFinite(ms) || !id.startsWith("apc_"))
    throw new ApprovalError("validation_failed", "历史游标无效");
  return { at: new Date(ms), id };
}

export function listApprovalHistory(input: unknown, ctx: ProjectContext): ApprovalHistory {
  const parsed = approvalHistoryInputSchema.parse(input);
  const ownerId = requireProjectOwner(parsed.projectId, ctx);
  const limit = parsed.limit ?? APPROVAL_CARD_LIMITS.historyDefault;
  const cursor = parsed.cursor ? decodeHistoryCursor(parsed.cursor) : null;
  const rows: CardRow[] = db
    .select()
    .from(approvalCard)
    .where(
      and(
        eq(approvalCard.projectId, parsed.projectId),
        eq(approvalCard.status, "archived"),
        cursor
          ? or(
              lt(approvalCard.archivedAt, cursor.at),
              and(eq(approvalCard.archivedAt, cursor.at), lt(approvalCard.id, cursor.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(approvalCard.archivedAt), desc(approvalCard.id))
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore ? encodeHistoryCursor(page[page.length - 1]!) : null;
  return approvalHistorySchema.parse({
    projectId: parsed.projectId,
    items: page.filter((row) => isApprovalCardCurrent(row)).map((row) => toCardView(row, ownerId)),
    nextCursor,
  });
}

export function readApprovalSourceWindow(
  input: unknown,
  ctx: ProjectContext,
): {
  cardId: string;
  chatId: string;
  anchorMessageId: string;
  window: ReturnType<typeof readChat>;
} {
  const parsed = approvalSourceWindowInputSchema.parse(input);
  const { card } = requireCardForHuman(parsed.cardId, ctx);
  const window = readChat(
    {
      chatId: card.chatId,
      anchorMessageId: card.anchorMessageId,
      ...(parsed.before ? { before: parsed.before } : {}),
      ...(parsed.after ? { after: parsed.after } : {}),
      ...(parsed.limit ? { limit: parsed.limit } : {}),
    },
    ctx,
  );
  return {
    cardId: card.id,
    chatId: card.chatId,
    anchorMessageId: card.anchorMessageId,
    window,
  };
}

function markDeliveryAttention(row: DeliveryRow, reason: string, now: Date): void {
  db.update(approvalDelivery)
    .set({
      state: "attention",
      reason: reason.slice(0, 300),
      claimRunId: null,
      claimExpiresAt: null,
      nextAttemptAt: null,
      updatedAt: now,
    })
    .where(eq(approvalDelivery.id, row.id))
    .run();
}

function deliveryAuthority(row: DeliveryRow): { ok: true } | { ok: false; reason: string } {
  const chatRow = db.select().from(chat).where(eq(chat.id, row.targetChatId)).get();
  if (!chatRow || chatRow.projectId !== row.projectId || chatRow.archivedAt)
    return { ok: false, reason: "chat_unavailable" };
  if (chatRow.kind === "delegation") return { ok: false, reason: "chat_unavailable" };
  const member = db
    .select({ memberId: chatEffectiveMember.memberId })
    .from(chatEffectiveMember)
    .where(
      and(
        eq(chatEffectiveMember.chatId, row.targetChatId),
        eq(chatEffectiveMember.projectId, row.projectId),
        eq(chatEffectiveMember.memberKind, "agent"),
        eq(chatEffectiveMember.memberId, row.targetProfileId),
      ),
    )
    .get();
  if (!member) return { ok: false, reason: "agent_not_member" };
  const pm = db
    .select({ agentProfileId: projectMember.agentProfileId })
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, row.projectId),
        eq(projectMember.agentProfileId, row.targetProfileId),
      ),
    )
    .get();
  if (!pm) return { ok: false, reason: "agent_not_member" };
  if (chatRow.kind === "crew") {
    const control = db
      .select({ mode: crewControl.mode })
      .from(crewControl)
      .where(eq(crewControl.chatId, row.targetChatId))
      .get();
    if (control?.mode === "stopped") return { ok: false, reason: "crew_stopped" };
  }
  const active = db
    .select({ id: agentRun.id })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.instanceId, row.targetInstanceId),
        eq(agentRun.chatId, row.targetChatId),
        eq(agentRun.projectId, row.projectId),
        eq(agentRun.side, "working"),
        inArray(agentRun.status, ["queued", "running"]),
      ),
    )
    .get();
  if (!active) {
    const latest = db
      .select()
      .from(agentRun)
      .where(
        and(
          eq(agentRun.instanceId, row.targetInstanceId),
          eq(agentRun.chatId, row.targetChatId),
          eq(agentRun.projectId, row.projectId),
        ),
      )
      .orderBy(desc(sql`${agentRun}.rowid`))
      .limit(1)
      .get();
    if (latest && latest.status === "aborted" && latest.stopReason === "aborted")
      return { ok: false, reason: "agent_stopped" };
  }
  return { ok: true };
}

function attemptDelivery(row: DeliveryRow, now: Date): void {
  if (!row.messageId) {
    markDeliveryAttention(row, "missing_message", now);
    return;
  }
  const authority = deliveryAuthority(row);
  if (!authority.ok) {
    markDeliveryAttention(row, authority.reason, now);
    return;
  }
  try {
    sqlite
      .transaction(() => {
        const runId = appendApprovalRunInput(
          row.messageId!,
          {
            projectId: row.projectId,
            chatId: row.targetChatId,
            instanceId: row.targetInstanceId,
            profileId: row.targetProfileId,
          },
          "approval-delivery",
        );
        const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get();
        db.update(approvalDelivery)
          .set({
            state: "bound",
            runId,
            claimRunId: null,
            claimExpiresAt: null,
            attempts: row.attempts + 1,
            nextAttemptAt: null,
            reason: run?.status === "running" ? "next_round" : null,
            updatedAt: now,
          })
          .where(eq(approvalDelivery.id, row.id))
          .run();
      })
      .immediate();
  } catch (error) {
    const attempts = row.attempts + 1;
    const backoff = retryDelay(attempts) ?? 300_000;
    db.update(approvalDelivery)
      .set({
        state: "pending",
        claimRunId: null,
        claimExpiresAt: null,
        attempts,
        nextAttemptAt: addMs(now, backoff),
        reason: (error instanceof Error ? error.message : "delivery_failed").slice(0, 300),
        updatedAt: now,
      })
      .where(eq(approvalDelivery.id, row.id))
      .run();
  }
}

function previousDeliveryReady(row: DeliveryRow): boolean {
  if (row.revision <= 1) return true;
  const card = cardRow(row.cardId);
  if (!card) return false;
  const previous =
    card.kind === "blocking" && row.revision === 2
      ? db
          .select()
          .from(approvalDelivery)
          .where(
            and(
              eq(approvalDelivery.cardId, row.cardId),
              eq(approvalDelivery.kind, "blocking_outcome"),
            ),
          )
          .get()
      : db
          .select()
          .from(approvalDelivery)
          .where(
            and(
              eq(approvalDelivery.cardId, row.cardId),
              eq(approvalDelivery.kind, "answer_result"),
              eq(approvalDelivery.revision, row.revision - 1),
            ),
          )
          .get();
  return Boolean(previous && (previous.state === "bound" || previous.state === "delivered"));
}

export function processApprovalDeliveries(now: Date = new Date()): void {
  const boundRows: DeliveryRow[] = db
    .select()
    .from(approvalDelivery)
    .where(and(eq(approvalDelivery.state, "bound"), isNotNull(approvalDelivery.messageId)))
    .all();
  for (const row of boundRows) {
    const inputs: Array<typeof agentRunInput.$inferSelect> = db
      .select()
      .from(agentRunInput)
      .where(eq(agentRunInput.messageId, row.messageId!))
      .all();
    const delivered = inputs.find((input) => input.deliveredAt);
    if (delivered) {
      db.update(approvalDelivery)
        .set({
          state: "delivered",
          deliveredVia: row.deliveredVia ?? "chat_input",
          deliveredAt: delivered.deliveredAt ?? now,
          updatedAt: now,
        })
        .where(eq(approvalDelivery.id, row.id))
        .run();
      continue;
    }
    const cancelled = inputs.find((input) => input.disposition === "cancelled");
    if (cancelled) {
      db.update(approvalDelivery)
        .set({
          state: "attention",
          reason: cancelled.cancelReason ?? "input_cancelled",
          claimRunId: null,
          claimExpiresAt: null,
          nextAttemptAt: null,
          updatedAt: now,
        })
        .where(eq(approvalDelivery.id, row.id))
        .run();
      continue;
    }
    if (inputs.length === 0) {
      markDeliveryAttention(row, "missing_input", now);
      continue;
    }
    const input = inputs[0]!;
    if (input.runId !== row.runId) {
      db.update(approvalDelivery)
        .set({ runId: input.runId, reason: null, updatedAt: now })
        .where(eq(approvalDelivery.id, row.id))
        .run();
    }
    const run = db.select().from(agentRun).where(eq(agentRun.id, input.runId)).get();
    if (!run || run.status === "aborted" || run.status === "failed") {
      markDeliveryAttention(row, "agent_stopped", now);
      continue;
    }
    const authority = deliveryAuthority(row);
    if (!authority.ok) markDeliveryAttention(row, authority.reason, now);
  }

  const blockingRows: DeliveryRow[] = db
    .select()
    .from(approvalDelivery)
    .where(
      and(
        eq(approvalDelivery.kind, "blocking_outcome"),
        inArray(approvalDelivery.state, ["pending", "claimed"]),
        eq(approvalDelivery.fallbackWake, true),
        isNotNull(approvalDelivery.outcome),
      ),
    )
    .orderBy(asc(approvalDelivery.createdAt))
    .all();
  for (const row of blockingRows) {
    if (row.state === "pending" && row.nextAttemptAt && row.nextAttemptAt.getTime() > now.getTime())
      continue;
    if (
      row.state === "claimed" &&
      row.claimExpiresAt &&
      row.claimExpiresAt.getTime() > now.getTime()
    )
      continue;
    attemptDelivery(row, now);
  }

  const answerRows: DeliveryRow[] = db
    .select()
    .from(approvalDelivery)
    .where(and(eq(approvalDelivery.kind, "answer_result"), eq(approvalDelivery.state, "pending")))
    .orderBy(asc(approvalDelivery.cardId), asc(approvalDelivery.revision))
    .all();
  for (const row of answerRows) {
    if (row.nextAttemptAt && row.nextAttemptAt.getTime() > now.getTime()) continue;
    if (!previousDeliveryReady(row)) {
      db.update(approvalDelivery)
        .set({ nextAttemptAt: addMs(now, 1_000), updatedAt: now })
        .where(eq(approvalDelivery.id, row.id))
        .run();
      continue;
    }
    attemptDelivery(row, now);
  }
  signalSchedulerChange();
}

export function sweepApprovalCards(now: Date = new Date()): void {
  const waiting: CardRow[] = db
    .select()
    .from(approvalCard)
    .where(
      and(
        eq(approvalCard.status, "waiting"),
        isNotNull(approvalCard.deadlineAt),
        lte(approvalCard.deadlineAt, now),
      ),
    )
    .all();
  for (const card of waiting) {
    try {
      sqlite
        .transaction(() => {
          const current = cardRow(card.id);
          if (
            !current ||
            current.status !== "waiting" ||
            !current.deadlineAt ||
            current.deadlineAt.getTime() > now.getTime()
          )
            return;
          resolveTimeoutTx(current, now);
        })
        .immediate();
      publishApprovalChange(card.projectId, card.chatId);
    } catch (error) {
      if (!(error instanceof ApprovalError && error.code === "conflict")) throw error;
    }
  }

  const expiredSessions: Array<typeof approvalEditSession.$inferSelect> = db
    .select()
    .from(approvalEditSession)
    .where(and(eq(approvalEditSession.state, "active"), lte(approvalEditSession.expiresAt, now)))
    .all();
  for (const session of expiredSessions) {
    const publishCards: Array<{ projectId: string; chatId: string }> = [];
    try {
      sqlite
        .transaction(() => {
          const current = db
            .select()
            .from(approvalEditSession)
            .where(
              and(eq(approvalEditSession.id, session.id), eq(approvalEditSession.state, "active")),
            )
            .get();
          if (!current || current.expiresAt.getTime() > now.getTime()) return;
          db.update(approvalEditSession)
            .set({
              state: "ended",
              endedAt: current.expiresAt,
              endReason: "idle",
            })
            .where(eq(approvalEditSession.id, current.id))
            .run();
          const card = cardRow(current.cardId);
          if (
            card &&
            card.status === "answered" &&
            !card.archivedAt &&
            !card.canceledAt &&
            card.archiveAt === null
          ) {
            db.update(approvalCard)
              .set({
                archiveAt: addMs(current.expiresAt, ARCHIVE_MS),
                stateRevision: card.stateRevision + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(approvalCard.id, card.id),
                  eq(approvalCard.stateRevision, card.stateRevision),
                ),
              )
              .run();
            publishCards.push({ projectId: card.projectId, chatId: card.chatId });
          }
        })
        .immediate();
      for (const publishCard of publishCards)
        publishApprovalChange(publishCard.projectId, publishCard.chatId);
    } catch (error) {
      if (!(error instanceof ApprovalError && error.code === "conflict")) throw error;
    }
  }

  const dueArchive: CardRow[] = db
    .select()
    .from(approvalCard)
    .where(
      and(
        inArray(approvalCard.status, ["answered", "canceled", "timed_out", "interrupted"]),
        isNotNull(approvalCard.archiveAt),
        lte(approvalCard.archiveAt, now),
      ),
    )
    .all();
  for (const card of dueArchive) {
    let archived = false;
    try {
      sqlite
        .transaction(() => {
          const current = cardRow(card.id);
          if (
            !current ||
            current.archivedAt ||
            !current.archiveAt ||
            current.archiveAt.getTime() > now.getTime()
          )
            return;
          const active = latestSession(current.id);
          if (active && active.expiresAt.getTime() > now.getTime()) return;
          archiveCardTx(current, now);
          archived = true;
        })
        .immediate();
      if (archived) publishApprovalChange(card.projectId, card.chatId);
    } catch (error) {
      if (!(error instanceof ApprovalError && error.code === "conflict")) throw error;
    }
  }

  processApprovalDeliveries(now);
}

export function nextApprovalSweepDueAt(now: Date = new Date()): Date | null {
  let best: number | null = null;
  const consider = (date: Date | null | undefined) => {
    if (!date) return;
    const value = date.getTime();
    if (best === null || value < best) best = value;
  };
  const deadline = db
    .select({ at: approvalCard.deadlineAt })
    .from(approvalCard)
    .where(and(eq(approvalCard.status, "waiting"), isNotNull(approvalCard.deadlineAt)))
    .orderBy(asc(approvalCard.deadlineAt))
    .limit(1)
    .get();
  consider(deadline?.at);
  const edit = db
    .select({ at: approvalEditSession.expiresAt })
    .from(approvalEditSession)
    .where(eq(approvalEditSession.state, "active"))
    .orderBy(asc(approvalEditSession.expiresAt))
    .limit(1)
    .get();
  consider(edit?.at);
  const archive = db
    .select({ at: approvalCard.archiveAt })
    .from(approvalCard)
    .where(
      and(
        inArray(approvalCard.status, ["answered", "canceled", "timed_out", "interrupted"]),
        isNotNull(approvalCard.archiveAt),
      ),
    )
    .orderBy(asc(approvalCard.archiveAt))
    .limit(1)
    .get();
  consider(archive?.at);
  const blockingRows: DeliveryRow[] = db
    .select()
    .from(approvalDelivery)
    .where(
      and(
        eq(approvalDelivery.kind, "blocking_outcome"),
        inArray(approvalDelivery.state, ["pending", "claimed"]),
        eq(approvalDelivery.fallbackWake, true),
        isNotNull(approvalDelivery.outcome),
      ),
    )
    .all();
  for (const row of blockingRows) {
    if (row.state === "pending") consider(row.nextAttemptAt ?? now);
    else consider(row.claimExpiresAt ?? now);
  }
  const answerRows: DeliveryRow[] = db
    .select()
    .from(approvalDelivery)
    .where(and(eq(approvalDelivery.kind, "answer_result"), eq(approvalDelivery.state, "pending")))
    .all();
  for (const row of answerRows) consider(row.nextAttemptAt ?? now);
  return best === null ? null : new Date(best);
}
