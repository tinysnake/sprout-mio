import { and, asc, eq, isNull, lte, ne, sql } from "drizzle-orm";
import {
  CHAT_MESSAGE_PAGE_SIZE,
  type ChatDetail,
  type ChatThread,
  type MessageWindow,
} from "../contracts/chat";
import type { CreateThreadInput, ReadChatInput, SendThreadBackInput } from "../contracts/chat";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import {
  agentInstance,
  agentProfile,
  agentRun,
  agentRunInput,
  chat,
  chatMember,
  chatThread,
  chatThreadHandoff,
  message,
  projectMember,
} from "../db/schema";
import { assertProjectAccess, type ProjectContext } from "./access";
import { actorFromContext } from "./chat-actor";
import {
  ChatError,
  getChat,
  isEffectiveMember,
  readCrewLeadId,
  readMessagesInChat,
  sendMessage,
  toChat,
} from "./chat";
import { writeIdentity, type IdentityWriteHooks } from "./identity-write";
import {
  isPublicMessageSenderKind,
  publicThreadAnchor,
  visibleMessageCondition,
} from "./message-visibility";

export const THREAD_ARCHIVE_IDLE_DAYS = 7;
const THREAD_ARCHIVE_IDLE_MS = THREAD_ARCHIVE_IDLE_DAYS * 24 * 60 * 60 * 1000;

function toThread(row: typeof chatThread.$inferSelect, ctx?: ProjectContext): ChatThread {
  const anchorMessageId = publicThreadAnchor(row.parentChatId, row.anchorMessageId, ctx);
  return {
    parentChatId: row.parentChatId,
    ...(anchorMessageId ? { anchorMessageId } : {}),
    agentProfileId: row.agentProfileId,
    lastActivityAt: row.lastActivityAt.toISOString(),
  };
}

export function getThread(chatId: string, ctx?: ProjectContext): ChatThread {
  const row = db.select().from(chatThread).where(eq(chatThread.chatId, chatId)).get();
  if (!row) throw new ChatError("not_found", "话题不存在");
  return toThread(row, ctx);
}

function parentPrimaryAgent(parentChatId: string): string {
  const parent = db.select().from(chat).where(eq(chat.id, parentChatId)).get();
  if (!parent) throw new ChatError("not_found", "父会话不存在");
  if (parent.kind === "dm") {
    const instance = db
      .select({ agentProfileId: agentInstance.agentProfileId })
      .from(agentInstance)
      .where(eq(agentInstance.chatId, parent.id))
      .orderBy(asc(agentInstance.createdAt))
      .get();
    if (!instance) throw new ChatError("not_found", "DM 的 Agent 不存在");
    return instance.agentProfileId;
  }
  if (parent.kind === "crew") {
    const lead = readCrewLeadId(parent.id);
    if (!lead) throw new ChatError("conflict", "Crew 还没有 lead");
    return lead;
  }
  throw new ChatError("conflict", "只能从 DM 或 Crew 开启话题");
}

