import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import { db, sqlite } from "../db";
import { currentHistoryRevision } from "./chat-history";
import {
  agentInstance,
  agentProfile,
  agentRun,
  agentRunInput,
  chat,
  chatEffectiveMember,
  collabDelivery,
  collabParticipant,
  collabRequest,
  message,
  project,
  projectMember,
  systemCollabEvent,
  systemCollabWake,
} from "../db/schema";
import { ID_PREFIXES, newId } from "../contracts/ids";
import type {
  CollabCreateInput,
  CollabDeliveryStatus,
  CollabEntryCard,
  CollabParticipant,
  CollabSendInput,
  CollabSummary,
  CollabWriteResult,
  SystemEvent,
  SystemEventDelivery,
} from "../contracts/collab";
import { assertProjectAccess, readRunScope, type ProjectContext } from "./access";
import { ChatError, createDirectChat, ensureInstance, getChat, readCrewLeadId } from "./chat";
import { isEligibleProjectAssistant, resolveProjectAssistantLead } from "./lead-state";
import { visibleMessageCondition } from "./message-visibility";
import { attachMessageToRun } from "./agent-run";
import { appendSystemFact, pendingWakeBackoff, setWakeDeliveryHandler } from "./fault-store";

export class CollabError extends Error {
  constructor(
    readonly code: "not_found" | "forbidden" | "conflict" | "invalid",
    message = "协作操作不可用",
  ) {
    super(message);
    this.name = "CollabError";
  }
}

type ChatRow = typeof chat.$inferSelect;
const rowChat = (chatId: string) => db.select().from(chat).where(eq(chat.id, chatId)).get();
const rowProject = (projectId: string) =>
  db.select().from(project).where(eq(project.id, projectId)).get();
function systemCtx(projectId: string, requestId: string): ProjectContext {
  const owner = rowProject(projectId);
  if (!owner) throw new CollabError("not_found", "Project 不存在");
  return { userId: owner.createdBy, requestId };
}
function profileName(profileId: string | null): string {
  if (!profileId) return "Agent";
  return (
    db
      .select({ name: agentProfile.name })
      .from(agentProfile)
      .where(eq(agentProfile.id, profileId))
      .get()?.name ?? "Agent"
  );
}

type RunEndpoint = {
  endpointKind: "agent" | "crew";
  endpointProfileId: string | null;
  entryChatId: string;
  profileId: string;
  instanceId: string;
  runId: string;
};

/** 解析当前 run 属于哪类入口：DM 是独立 Agent，Crew/委派子对话代表整个 Crew。 */
function runEndpoint(ctx: ProjectContext, projectId: string): RunEndpoint {
  if (!ctx.agent) throw new CollabError("forbidden", "只有 Agent 运行身份可以发起协作");
  const scope = readRunScope(ctx.agent.runId);
  if (!scope || !scope.active || scope.projectId !== projectId)
    throw new CollabError("forbidden", "当前 run 不在该 Project 运行");
  if (scope.agentProfileId !== ctx.agent.agentProfileId)
    throw new CollabError("forbidden", "run 身份不匹配");
  const current = rowChat(scope.chatId);
  if (!current || current.projectId !== projectId || current.archivedAt)
    throw new CollabError("forbidden", "当前入口不可用");
  if (current.kind === "dm") {
    return {
      endpointKind: "agent",
      endpointProfileId: scope.agentProfileId,
      entryChatId: current.id,
      profileId: scope.agentProfileId,
      instanceId: scope.instanceId,
      runId: ctx.agent.runId,
    };
  }
  if (current.kind === "collab") {
    if (current.collabKind === "system")
      return {
        endpointKind: "agent",
        endpointProfileId: scope.agentProfileId,
        entryChatId: current.id,
        profileId: scope.agentProfileId,
        instanceId: scope.instanceId,
        runId: ctx.agent.runId,
      };
    const participant = db
      .select()
      .from(collabParticipant)
      .where(
        and(
          eq(collabParticipant.collabChatId, current.id),
          eq(collabParticipant.entryChatId, current.id),
          eq(collabParticipant.endpointKind, "agent"),
        ),
      )
      .get();
    if (!participant || participant.endpointProfileId !== scope.agentProfileId)
      throw new CollabError("conflict", "当前入口不支持发起新的协作");
    return {
      endpointKind: "agent",
      endpointProfileId: participant.endpointProfileId,
      entryChatId: current.id,
      profileId: scope.agentProfileId,
      instanceId: scope.instanceId,
      runId: ctx.agent.runId,
    };
  }
  if (current.kind === "crew" || current.kind === "delegation") {
    let root: ChatRow | undefined = current;
    while (root && root.kind === "delegation") {
      root = root.parentCrewChatId ? rowChat(root.parentCrewChatId) : undefined;
    }
    if (!root || root.kind !== "crew" || root.projectId !== projectId || root.archivedAt)
      throw new CollabError("forbidden", "Crew 入口不可用");
    return {
      endpointKind: "crew",
      endpointProfileId: null,
      entryChatId: root.id,
      profileId: scope.agentProfileId,
      instanceId: scope.instanceId,
      runId: ctx.agent.runId,
    };
  }
  throw new CollabError("conflict", "当前入口不支持发起新的协作");
}

