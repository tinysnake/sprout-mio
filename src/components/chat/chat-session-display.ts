import { chatDisplayTitle } from "../../contracts/chat";
import type { Chat, ChatKind, ChatSession } from "../../contracts/chat";
import type { ChatInfoView } from "../../contracts/info-hub";

export const CHAT_KIND_LABELS: Record<ChatKind, string> = {
  dm: "DM",
  crew: "Crew",
  delegation: "Delegation",
  thread: "话题",
  collab: "协作",
};

/** 参与分身名：Crew 用实例快照，DM 用成员视图里的 Agent 展示名。 */
export function sessionAgentNames(session: ChatSession, info?: ChatInfoView): string[] {
  if (session.kind !== "dm") return session.instances.map((instance) => instance.profileName);
  if (!info) return [];
  return info.members
    .filter((member) => member.memberKind === "agent")
    .map((member) => member.displayName);
}

/** 列表、标题栏与详情共用 `chatDisplayTitle`，不各自维护回落链。 */
export function sessionDisplayTitle(session: ChatSession, info?: ChatInfoView): string {
  return chatDisplayTitle(session.chat, sessionAgentNames(session, info));
}

export function sessionSubtitle(session: ChatSession): string {
  if (session.kind === "dm") return "DM";
  if (session.kind === "collab")
    return session.chat.collabKind === "system" ? "系统事件协作 · Project Lead" : "协作";
  return "Crew";
}

export function chatParentLink(chat: Chat): { chatId: string; label: string } | null {
  if (chat.kind === "thread" && chat.thread) {
    return { chatId: chat.thread.parentChatId, label: "返回主对话" };
  }
  if (chat.kind === "delegation" && chat.parentCrewChatId) {
    return {
      chatId: chat.parentCrewChatId,
      label: chat.parentChatKind === "delegation" ? "返回上级委派" : "返回 Crew 主对话",
    };
  }
  return null;
}

export function senderKey(kind: "human" | "agent" | "system_event", id: string): string {
  return `${kind}:${id}`;
}

/**
 * 消息发送者逐条按 senderId 解析；失败或缺失时退回通用名，不用某个 profile
 * 代表整个会话。历史发送者是否可判定由调用方先确认成员查询成功。
 */
export function sessionSenderNames(
  session: ChatSession,
  info: ChatInfoView | undefined,
  humanName: string,
): Map<string, string> {
  const names = new Map<string, string>();
  const members = info?.members ?? [];
  for (const member of members) {
    if (member.memberKind === "human") {
      names.set(senderKey("human", member.memberId), member.displayName || humanName || "你");
    } else {
      names.set(senderKey("agent", member.memberId), member.displayName || "Agent");
    }
  }
  if (session.kind !== "dm") {
    for (const instance of session.instances) {
      names.set(senderKey("agent", instance.agentProfileId), instance.profileName);
    }
  }
  return names;
}