/** 从 DM 或 Crew 开启一个绑定当前主 Agent 的临时话题。 */
export function createThread(
  input: CreateThreadInput,
  ctx: ProjectContext,
  hooks: IdentityWriteHooks = {},
): ChatDetail {
  const parent = getChat(input.parentChatId, ctx);
  if (parent.kind !== "dm" && parent.kind !== "crew")
    throw new ChatError("conflict", "只能从 DM 或 Crew 开启话题");
  const actor = actorFromContext(ctx);
  if (!isEffectiveMember(actor, parent)) throw new ChatError("forbidden", "不是父会话成员");
  const agentProfileId = parentPrimaryAgent(parent.id);
  const parentAgent = db
    .select({ chatSideEnabled: agentProfile.chatSideEnabled, purpose: agentProfile.purpose })
    .from(agentProfile)
    .where(eq(agentProfile.id, agentProfileId))
    .get();
  if (parentAgent?.chatSideEnabled && parentAgent.purpose !== "assistant")
    throw new ChatError("conflict", "小助手不支持子话题");
  const member = db
    .select({ agentProfileId: projectMember.agentProfileId })
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, parent.projectId),
        eq(projectMember.agentProfileId, agentProfileId),
      ),
    )
    .get();
  if (!member) throw new ChatError("conflict", "父会话绑定的 Agent 已不在 Project");
  const anchor = input.anchorMessageId
    ? db
        .select()
        .from(message)
        .where(
          and(
            eq(message.id, input.anchorMessageId),
            eq(message.chatId, parent.id),
            eq(message.historyRevision, parent.historyRevision ?? 0),
            ne(message.senderKind, "assistant_work_input"),
            visibleMessageCondition(parent.id, parent.projectId, ctx),
          ),
        )
        .get()
    : undefined;
  if (input.anchorMessageId && (!anchor || !isPublicMessageSenderKind(anchor.senderKind)))
    throw new ChatError("not_found", "锚点消息不存在");
  const chatId = newId(ID_PREFIXES.chat);
  const instanceId = newId(ID_PREFIXES.instance);
  const now = new Date();
  const created = sqlite
    .transaction(() =>
      writeIdentity(
        ctx,
        {
          event: "chat.created",
          message: "话题已创建",
          projectId: parent.projectId,
          chatId,
          instanceId,
        },
        () => {
          const row = db
            .insert(chat)
            .values({
              id: chatId,
              projectId: parent.projectId,
              kind: "thread",
              createdBy: ctx.userId,
              ownerKind: "human",
              ownerId: ctx.userId,
              createdAt: now,
              updatedAt: now,
            })
            .returning()
            .get();
          db.insert(chatMember)
            .values([
              { chatId, memberKind: "human", memberId: ctx.userId },
              { chatId, memberKind: "agent", memberId: agentProfileId },
            ])
            .run();
          const instance = db
            .insert(agentInstance)
            .values({ id: instanceId, agentProfileId, chatId, projectId: parent.projectId })
            .returning()
            .get();
          db.insert(chatThread)
            .values({
              chatId,
              projectId: parent.projectId,
              parentChatId: parent.id,
              ...(anchor ? { anchorMessageId: anchor.id } : {}),
              agentProfileId,
              lastActivityAt: now,
              createdAt: now,
            })
            .run();
          return {
            instance: {
              ...instance,
              createdAt: instance.createdAt.toISOString(),
              updatedAt: instance.updatedAt.toISOString(),
            },
            row,
          };
        },
        hooks,
      ),
    )
    .immediate();
  if (input.body) {
    sendMessage(
      chatId,
      {
        senderKind: ctx.agent ? "agent" : "human",
        senderId: ctx.agent ? ctx.agent.agentProfileId : ctx.userId,
        body: input.body,
      },
      ctx,
    );
  }
  return { chat: toChat(created.row, ctx), instance: created.instance };
}

/** 把一段结论发回父会话。重复 requestId 返回既有消息，不重复写入。 */
export function sendThreadBack(
  input: SendThreadBackInput,
  ctx: ProjectContext,
): { messageId: string; targetChatId: string; threadChatId: string } {
  const current = getChat(input.chatId, ctx);
  if (current.kind !== "thread") throw new ChatError("conflict", "只有话题可以发回父会话");
  const thread = db.select().from(chatThread).where(eq(chatThread.chatId, current.id)).get();
  if (!thread) throw new ChatError("not_found", "话题不存在");
  const agent = ctx.agent;
  if (!agent) throw new ChatError("forbidden", "只有话题绑定的 Agent 可以发回");
  if (agent.agentProfileId !== thread.agentProfileId)
    throw new ChatError("forbidden", "只有话题绑定的 Agent 可以发回");
  const actor = actorFromContext(ctx);
  if (!isEffectiveMember(actor, current)) throw new ChatError("forbidden", "不是话题成员");
  const parentRow = db.select().from(chat).where(eq(chat.id, thread.parentChatId)).get();
  if (!parentRow) throw new ChatError("not_found", "父会话不存在");
  if (parentRow.projectId !== current.projectId) throw new ChatError("not_found", "父会话不存在");
  if (!isEffectiveMember(actor, parentRow)) throw new ChatError("forbidden", "不是父会话成员");
  const requestId = input.requestId ?? newId(ID_PREFIXES.request);
  const result = sqlite
    .transaction(() => {
      const existing = db
        .select()
        .from(chatThreadHandoff)
        .where(
          and(
            eq(chatThreadHandoff.threadChatId, current.id),
            eq(chatThreadHandoff.requestId, requestId),
          ),
        )
        .get();
      if (existing)
        return {
          messageId: existing.messageId,
          targetChatId: existing.targetChatId,
          threadChatId: current.id,
        };
      const sent = sendMessage(
        thread.parentChatId,
        {
          senderKind: "agent",
          senderId: agent.agentProfileId,
          body: `${input.body}\n\n来自话题：/projects/${current.projectId}/chats/${current.id}`,
        },
        ctx,
        {},
        [],
        { wake: input.wake === true, allowAgentCrossChat: true },
      );
      db.insert(chatThreadHandoff)
        .values({
          id: newId(ID_PREFIXES.threadHandoff),
          threadChatId: current.id,
          targetChatId: thread.parentChatId,
          messageId: sent.id,
          requestId,
          createdBy: agent.agentProfileId,
        })
        .run();
      const sentAt = new Date(sent.createdAt);
      db.update(chatThread)
        .set({ lastActivityAt: sentAt })
        .where(eq(chatThread.chatId, current.id))
        .run();
      db.update(chat)
        .set({ archivedAt: null, updatedAt: sentAt })
        .where(eq(chat.id, current.id))
        .run();
      return { messageId: sent.id, targetChatId: thread.parentChatId, threadChatId: current.id };
    })
    .immediate();
  return result;
}

