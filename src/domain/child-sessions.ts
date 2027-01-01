import { and, desc, eq } from "drizzle-orm";
import type { ChildSessionTopicCard, ChildSessionsRail } from "../contracts/child-sessions";
import { emptyDelegationRail } from "../contracts/child-sessions";
import { db } from "../db";
import { chat, chatThread, message } from "../db/schema";
import type { ProjectContext } from "./access";
import { getChat } from "./chat";
import { listCollabEntries } from "./collab";
import {
  isPublicMessageSenderKind,
  publicMessageKindCondition,
  visibleMessageCondition,
} from "./message-visibility";
import { listCrewDelegationRail } from "./crew-delegation-rail";
import { DelegationError } from "./delegation";

/** 当前会话右栏：只列直接话题（DM/Crew）与直接委派（Crew/委派）。 */
export function listChildSessions(
  input: { projectId: string; chatId: string },
  ctx: ProjectContext,
): ChildSessionsRail {
  const current = getChat(input.chatId, ctx);
  if (current.projectId !== input.projectId) throw new DelegationError("not_found", "会话不存在");
  const topics: ChildSessionTopicCard[] =
    current.kind === "dm" || current.kind === "crew"
      ? db
          .select({
            chatId: chatThread.chatId,
            title: chat.title,
            updatedAt: chat.updatedAt,
            archivedAt: chat.archivedAt,
            lastActivityAt: chatThread.lastActivityAt,
            anchorMessageId: chatThread.anchorMessageId,
            anchorBody: message.body,
            anchorSenderKind: message.senderKind,
          })
          .from(chatThread)
          .innerJoin(chat, eq(chat.id, chatThread.chatId))
          .leftJoin(
            message,
            and(
              eq(message.id, chatThread.anchorMessageId),
              eq(message.chatId, chatThread.parentChatId),
              publicMessageKindCondition(),
              visibleMessageCondition(current.id, current.projectId, ctx),
            ),
          )
          .where(
            and(
              eq(chatThread.parentChatId, current.id),
              eq(chatThread.projectId, current.projectId),
            ),
          )
          .orderBy(desc(chat.updatedAt), desc(chatThread.chatId))
          .all()
          .map(
            (row: {
              chatId: string;
              title: string | null;
              updatedAt: Date;
              archivedAt: Date | null;
              lastActivityAt: Date;
              anchorMessageId: string | null;
              anchorBody: string | null;
              anchorSenderKind: (typeof message.$inferSelect)["senderKind"] | null;
            }) => ({
              chatId: row.chatId,
              title: row.title ?? "话题",
              updatedAt: row.updatedAt.toISOString(),
              lastActivityAt: row.lastActivityAt.toISOString(),
              archivedAt: row.archivedAt?.toISOString() ?? null,
              anchorMessageId:
                row.anchorSenderKind && isPublicMessageSenderKind(row.anchorSenderKind)
                  ? row.anchorMessageId
                  : null,
              anchorPreview:
                row.anchorSenderKind &&
                isPublicMessageSenderKind(row.anchorSenderKind) &&
                row.anchorBody
                  ? row.anchorBody.replace(/\s+/g, " ").trim().slice(0, 120)
                  : null,
            }),
          )
      : [];
  const delegations =
    current.kind === "crew" || current.kind === "delegation"
      ? listCrewDelegationRail({ projectId: current.projectId, crewChatId: current.id }, ctx)
      : emptyDelegationRail();
  const collabs =
    current.kind === "dm" || current.kind === "crew"
      ? listCollabEntries(current.projectId, current.id, ctx)
      : [];
  return { topics, delegations, collabs };
}
