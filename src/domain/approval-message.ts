import { and, eq } from "drizzle-orm";
import type { ApprovalCardMessageRef } from "../contracts/approval-card";
import { db } from "../db";
import { approvalCard } from "../db/schema";

/** Chat 时间线条目只携带打开卡片与展示状态所需的摘要，完整表单仍从卡片详情读取。 */
export function approvalMessageRef(anchorMessageId: string): ApprovalCardMessageRef | undefined {
  const row = db
    .select({
      id: approvalCard.id,
      kind: approvalCard.kind,
      status: approvalCard.status,
      title: approvalCard.title,
      latestAnswerRevision: approvalCard.latestAnswerRevision,
      deadlineAt: approvalCard.deadlineAt,
      resolvedAt: approvalCard.resolvedAt,
    })
    .from(approvalCard)
    .where(eq(approvalCard.anchorMessageId, anchorMessageId))
    .get();
  if (!row) return undefined;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    latestAnswerRevision: row.latestAnswerRevision,
    deadlineAt: row.deadlineAt?.toISOString() ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
  };
}

export function approvalRefForCard(
  cardId: string,
): { anchorMessageId: string; chatId: string; projectId: string } | undefined {
  return db
    .select({
      anchorMessageId: approvalCard.anchorMessageId,
      chatId: approvalCard.chatId,
      projectId: approvalCard.projectId,
    })
    .from(approvalCard)
    .where(eq(approvalCard.id, cardId))
    .get();
}

export function approvalAnchorMessageIdForCard(cardId: string): string | undefined {
  return approvalRefForCard(cardId)?.anchorMessageId;
}

export function approvalCardIdForChatMessage(messageId: string): string | undefined {
  return db
    .select({ id: approvalCard.id })
    .from(approvalCard)
    .where(and(eq(approvalCard.anchorMessageId, messageId)))
    .get()?.id;
}