/** 跨会话只读：当前 Project 内当前 Human 可读的 DM/Crew/Thread（含归档）。 */
export function readChat(input: ReadChatInput, ctx: ProjectContext): MessageWindow {
  const row = db.select().from(chat).where(eq(chat.id, input.chatId)).get();
  if (!row) throw new ChatError("not_found", "对话不存在");
  assertProjectAccess(ctx, row.projectId);
  if (row.kind === "delegation") throw new ChatError("not_found", "对话不存在");
  const limit = Math.min(input.limit ?? CHAT_MESSAGE_PAGE_SIZE, 100);
  let anchorCursor: string | undefined;
  if (input.anchorMessageId) {
    const found = db
      .select({ createdAt: message.createdAt, rowId: sql<number>`${message}.rowid` })
      .from(message)
      .where(
        and(
          eq(message.id, input.anchorMessageId),
          eq(message.chatId, row.id),
          eq(message.historyRevision, row.historyRevision),
          ne(message.senderKind, "assistant_work_input"),
          visibleMessageCondition(row.id, row.projectId, ctx),
        ),
      )
      .get();
    if (!found) throw new ChatError("not_found", "消息不存在");
    anchorCursor = `${Math.floor(found.createdAt.getTime() / 1000)}:${found.rowId}`;
  }
  const page = readMessagesInChat(
    {
      id: row.id,
      projectId: row.projectId,
      kind: row.kind,
      title: row.title ?? undefined,
      crewEpoch: row.governanceRevision,
      owner: { kind: row.ownerKind, id: row.ownerId },
      governanceRevision: row.governanceRevision,
      historyRevision: row.historyRevision,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    },
    row.id,
    ctx,
    { before: input.before, after: input.after, anchor: anchorCursor, limit },
  );
  return {
    messages: page.messages,
    historyRevision: row.historyRevision ?? 0,
    tailCursor: page.tail ?? input.after ?? input.before ?? anchorCursor ?? null,
    olderCursor: page.head,
    hasOlder: page.hasOlder,
    hasNewer: page.hasNewer,
  };
}

/** 归档连续 7 天无活动、且没有待处理输入或活跃 run 的话题。 */
export function sweepThreads(now = new Date()): number {
  const cutoff = new Date(now.getTime() - THREAD_ARCHIVE_IDLE_MS);
  const candidates = db
    .select({ chatId: chatThread.chatId })
    .from(chatThread)
    .innerJoin(chat, eq(chat.id, chatThread.chatId))
    .where(and(isNull(chat.archivedAt), lte(chatThread.lastActivityAt, cutoff)))
    .all();
  let archived = 0;
  for (const candidate of candidates) {
    const blocked = sqlite
      .transaction(() => {
        const pending = db
          .select({ runId: agentRunInput.runId })
          .from(agentRunInput)
          .innerJoin(agentRun, eq(agentRun.id, agentRunInput.runId))
          .where(
            and(eq(agentRun.chatId, candidate.chatId), eq(agentRunInput.disposition, "pending")),
          )
          .get();
        if (pending) return true;
        const active = db
          .select({ id: agentRun.id })
          .from(agentRun)
          .where(
            and(
              eq(agentRun.chatId, candidate.chatId),
              sql`${agentRun.status} in ('queued', 'running')`,
            ),
          )
          .get();
        if (active) return true;
        db.update(chat)
          .set({ archivedAt: now })
          .where(and(eq(chat.id, candidate.chatId), isNull(chat.archivedAt)))
          .run();
        return false;
      })
      .immediate();
    if (!blocked) archived += 1;
  }
  return archived;
}

export function nextThreadArchiveDueAt(): Date | undefined {
  const row = db
    .select({ at: chatThread.lastActivityAt })
    .from(chatThread)
    .innerJoin(chat, eq(chat.id, chatThread.chatId))
    .where(isNull(chat.archivedAt))
    .orderBy(asc(chatThread.lastActivityAt))
    .get();
  if (!row) return undefined;
  return new Date(row.at.getTime() + THREAD_ARCHIVE_IDLE_MS);
}