function findAgentDm(projectId: string, agentProfileId: string): string | undefined {
  return db
    .select({ id: chat.id })
    .from(chat)
    .innerJoin(agentInstance, eq(agentInstance.chatId, chat.id))
    .where(
      and(
        eq(chat.projectId, projectId),
        eq(chat.kind, "dm"),
        eq(agentInstance.agentProfileId, agentProfileId),
      ),
    )
    .orderBy(asc(chat.createdAt), asc(chat.id))
    .get()?.id;
}

function resolveTarget(
  projectId: string,
  target: CollabCreateInput["target"],
  ctx: ProjectContext,
): {
  endpointKind: "agent" | "crew";
  endpointProfileId: string | null;
  entryChatId: string;
  label: string;
} {
  if (target.kind === "agent") {
    const profile = db
      .select()
      .from(agentProfile)
      .where(eq(agentProfile.id, target.agentProfileId))
      .get();
    if (!profile) throw new CollabError("not_found", "Agent 不存在");
    const qualifiedLead = resolveProjectAssistantLead(projectId);
    if (profile.id === qualifiedLead) {
      if (!isEligibleProjectAssistant(profile))
        throw new CollabError("conflict", "项目小助理配置异常");
    } else if (profile.chatSideEnabled || profile.purpose === "assistant") {
      throw new CollabError("conflict", "只能与工作 Agent、项目小助理或 Crew 协作");
    }
    const member = db
      .select()
      .from(projectMember)
      .where(
        and(
          eq(projectMember.projectId, projectId),
          eq(projectMember.agentProfileId, target.agentProfileId),
        ),
      )
      .get();
    if (!member) throw new CollabError("conflict", "目标 Agent 不在本 Project");
    const entryChatId =
      findAgentDm(projectId, target.agentProfileId) ??
      createDirectChat(
        projectId,
        target.agentProfileId,
        target.agentProfileId === qualifiedLead ? systemCtx(projectId, ctx.requestId) : ctx,
      ).chat.id;
    return {
      endpointKind: "agent",
      endpointProfileId: target.agentProfileId,
      entryChatId,
      label: profile.name,
    };
  }
  const crew = rowChat(target.chatId);
  if (!crew || crew.projectId !== projectId || crew.kind !== "crew")
    throw new CollabError("not_found", "目标 Crew 不存在");
  if (crew.archivedAt) throw new CollabError("conflict", "目标 Crew 已归档");
  return {
    endpointKind: "crew",
    endpointProfileId: null,
    entryChatId: crew.id,
    label: crew.title ?? "Crew",
  };
}

function participantsOf(collabChatId: string): CollabParticipant[] {
  return db
    .select()
    .from(collabParticipant)
    .where(eq(collabParticipant.collabChatId, collabChatId))
    .orderBy(asc(collabParticipant.side))
    .all()
    .map((row: typeof collabParticipant.$inferSelect) => ({
      side: row.side,
      endpointKind: row.endpointKind,
      endpointProfileId: row.endpointProfileId,
      entryChatId: row.entryChatId,
    }));
}

function deliveryStatusFor(
  messageId: string,
  targetSide: "initiator" | "target",
): CollabDeliveryStatus {
  const row = db
    .select()
    .from(collabDelivery)
    .where(and(eq(collabDelivery.messageId, messageId), eq(collabDelivery.targetSide, targetSide)))
    .get();
  return row?.status ?? "recorded";
}
function deliveryProfileFor(messageId: string, targetSide: "initiator" | "target"): string | null {
  return (
    db
      .select({ targetProfileId: collabDelivery.targetProfileId })
      .from(collabDelivery)
      .where(
        and(eq(collabDelivery.messageId, messageId), eq(collabDelivery.targetSide, targetSide)),
      )
      .get()?.targetProfileId ?? null
  );
}

/**
 * 尝试把协作消息投递给目标端当时的执行者（Agent 或其 Crew 当前 Lead）。
 * `waiting_lead` 是可重试状态；目标已不在 Project 或入口失效时标记为 `invalid`。
 */
