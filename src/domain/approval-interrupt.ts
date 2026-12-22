import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { approvalCard, approvalDelivery, approvalEditSession } from "../db/schema";
import { publishProjectChange } from "./change-feed";
import { newId, ID_PREFIXES } from "../contracts/ids";

/**
 * 新输入挂入一条正在等待首答的阻塞 run 时结束等待。
 * 这是唯一由 agent-run 事务直接调用的 hook，不反向 import approval-card，避免循环依赖。
 */
export function interruptApprovalCardsForRunInput(
  runId: string,
  messageId: string | null,
  now: Date = new Date(),
): number {
  const rows = db
    .select()
    .from(approvalCard)
    .where(
      and(
        eq(approvalCard.authorRunId, runId),
        eq(approvalCard.kind, "blocking"),
        eq(approvalCard.status, "waiting"),
      ),
    )
    .all();
  if (rows.length === 0) return 0;
  const stopped = messageId === null;
  const reason = stopped ? "工作已停止，阻塞等待已打断" : "收到新消息，阻塞等待已打断";
  const iso = now.toISOString();
  for (const card of rows) {
    const outcome = {
      resolution: "interrupted",
      status: "interrupted",
      answerRevision: 0,
      answers: null,
      timeoutMessage: null,
      cancelReason: null,
      interruptedReason: reason,
      resolvedAt: iso,
    } as const;
    db.update(approvalCard)
      .set({
        status: "interrupted",
        resolution: "interrupted",
        resolvedAt: now,
        archiveAt: new Date(now.getTime() + 5 * 60 * 1000),
        interruptedReason: reason,
        interruptedByMessageId: messageId,
        hiddenFromDashboard: true,
        stateRevision: card.stateRevision + 1,
        updatedAt: now,
      })
      .where(and(eq(approvalCard.id, card.id), eq(approvalCard.status, "waiting")))
      .run();
    const delivery = db
      .select()
      .from(approvalDelivery)
      .where(
        and(eq(approvalDelivery.cardId, card.id), eq(approvalDelivery.kind, "blocking_outcome")),
      )
      .get();
    if (delivery) {
      db.update(approvalDelivery)
        .set({
          outcome,
          fallbackWake: false,
          state: stopped ? "attention" : delivery.state === "claimed" ? "claimed" : "pending",
          ...(stopped ? { reason: "agent_stopped", claimRunId: null, claimExpiresAt: null } : {}),
          nextAttemptAt: null,
          updatedAt: now,
        })
        .where(eq(approvalDelivery.id, delivery.id))
        .run();
    } else {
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
          outcome,
          state: stopped ? "attention" : "pending",
          reason: stopped ? "agent_stopped" : null,
          fallbackWake: false,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    publishProjectChange(card.projectId, card.chatId);
  }
  return rows.length;
}

export function stopApprovalCardsForRun(runId: string, now: Date = new Date()): void {
  interruptApprovalCardsForRunInput(runId, null, now);
  const cards = db.select().from(approvalCard).where(eq(approvalCard.authorRunId, runId)).all();
  for (const card of cards) {
    if (card.status === "answered" && !card.archivedAt) {
      db.update(approvalEditSession)
        .set({ state: "ended", endedAt: now, endReason: "archived" })
        .where(
          and(eq(approvalEditSession.cardId, card.id), eq(approvalEditSession.state, "active")),
        )
        .run();
      db.update(approvalCard)
        .set({
          status: "archived",
          archivedAt: now,
          archiveAt: null,
          stateRevision: sql`${approvalCard.stateRevision} + 1`,
          updatedAt: now,
        })
        .where(eq(approvalCard.id, card.id))
        .run();
      publishProjectChange(card.projectId, card.chatId);
    }
    db.update(approvalDelivery)
      .set({
        state: "attention",
        reason: "agent_stopped",
        claimRunId: null,
        claimExpiresAt: null,
        nextAttemptAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(approvalDelivery.cardId, card.id),
          inArray(approvalDelivery.state, ["pending", "claimed"]),
          isNull(approvalDelivery.deliveredAt),
        ),
      )
      .run();
  }
}
