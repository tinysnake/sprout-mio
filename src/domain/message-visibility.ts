import { and, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import { db } from "../db";
import { chat, chatEffectiveMember, delegation, message } from "../db/schema";
import { assertProjectAccess, readRunScope, type ProjectContext } from "./access";
import { currentHistoryRevision } from "./chat-history";

type MessageSenderKind = (typeof message.$inferSelect)["senderKind"];

/** 隐藏内部消息的发送者类型：只在受控宿主/调度器内部投递，不属于公开对话或可引用消息。 */
const HIDDEN_MESSAGE_SENDER_KINDS = new Set<MessageSenderKind>([
  "assistant_work_input",
  "crew_resource_event",
]);

/** chat-read 的手写 SQL 复用同一份隐藏集合。 */
export const HIDDEN_MESSAGE_SENDER_KINDS_SQL = [...HIDDEN_MESSAGE_SENDER_KINDS]
  .map((kind) => `'${kind}'`)
  .join(", ");

export function isPublicMessageSenderKind(kind: MessageSenderKind): boolean {
  return !HIDDEN_MESSAGE_SENDER_KINDS.has(kind);
}

export function isHiddenMessageSenderKind(kind: MessageSenderKind): boolean {
  return HIDDEN_MESSAGE_SENDER_KINDS.has(kind);
}

/** 公开读路径共享的 senderKind 条件：隐藏的内部消息不进入对话或可引用投影。 */
export function publicMessageKindCondition() {
  return notInArray(message.senderKind, [...HIDDEN_MESSAGE_SENDER_KINDS]);
}

/** Shared visibility test used for delegated message filtering across read paths. */
export function isVisibleChatRow(
  row: typeof chat.$inferSelect,
  projectId: string,
  ctx: ProjectContext,
): boolean {
  if (row.projectId !== projectId || row.archivedAt) return false;
  try {
    assertProjectAccess(ctx, projectId);
    if (ctx.agent) {
      const scope = readRunScope(ctx.agent.runId);
      if (
        !scope ||
        scope.projectId !== row.projectId ||
        scope.chatId !== row.id ||
        scope.instanceId !== ctx.agent.instanceId ||
        scope.agentProfileId !== ctx.agent.agentProfileId
      )
        return false;
      const member = db
        .select({ memberId: chatEffectiveMember.memberId })
        .from(chatEffectiveMember)
        .where(
          and(
            eq(chatEffectiveMember.chatId, row.id),
            eq(chatEffectiveMember.projectId, row.projectId),
            eq(chatEffectiveMember.memberKind, "agent"),
            eq(chatEffectiveMember.memberId, scope.agentProfileId),
          ),
        )
        .get();
      if (!member) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function optionalVisibleChatRow(chatId: string, projectId: string, ctx: ProjectContext) {
  const row = db.select().from(chat).where(eq(chat.id, chatId)).get();
  return row && isVisibleChatRow(row, projectId, ctx) ? row : null;
}

export function visibleTaskReferenceIds(
  records: readonly Pick<typeof message.$inferSelect, "chatId" | "taskReferenceMessageId">[],
  projectId: string,
  ctx: ProjectContext,
): Set<string> {
  const byChat = new Map<string, Set<string>>();
  for (const { chatId, taskReferenceMessageId } of records) {
    if (!taskReferenceMessageId) continue;
    const ids = byChat.get(chatId) ?? new Set<string>();
    ids.add(taskReferenceMessageId);
    byChat.set(chatId, ids);
  }
  const visible = new Set<string>();
  for (const [chatId, ids] of byChat) {
    if (!optionalVisibleChatRow(chatId, projectId, ctx)) continue;
    const references = db
      .select({ id: message.id, senderKind: message.senderKind })
      .from(message)
      .where(
        and(
          eq(message.chatId, chatId),
          eq(message.historyRevision, currentHistoryRevision(chatId)),
          inArray(message.id, [...ids]),
          visibleMessageCondition(chatId, projectId, ctx),
        ),
      )
      .all();
    for (const reference of references) {
      if (isPublicMessageSenderKind(reference.senderKind)) visible.add(reference.id);
    }
  }
  return visible;
}

/**
 * Delegation completion messages are visible only when the delegation belongs to the
 * current Project, is attached to this Chat, and both ends are readable by the caller.
 * A positive allow-list keeps corrupt or cross-Project references from leaking.
 */
export function visibleDelegationIdsForChat(
  chatId: string,
  projectId: string,
  ctx: ProjectContext,
): string[] {
  const rows = db
    .select()
    .from(delegation)
    .where(and(eq(delegation.projectId, projectId), eq(delegation.parentCrewChatId, chatId)))
    .all() as (typeof delegation.$inferSelect)[];
  const cache = new Map<string, boolean>();
  const visible = (id: string) => {
    let value = cache.get(id);
    if (value === undefined) {
      value = optionalVisibleChatRow(id, projectId, ctx) !== null;
      cache.set(id, value);
    }
    return value;
  };
  return rows
    .filter(
      (row) =>
        row.projectId === projectId &&
        row.parentCrewChatId === chatId &&
        visible(row.parentCrewChatId) &&
        visible(row.childChatId),
    )
    .map((row) => row.id);
}

export function visibleMessageCondition(chatId: string, projectId: string, ctx: ProjectContext) {
  const ids = visibleDelegationIdsForChat(chatId, projectId, ctx);
  if (ids.length === 0) return ne(message.senderKind, "delegation_event");
  return or(
    ne(message.senderKind, "delegation_event"),
    and(eq(message.delegationId, message.senderId), inArray(message.senderId, ids)),
  )!;
}

function structurallyVisibleDelegationMessage(
  anchor: typeof message.$inferSelect,
  parentChatId: string,
  parentProjectId: string,
): boolean {
  if (
    anchor.senderKind !== "delegation_event" ||
    !anchor.delegationId ||
    anchor.delegationId !== anchor.senderId
  )
    return false;
  const row = db.select().from(delegation).where(eq(delegation.id, anchor.delegationId)).get();
  if (!row || row.projectId !== parentProjectId || row.parentCrewChatId !== parentChatId)
    return false;
  const child = db.select().from(chat).where(eq(chat.id, row.childChatId)).get();
  return !!child && child.projectId === parentProjectId && !child.archivedAt;
}

export function publicThreadAnchor(
  parentChatId: string,
  anchorMessageId: string | null,
  ctx?: ProjectContext,
): string | undefined {
  if (!anchorMessageId) return undefined;
  const parent = db.select().from(chat).where(eq(chat.id, parentChatId)).get();
  if (!parent) return undefined;
  if (ctx) {
    const anchor = db
      .select({ senderKind: message.senderKind })
      .from(message)
      .where(
        and(
          eq(message.id, anchorMessageId),
          eq(message.chatId, parentChatId),
          eq(message.historyRevision, parent.historyRevision),
          visibleMessageCondition(parentChatId, parent.projectId, ctx),
        ),
      )
      .get();
    return anchor && isPublicMessageSenderKind(anchor.senderKind) ? anchorMessageId : undefined;
  }
  if (parent.archivedAt) return undefined;
  const anchor = db
    .select()
    .from(message)
    .where(
      and(
        eq(message.id, anchorMessageId),
        eq(message.chatId, parentChatId),
        eq(message.historyRevision, parent.historyRevision),
      ),
    )
    .get();
  if (!anchor || !isPublicMessageSenderKind(anchor.senderKind)) return undefined;
  if (
    anchor.senderKind === "delegation_event" &&
    !structurallyVisibleDelegationMessage(anchor, parentChatId, parent.projectId)
  )
    return undefined;
  return anchorMessageId;
}