function attemptDelivery(input: {
  projectId: string;
  collabChatId: string;
  messageId: string;
  targetSide: "initiator" | "target";
  now: Date;
  requestId: string;
  wake?: boolean;
}): { status: CollabDeliveryStatus; profileId: string | null; reason: string | null } {
  const participant = db
    .select()
    .from(collabParticipant)
    .where(
      and(
        eq(collabParticipant.collabChatId, input.collabChatId),
        eq(collabParticipant.side, input.targetSide),
      ),
    )
    .get();
  if (!participant) throw new CollabError("not_found", "协作目标端不存在");
  let targetProfileId: string | null = null;
  if (participant.endpointKind === "agent") {
    const profile = participant.endpointProfileId;
    if (!profile) throw new CollabError("invalid", "协作目标 Agent 缺失");
    const member = db
      .select()
      .from(projectMember)
      .where(
        and(
          eq(projectMember.projectId, input.projectId),
          eq(projectMember.agentProfileId, profile),
        ),
      )
      .get();
    if (!member || rowChat(participant.entryChatId)?.archivedAt) {
      if (!input.wake) return { status: "recorded", profileId: null, reason: null };
      return saveDelivery(input, "invalid", null, "agent_not_participating");
    }
    targetProfileId = profile;
  } else {
    const lead = readCrewLeadId(participant.entryChatId);
    if (!lead) {
      if (!input.wake) return { status: "recorded", profileId: null, reason: null };
      return saveDelivery(input, "waiting_lead", null, "crew_lead_missing");
    }
    const member = db
      .select()
      .from(projectMember)
      .where(
        and(eq(projectMember.projectId, input.projectId), eq(projectMember.agentProfileId, lead)),
      )
      .get();
    if (!member) {
      if (!input.wake) return { status: "recorded", profileId: null, reason: null };
      return saveDelivery(input, "waiting_lead", null, "crew_lead_not_participating");
    }
    targetProfileId = lead;
  }
  if (!input.wake) return { status: "recorded", profileId: targetProfileId, reason: null };
  const ctx = systemCtx(input.projectId, input.requestId);
  const currentCollab = rowChat(input.collabChatId);
  if (!currentCollab || !targetProfileId)
    return saveDelivery(input, "invalid", null, "collab_chat_missing");
  try {
    const instance = ensureInstance(input.collabChatId, targetProfileId, ctx);
    attachMessageToRun({ id: input.messageId }, getChat(input.collabChatId, ctx), instance, ctx);
    const linkedRunId =
      db
        .select({ runId: agentRunInput.runId })
        .from(agentRunInput)
        .innerJoin(agentRun, eq(agentRun.id, agentRunInput.runId))
        .where(
          and(eq(agentRunInput.messageId, input.messageId), eq(agentRun.instanceId, instance.id)),
        )
        .get()?.runId ?? null;
    return saveDelivery(input, "delivered", targetProfileId, null, linkedRunId);
  } catch (error) {
    const invalid =
      error instanceof ChatError ||
      (error instanceof Error &&
        /not_found|forbidden|conflict/.test(String((error as { code?: string }).code)));
    if (invalid) return saveDelivery(input, "invalid", targetProfileId, "target_unavailable");
    return saveDelivery(input, "queued", targetProfileId, "delivery_failed");
  }
}

function saveDelivery(
  input: {
    projectId: string;
    collabChatId: string;
    messageId: string;
    targetSide: "initiator" | "target";
    now: Date;
    requestId: string;
  },
  status: "queued" | "delivered" | "waiting_lead" | "invalid" | "cancelled",
  targetProfileId: string | null,
  reason: string | null,
  runId: string | null = null,
): { status: CollabDeliveryStatus; profileId: string | null; reason: string | null } {
  const participant = db
    .select()
    .from(collabParticipant)
    .where(
      and(
        eq(collabParticipant.collabChatId, input.collabChatId),
        eq(collabParticipant.side, input.targetSide),
      ),
    )
    .get()!;
  const existing = db
    .select()
    .from(collabDelivery)
    .where(
      and(
        eq(collabDelivery.messageId, input.messageId),
        eq(collabDelivery.targetSide, input.targetSide),
      ),
    )
    .get();
  const attempts = (existing?.attempts ?? 0) + 1;
  const nextAttemptAt =
    status === "queued" || status === "waiting_lead"
      ? pendingWakeBackoff(input.now, Math.min(attempts, 4))
      : null;
  const values = {
    projectId: input.projectId,
    collabChatId: input.collabChatId,
    messageId: input.messageId,
    targetSide: input.targetSide,
    targetEntryChatId: participant.entryChatId,
    targetEndpointKind: participant.endpointKind,
    targetProfileId,
    status,
    runId: runId ?? existing?.runId ?? null,
    attempts,
    nextAttemptAt,
    lastError: reason,
    updatedAt: input.now,
  };
  if (existing) {
    db.update(collabDelivery).set(values).where(eq(collabDelivery.id, existing.id)).run();
  } else {
    db.insert(collabDelivery)
      .values({ id: newId(ID_PREFIXES.collabDelivery), ...values, createdAt: input.now })
      .run();
  }
  return { status, profileId: targetProfileId, reason };
}

function writeResult(
  projectId: string,
  collabChatId: string,
  messageId: string,
  targetSide: "initiator" | "target",
): CollabWriteResult {
  const delivery = db
    .select()
    .from(collabDelivery)
    .where(and(eq(collabDelivery.messageId, messageId), eq(collabDelivery.targetSide, targetSide)))
    .get();
  return {
    projectId,
    collabChatId,
    messageId,
    messageIds: [messageId],
    deliveryStatus: delivery?.status ?? deliveryStatusFor(messageId, targetSide),
    targetProfileId: delivery?.targetProfileId ?? deliveryProfileFor(messageId, targetSide),
    reason: delivery?.lastError ?? null,
  };
}

