import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { message } from "../db/schema";

type MessageSenderKind = (typeof message.$inferSelect)["senderKind"];

/** 隐藏内部消息的发送者类型：只在受控宿主/调度器内部投递，不属于公开对话或可引用消息。 */
const HIDDEN_MESSAGE_SENDER_KINDS = new Set<MessageSenderKind>(["assistant_brain_wake"]);

export function isPublicMessageSenderKind(kind: MessageSenderKind): boolean {
  return !HIDDEN_MESSAGE_SENDER_KINDS.has(kind);
}

export function isHiddenMessageSenderKind(kind: MessageSenderKind): boolean {
  return HIDDEN_MESSAGE_SENDER_KINDS.has(kind);
}

export function publicThreadAnchor(
  parentChatId: string,
  anchorMessageId: string | null,
): string | undefined {
  if (!anchorMessageId) return undefined;
  const anchor = db
    .select({ senderKind: message.senderKind })
    .from(message)
    .where(and(eq(message.id, anchorMessageId), eq(message.chatId, parentChatId)))
    .get();
  return anchor && isPublicMessageSenderKind(anchor.senderKind) ? anchorMessageId : undefined;
}