export function createCollab(
  input: CollabCreateInput,
  ctx: ProjectContext,
  requestId: string,
  now = new Date(),
): CollabWriteResult {
  if (!ctx.agent) throw new CollabError("forbidden", "只有 Agent 运行身份可以发起协作");
  const runId = ctx.agent.runId;
  return sqlite
    .transaction(() => {
      const existing = db
        .select()
        .from(collabRequest)
        .where(and(eq(collabRequest.runId, runId), eq(collabRequest.requestId, requestId)))
        .get();
      if (existing) {
        const target = db
          .select()
          .from(collabParticipant)
          .where(
            and(
              eq(collabParticipant.collabChatId, existing.collabChatId),
              eq(collabParticipant.side, "target"),
            ),
          )
          .get();
        const result = writeResult(
          existing.projectId,
          existing.collabChatId,
          existing.messageId,
          "target",
        );
        return { ...result, deliveryStatus: target ? result.deliveryStatus : "recorded" };
      }
      const initiator = runEndpoint(ctx, input.projectId);
      const target = resolveTarget(input.projectId, input.target, ctx);
      if (
        (initiator.endpointKind === "agent" &&
          target.endpointKind === "agent" &&
          initiator.endpointProfileId === target.endpointProfileId) ||
        (initiator.endpointKind === "crew" &&
          target.endpointKind === "crew" &&
          initiator.entryChatId === target.entryChatId)
      )
        throw new CollabError("conflict", "不能与自己发起协作");
      const owner = systemCtx(input.projectId, ctx.requestId);
      const collabChatId = newId(ID_PREFIXES.collab);
      const initiatorLabel =
        initiator.endpointKind === "agent"
          ? profileName(initiator.endpointProfileId)
          : (rowChat(initiator.entryChatId)?.title ?? "Crew");
      db.insert(chat)
        .values({
          id: collabChatId,
          projectId: input.projectId,
          kind: "collab",
          collabKind: "agent",
          title: `${initiatorLabel} ↔ ${target.label}`,
          ownerKind: "human",
          ownerId: owner.userId,
          createdBy: owner.userId,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(collabParticipant)
        .values([
          {
            id: newId(ID_PREFIXES.collabParticipant),
            collabChatId,
            projectId: input.projectId,
            side: "initiator" as const,
            endpointKind: initiator.endpointKind,
            endpointProfileId: initiator.endpointProfileId,
            entryChatId: initiator.entryChatId,
            createdAt: now,
          },
          {
            id: newId(ID_PREFIXES.collabParticipant),
            collabChatId,
            projectId: input.projectId,
            side: "target" as const,
            endpointKind: target.endpointKind,
            endpointProfileId: target.endpointProfileId,
            entryChatId: target.entryChatId,
            createdAt: now,
          },
        ])
        .run();
      const messageId = newId(ID_PREFIXES.message);
      db.insert(message)
        .values({
          id: messageId,
          chatId: collabChatId,
          historyRevision: currentHistoryRevision(collabChatId),
          senderKind: "agent",
          senderId: ctx.agent!.agentProfileId,
          body: input.body,
          createdAt: now,
        })
        .run();
      db.insert(collabRequest)
        .values({
          id: newId(ID_PREFIXES.collabRequest),
          projectId: input.projectId,
          runId,
          requestId,
          kind: "create",
          collabChatId,
          messageId,
          createdAt: now,
        })
        .run();
      if (input.wake ?? false) {
        attemptDelivery({
          projectId: input.projectId,
          collabChatId,
          messageId,
          targetSide: "target",
          now,
          requestId,
          wake: true,
        });
      }
      return writeResult(input.projectId, collabChatId, messageId, "target");
    })
    .immediate();
}

export function sendCollab(
  input: CollabSendInput,
  ctx: ProjectContext,
  requestId: string,
  now = new Date(),
): CollabWriteResult {
  const agent = ctx.agent;
  if (!agent) throw new CollabError("forbidden", "只有 Agent 运行身份可以发送协作消息");
  const runId = ctx.agent.runId;
  return sqlite
    .transaction(() => {
      const existing = db
        .select()
        .from(collabRequest)
        .where(and(eq(collabRequest.runId, runId), eq(collabRequest.requestId, requestId)))
        .get();
      if (existing)
        return writeResult(existing.projectId, existing.collabChatId, existing.messageId, "target");
      const scope = readRunScope(runId);
      if (
        !scope ||
        !scope.active ||
        scope.projectId !== input.projectId ||
        scope.agentProfileId !== agent.agentProfileId
      )
        throw new CollabError("forbidden", "只能在当前 Project 的活跃 run 中发送消息");
      const collab = rowChat(input.collabChatId);
      if (!collab || collab.kind !== "collab" || collab.collabKind !== "agent")
        throw new CollabError("not_found", "Agent 协作会话不存在");
      const participants = db
        .select()
        .from(collabParticipant)
        .where(eq(collabParticipant.collabChatId, input.collabChatId))
        .all();
      const matchingSenders = participants.filter((p: typeof collabParticipant.$inferSelect) => {
        if (p.endpointKind === "agent") return p.endpointProfileId === scope.agentProfileId;
        return readCrewLeadId(p.entryChatId) === scope.agentProfileId;
      });
      const sender =
        matchingSenders.find(
          (p: typeof collabParticipant.$inferSelect) => p.entryChatId === scope.chatId,
        ) ?? matchingSenders[0];
      if (!sender) throw new CollabError("forbidden", "当前 Agent 不是此协作的参与方");
      // 允许从当前协作会话继续，也允许从参与方自己的入口会话（DM / Crew）继续；
      // 普通 DM/Crew/第三方协作的 run 不能凭 Chat ID 注入消息。
      if (scope.chatId !== input.collabChatId && scope.chatId !== sender.entryChatId)
        throw new CollabError("forbidden", "只能在当前协作会话或参与方入口的 run 中发送消息");
      const target = participants.find(
        (p: typeof collabParticipant.$inferSelect) => p.side !== sender.side,
      );
      if (!target) throw new CollabError("not_found", "协作目标端不存在");
      const messageId = newId(ID_PREFIXES.message);
      db.insert(message)
        .values({
          id: messageId,
          chatId: input.collabChatId,
          historyRevision: currentHistoryRevision(input.collabChatId),
          senderKind: "agent",
          senderId: scope.agentProfileId,
          body: input.body,
          createdAt: now,
        })
        .run();
      db.update(chat).set({ updatedAt: now }).where(eq(chat.id, input.collabChatId)).run();
      db.insert(collabRequest)
        .values({
          id: newId(ID_PREFIXES.collabRequest),
          projectId: input.projectId,
          runId,
          requestId,
          kind: "send",
          collabChatId: input.collabChatId,
          messageId,
          createdAt: now,
        })
        .run();
      if (input.wake ?? false) {
        attemptDelivery({
          projectId: input.projectId,
          collabChatId: input.collabChatId,
          messageId,
          targetSide: target.side,
          now,
          requestId,
          wake: true,
        });
      }
      return writeResult(input.projectId, input.collabChatId, messageId, target.side);
    })
    .immediate();
}

/** 系统事件与 Agent 协作的待处理项统一投递；换任、恢复与定时重试都汇入这里。 */
export function deliverPendingCollab(
  projectId: string,
  now: Date,
  requestId = "collab-delivery",
): void {
  const owner = rowProject(projectId);
  if (!owner) return;
  const leadProfileId = resolveProjectAssistantLead(projectId);
  const leadMember =
    leadProfileId !== null &&
    !!db
      .select()
      .from(projectMember)
      .where(
        and(
          eq(projectMember.projectId, projectId),
          eq(projectMember.agentProfileId, leadProfileId),
        ),
      )
      .get();
  const wakes = db
    .select()
    .from(systemCollabWake)
    .where(
      and(
        eq(systemCollabWake.projectId, projectId),
        inArray(systemCollabWake.state, ["pending", "waiting_lead"]),
        lte(systemCollabWake.nextAttemptAt, now),
      ),
    )
    .orderBy(asc(systemCollabWake.createdAt))
    .limit(100)
    .all();
  for (const wake of wakes) {
    if (!leadProfileId || !leadMember) {
      db.update(systemCollabWake)
        .set({ state: "waiting_lead", lastError: "project_lead_missing", updatedAt: now })
        .where(eq(systemCollabWake.id, wake.id))
        .run();
      continue;
    }
    if (!wake.messageId) {
      db.update(systemCollabWake)
        .set({ state: "waiting_lead", lastError: "fact_message_missing", updatedAt: now })
        .where(eq(systemCollabWake.id, wake.id))
        .run();
      continue;
    }
    try {
      const ctx = systemCtx(projectId, requestId);
      const instance = ensureInstance(wake.collabChatId, leadProfileId, ctx);
      let deliveryMessageId = wake.messageId;
      const previous = db
        .select({ status: agentRun.status })
        .from(agentRunInput)
        .innerJoin(agentRun, eq(agentRun.id, agentRunInput.runId))
        .where(
          and(eq(agentRunInput.messageId, deliveryMessageId), eq(agentRun.instanceId, instance.id)),
        )
        .get();
      if (previous && previous.status !== "queued" && previous.status !== "running") {
        const event = db
          .select()
          .from(systemCollabEvent)
          .where(eq(systemCollabEvent.id, wake.eventId))
          .get();
        if (event) {
          deliveryMessageId = appendSystemFact(
            event.id,
            `待处理提醒：${event.summary}\n影响：${event.impact}`,
            now,
          );
          db.update(systemCollabWake)
            .set({ messageId: deliveryMessageId, updatedAt: now })
            .where(eq(systemCollabWake.id, wake.id))
            .run();
        }
      }
      attachMessageToRun({ id: deliveryMessageId }, getChat(wake.collabChatId, ctx), instance, ctx);
      db.update(systemCollabWake)
        .set({
          state: "delivered",
          attempts: wake.attempts + 1,
          lastError: null,
          updatedAt: now,
        })
        .where(eq(systemCollabWake.id, wake.id))
        .run();
    } catch {
      if (leadProfileId && leadMember && (wake.state === "pending" || wake.state === "delivered")) {
        const attempts = wake.attempts + 1;
        db.update(systemCollabWake)
          .set({
            state: "pending",
            attempts,
            lastError: "lead_wake_failed",
            nextAttemptAt: pendingWakeBackoff(now, Math.min(attempts, 5)),
            updatedAt: now,
          })
          .where(eq(systemCollabWake.id, wake.id))
          .run();
      } else {
        db.update(systemCollabWake)
          .set({ state: "waiting_lead", lastError: "project_lead_unavailable", updatedAt: now })
          .where(eq(systemCollabWake.id, wake.id))
          .run();
      }
    }
  }
  const pendingDeliveries = db
    .select()
    .from(collabDelivery)
    .where(
      and(
        eq(collabDelivery.projectId, projectId),
        inArray(collabDelivery.status, ["queued", "waiting_lead"]),
        lte(collabDelivery.nextAttemptAt, now),
      ),
    )
    .orderBy(asc(collabDelivery.createdAt))
    .limit(100)
    .all();
  for (const delivery of pendingDeliveries)
    attemptDelivery({
      projectId,
      collabChatId: delivery.collabChatId,
      messageId: delivery.messageId,
      targetSide: delivery.targetSide,
      now,
      requestId,
      wake: true,
    });
}

/** 入口会话右栏：作为某端入口参与的 Agent 协作卡片。 */
export function listCollabEntries(
  projectId: string,
  entryChatId: string,
  ctx: ProjectContext,
): CollabEntryCard[] {
  assertProjectAccess(ctx, projectId);
  if (ctx.agent) {
    const scope = readRunScope(ctx.agent.runId);
    if (!scope || scope.chatId !== entryChatId)
      throw new CollabError("forbidden", "只能读取当前入口的协作列表");
  }
  const entry = rowChat(entryChatId);
  if (!entry || entry.projectId !== projectId) throw new CollabError("not_found", "入口会话不存在");
  const rows = db
    .select({ participant: collabParticipant })
    .from(collabParticipant)
    .innerJoin(chat, eq(chat.id, collabParticipant.collabChatId))
    .where(
      and(
        eq(collabParticipant.projectId, projectId),
        eq(collabParticipant.entryChatId, entryChatId),
        eq(chat.collabKind, "agent"),
      ),
    )
    .orderBy(desc(chat.updatedAt))
    .all();
  const ordinary: CollabEntryCard[] = rows
    .map(({ participant }: { participant: typeof collabParticipant.$inferSelect }) => {
      const collab = rowChat(participant.collabChatId)!;
      const counterpart = db
        .select()
        .from(collabParticipant)
        .where(
          and(
            eq(collabParticipant.collabChatId, participant.collabChatId),
            eq(collabParticipant.side, participant.side === "initiator" ? "target" : "initiator"),
          ),
        )
        .get();
      const lastMessage = db
        .select({ id: message.id, body: message.body })
        .from(message)
        .innerJoin(chat, eq(chat.id, message.chatId))
        .where(
          and(
            eq(message.chatId, collab.id),
            eq(message.historyRevision, chat.historyRevision),
            visibleMessageCondition(collab.id, projectId, ctx),
          ),
        )
        .orderBy(desc(message.createdAt), desc(message.id))
        .get();
      const delivery = lastMessage
        ? db
            .select({ status: collabDelivery.status })
            .from(collabDelivery)
            .where(eq(collabDelivery.messageId, lastMessage.id))
            .orderBy(desc(collabDelivery.updatedAt))
            .get()
        : undefined;
      const counterpartLabel = counterpart
        ? counterpart.endpointKind === "agent"
          ? profileName(counterpart.endpointProfileId)
          : (rowChat(counterpart.entryChatId)?.title ?? "Crew")
        : "未知";
      return {
        chatId: collab.id,
        projectId,
        kind: collab.collabKind ?? "agent",
        title: collab.title ?? "协作",
        participantSide: participant.side,
        counterpartLabel,
        updatedAt: collab.updatedAt.toISOString(),
        lastMessagePreview: lastMessage?.body.slice(0, 120) ?? null,
        // 末条消息没有投递行（wake=false 或普通记录）时，服务端事实是「仅记录」。
        lastDeliveryStatus: lastMessage ? (delivery?.status ?? "recorded") : null,
      };
    })
    .filter((entry: CollabEntryCard) => entry.lastMessagePreview !== null);
  const systemRows: CollabEntryCard[] = [];
  if (entry.kind === "dm") {
    const projectLead = resolveProjectAssistantLead(projectId);
    const leadDm = projectLead ? findAgentDm(projectId, projectLead) : undefined;
    if (leadDm === entryChatId) {
      const systemChat = db
        .select()
        .from(chat)
        .where(
          and(
            eq(chat.projectId, projectId),
            eq(chat.kind, "collab"),
            eq(chat.collabKind, "system"),
          ),
        )
        .get();
      if (systemChat) {
        const lastMessage = db
          .select({ body: message.body })
          .from(message)
          .innerJoin(chat, eq(chat.id, message.chatId))
          .where(
            and(
              eq(message.chatId, systemChat.id),
              eq(message.historyRevision, chat.historyRevision),
              visibleMessageCondition(systemChat.id, projectId, ctx),
            ),
          )
          .orderBy(desc(message.createdAt), desc(message.id))
          .get();
        systemRows.push({
          chatId: systemChat.id,
          projectId,
          kind: "system",
          title: "系统事件",
          participantSide: "target",
          counterpartLabel: "系统",
          updatedAt: systemChat.updatedAt.toISOString(),
          lastMessagePreview: lastMessage?.body.slice(0, 120) ?? null,
          lastDeliveryStatus: null,
        });
      }
    }
  }
  return [...systemRows, ...ordinary];
}

/**
 * 小助手的一次普通工作协作：initiator 是小助手入口，target 是目标 Project 当前 Lead。
 * 它与每 Project 唯一的系统事件协作（collab_kind='system'）严格分离。
 */
export function createAssistantOperationCollab(input: {
  projectId: string;
  assistantProfileId: string;
  assistantChatId: string;
  leadProfileId: string;
  ctx: ProjectContext;
  now: Date;
  requestId: string;
}): { collabChatId: string; leadEntryChatId: string; leadInstanceId: string } {
  const owner = systemCtx(input.projectId, input.requestId);
  const assistant = db
    .select()
    .from(agentProfile)
    .where(eq(agentProfile.id, input.assistantProfileId))
    .get();
  const lead = db.select().from(agentProfile).where(eq(agentProfile.id, input.leadProfileId)).get();
  if (!assistant || !isEligibleProjectAssistant(assistant))
    throw new CollabError("conflict", "小助理来源无效");
  if (
    !lead ||
    !isEligibleProjectAssistant(lead) ||
    input.leadProfileId !== resolveProjectAssistantLead(input.projectId)
  )
    throw new CollabError("conflict", "项目负责人 不是有效小助理");
  const leadMember = db
    .select()
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, input.projectId),
        eq(projectMember.agentProfileId, input.leadProfileId),
      ),
    )
    .get();
  if (!leadMember) throw new CollabError("conflict", "项目负责人 不再是有效小助理成员");
  const collabChatId = newId(ID_PREFIXES.collab);
  const leadEntryChatId =
    input.assistantProfileId === input.leadProfileId
      ? collabChatId
      : (findAgentDm(input.projectId, input.leadProfileId) ??
        createDirectChat(input.projectId, input.leadProfileId, owner).chat.id);
  db.insert(chat)
    .values({
      id: collabChatId,
      projectId: input.projectId,
      kind: "collab",
      collabKind: "agent",
      title: `${assistant.name} ↔ ${lead.name}`,
      ownerKind: "human",
      ownerId: owner.userId,
      createdBy: owner.userId,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .run();
  db.insert(collabParticipant)
    .values([
      {
        id: newId(ID_PREFIXES.collabParticipant),
        collabChatId,
        projectId: input.projectId,
        side: "initiator" as const,
        endpointKind: "agent" as const,
        endpointProfileId: input.assistantProfileId,
        entryChatId: input.assistantChatId,
        createdAt: input.now,
      },
      {
        id: newId(ID_PREFIXES.collabParticipant),
        collabChatId,
        projectId: input.projectId,
        side: "target" as const,
        endpointKind: "agent" as const,
        endpointProfileId: input.leadProfileId,
        entryChatId: leadEntryChatId,
        createdAt: input.now,
      },
    ])
    .run();
  const leadInstanceId = ensureInstance(collabChatId, input.leadProfileId, owner).id;
  return { collabChatId, leadEntryChatId, leadInstanceId };
}

/** 确认普通工作协作消息后立即走现有协作投递：落投递行并按需唤醒当前 Lead。 */
export function deliverCollabMessage(input: {
  projectId: string;
  collabChatId: string;
  messageId: string;
  now: Date;
  requestId: string;
}): CollabWriteResult {
  attemptDelivery({
    projectId: input.projectId,
    collabChatId: input.collabChatId,
    messageId: input.messageId,
    targetSide: "target",
    now: input.now,
    requestId: input.requestId,
    wake: true,
  });
  return writeResult(input.projectId, input.collabChatId, input.messageId, "target");
}

/** 两端读接口：查看某条 Agent 协作的参与端与投递状态。 */
export function getCollabSummary(
  projectId: string,
  collabChatId: string,
  ctx: ProjectContext,
): CollabSummary {
  assertProjectAccess(ctx, projectId);
  const collab = rowChat(collabChatId);
  if (!collab || collab.projectId !== projectId || collab.kind !== "collab")
    throw new CollabError("not_found", "协作会话不存在");
  if (ctx.agent) {
    const member = db
      .select()
      .from(chatEffectiveMember)
      .where(
        and(
          eq(chatEffectiveMember.chatId, collabChatId),
          eq(chatEffectiveMember.memberKind, "agent"),
          eq(chatEffectiveMember.memberId, ctx.agent.agentProfileId),
        ),
      )
      .get();
    if (!member) throw new CollabError("forbidden", "当前 Agent 不是此协作的参与方");
  }
  const participants = participantsOf(collab.id);
  const deliveryRows = db
    .select({ delivery: collabDelivery })
    .from(collabDelivery)
    .innerJoin(message, eq(message.id, collabDelivery.messageId))
    .innerJoin(chat, eq(chat.id, message.chatId))
    .where(
      and(
        eq(collabDelivery.collabChatId, collab.id),
        eq(message.historyRevision, chat.historyRevision),
      ),
    )
    .all()
    .map((row: { delivery: typeof collabDelivery.$inferSelect }) => row.delivery);
  const deliveries: CollabSummary["deliveries"] = deliveryRows.map(
    (row: typeof collabDelivery.$inferSelect) => {
      const run = row.runId
        ? db
            .select({
              status: agentRun.status,
              errorMessage: agentRun.errorMessage,
            })
            .from(agentRun)
            .where(eq(agentRun.id, row.runId))
            .get()
        : undefined;
      return {
        messageId: row.messageId,
        targetSide: row.targetSide,
        status: row.status,
        attempts: row.attempts,
        targetProfileId: row.targetProfileId,
        targetName: row.targetProfileId ? profileName(row.targetProfileId) : null,
        lastError: row.lastError,
        runId: row.runId,
        runStatus: run?.status ?? null,
        runError: run?.errorMessage ?? null,
        nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
        updatedAt: row.updatedAt.toISOString(),
      };
    },
  );
  // 普通协作的静默写入没有 collab_delivery 行；按消息与发起 run 的入口补出
  // 服务端可验证的「仅记录」投影，避免页面把已写入消息误显示为没有投递状态。
  if (collab.collabKind === "agent") {
    const delivered = new Set(deliveryRows.map((row: { messageId: string }) => row.messageId));
    const messages = db
      .select({
        id: message.id,
        senderKind: message.senderKind,
        senderId: message.senderId,
        createdAt: message.createdAt,
      })
      .from(message)
      .innerJoin(chat, eq(chat.id, message.chatId))
      .where(
        and(
          eq(message.chatId, collab.id),
          eq(message.historyRevision, chat.historyRevision),
          visibleMessageCondition(collab.id, projectId, ctx),
        ),
      )
      .orderBy(asc(message.createdAt), asc(message.id))
      .all();
    for (const row of messages as {
      id: string;
      senderKind: string;
      senderId: string;
      createdAt: Date;
    }[]) {
      if (delivered.has(row.id)) continue;
      let targetSide: "initiator" | "target" | null = null;
      if (row.senderKind === "assistant_work") {
        targetSide = "target";
      } else if (row.senderKind === "agent") {
        const request = db
          .select({ runId: collabRequest.runId })
          .from(collabRequest)
          .where(eq(collabRequest.messageId, row.id))
          .get();
        const run = request
          ? db
              .select({ chatId: agentRun.chatId })
              .from(agentRun)
              .where(eq(agentRun.id, request.runId))
              .get()
          : undefined;
        const senderSide =
          (run
            ? participants.find((participant) => participant.entryChatId === run.chatId)?.side
            : undefined) ??
          participants.find(
            (participant) =>
              participant.endpointKind === "agent" &&
              participant.endpointProfileId === row.senderId,
          )?.side;
        if (senderSide) targetSide = senderSide === "initiator" ? "target" : "initiator";
      }
      if (!targetSide) continue;
      const target = participants.find((participant) => participant.side === targetSide);
      if (!target) continue;
      const targetProfileId =
        (target.endpointKind === "agent"
          ? target.endpointProfileId
          : readCrewLeadId(target.entryChatId)) ?? null;
      deliveries.push({
        messageId: row.id,
        targetSide,
        status: "recorded",
        attempts: 0,
        targetProfileId,
        targetName: targetProfileId
          ? profileName(targetProfileId)
          : target.endpointKind === "crew"
            ? (rowChat(target.entryChatId)?.title ?? "Crew")
            : null,
        lastError: null,
        runId: null,
        runStatus: null,
        runError: null,
        nextAttemptAt: null,
        updatedAt: row.createdAt.toISOString(),
      });
    }
  }
  return {
    projectId,
    chatId: collab.id,
    kind: collab.collabKind ?? "agent",
    title: collab.title ?? "协作",
    participants,
    deliveries,
  };
}

/** 列出某 Project 的系统事件；Human 或同 Project Agent 可读。 */
export function listSystemEvents(
  projectId: string,
  ctx: ProjectContext,
  options: { status?: "open" | "acknowledged" | "resolved"; limit?: number } = {},
): SystemEvent[] {
  assertProjectAccess(ctx, projectId);
  const owner = rowProject(projectId);
  if (!owner) throw new CollabError("not_found", "Project 不存在");
  const rows = db
    .select()
    .from(systemCollabEvent)
    .where(
      and(
        eq(systemCollabEvent.projectId, projectId),
        options.status ? eq(systemCollabEvent.status, options.status) : undefined,
      ),
    )
    .orderBy(desc(systemCollabEvent.lastSeenAt), desc(systemCollabEvent.id))
    .limit(Math.min(options.limit ?? 50, 200))
    .all();
  return rows.map((row: typeof systemCollabEvent.$inferSelect) => {
    const wake = db
      .select()
      .from(systemCollabWake)
      .where(eq(systemCollabWake.eventId, row.id))
      .orderBy(desc(systemCollabWake.updatedAt), desc(systemCollabWake.createdAt))
      .get();
    const delivery: SystemEventDelivery | null = wake
      ? {
          state: wake.state,
          reason: wake.reason,
          attempts: wake.attempts,
          messageId: wake.messageId,
          lastError: wake.lastError,
          nextAttemptAt: wake.nextAttemptAt.toISOString(),
          updatedAt: wake.updatedAt.toISOString(),
        }
      : null;
    return {
      id: row.id,
      projectId: row.projectId,
      collabChatId: row.collabChatId,
      category: row.category,
      scopeKey: row.scopeKey,
      status: row.status,
      impact: row.impact,
      summary: row.summary,
      detail: row.detail,
      refs: row.refs,
      firstSeenAt: row.firstSeenAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      delivery,
    };
  });
}

setWakeDeliveryHandler((projectId, now) => deliverPendingCollab(projectId, now));
