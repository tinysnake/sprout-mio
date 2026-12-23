import { and, eq } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import {
  agentInstance,
  assistantBrain,
  assistantBrainResult,
  assistantBrainTask,
  chat,
  message,
} from "../db/schema";
import { attachMessageToRun } from "./agent-run";
import { getChat } from "./chat";

function wakeBody(
  kind: "completed" | "failed",
  task: typeof assistantBrainTask.$inferSelect,
  resultId?: string,
): string {
  if (kind === "completed") {
    return [
      `[大脑任务完成 · 内部唤醒]`,
      `任务 #${task.sequence} 已产出待投递结果（resultId=${resultId}）。`,
      "这是给你的内部通知，不是 Human 消息，也不是可直接展示的成品。请用 sprout_assistant_brain 的 status/claim 查看结果，并按当前对话顺序决定如何自然、简短地告诉用户；不要暴露内部 ID、工具字段或推理过程。",
    ].join("\n");
  }
  const code = task.errorCode ?? "brain_failed";
  const reason = task.errorMessage ?? "未提供详细原因";
  return [
    `[大脑任务失败 · 内部唤醒]`,
    `任务 #${task.sequence} 最终失败（${code}：${reason}）。`,
    "这是给你的内部通知，不是 Human 消息。请向用户明确说明这次没有得到结论及已知原因，不要假装成功或编造结果；需要时可提出下一步建议或重新派发。",
  ].join("\n");
}

/**
 * 为一个助理 DM 的已完成 pending 结果 / 最终失败任务补发内部唤醒消息。
 * 唤醒消息是隐藏的内部输入：不进入公开历史/未读数，只通过真实 assistant run 机制叫醒前台。
 */
export function wakeAssistantBrainForegroundForChat(
  assistantChatId: string,
  now = new Date(),
): string[] {
  const current = db.select().from(chat).where(eq(chat.id, assistantChatId)).get();
  if (
    !current ||
    current.kind !== "dm" ||
    current.archivedAt ||
    current.ownerKind !== "human"
  ) {
    return [];
  }
  const brain = db
    .select()
    .from(assistantBrain)
    .where(eq(assistantBrain.assistantChatId, assistantChatId))
    .get();
  if (!brain) return [];
  const tasks = db
    .select()
    .from(assistantBrainTask)
    .where(
      and(
        eq(assistantBrainTask.brainId, brain.id),
      ),
    )
    .orderBy(assistantBrainTask.sequence)
    .all();
  const ctx = { userId: current.ownerId, requestId: `assistant-brain-wake:${newId(ID_PREFIXES.message)}` };
  const created: string[] = [];
  for (const task of tasks) {
    if (task.status !== "completed" && task.status !== "failed") continue;
    let resultId: string | undefined;
    if (task.status === "completed") {
      const result = db
        .select()
        .from(assistantBrainResult)
        .where(eq(assistantBrainResult.taskId, task.id))
        .get();
      if (!result || result.deliveryStatus !== "pending") continue;
      resultId = result.id;
    }
    const existing = sqlite
      .prepare(
        `select id from message where chat_id = ? and sender_kind = 'assistant_brain_wake' and sender_id = ?`,
      )
      .get(assistantChatId, task.id) as { id: string } | undefined;
    if (existing) continue;
    const instance = db
      .select()
      .from(agentInstance)
      .where(
        and(
          eq(agentInstance.chatId, assistantChatId),
          eq(agentInstance.projectId, brain.projectId),
          eq(agentInstance.agentProfileId, brain.agentProfileId),
        ),
      )
      .get();
    if (!instance) continue;
    const chatForRun = getChat(assistantChatId, ctx);
    const messageId = newId(ID_PREFIXES.message);
    const inserted = sqlite
      .transaction(() => {
        const row = db
          .insert(message)
          .values({
            id: messageId,
            chatId: assistantChatId,
            senderKind: "assistant_brain_wake",
            senderId: task.id,
            body: wakeBody(task.status, task, resultId),
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: message.id })
          .get();
        if (!row) return null;
        attachMessageToRun({ id: messageId }, chatForRun, instance, ctx);
        return row.id;
      })
      .immediate();
    if (!inserted) continue;
    created.push(messageId);
  }
  return created;
}

/** 调度器 tick 的补偿入口：重试/恢复/预先失败等路径未即时唤醒时，在这里补齐。 */
export function reconcileAssistantBrainForegroundWakes(now = new Date()): string[] {
  const rows = sqlite
    .prepare(
      `select distinct b.assistant_chat_id as chatId
         from assistant_brain b
         join assistant_brain_task t on t.brain_id = b.id
        where (
          t.status = 'failed'
          or (
            t.status = 'completed'
            and exists (
              select 1 from assistant_brain_result r
               where r.task_id = t.id and r.delivery_status = 'pending'
            )
          )
        )
        and not exists (
          select 1 from message m
           where m.chat_id = b.assistant_chat_id
             and m.sender_kind = 'assistant_brain_wake'
             and m.sender_id = t.id
        )`,
    )
    .all() as { chatId: string }[];
  const created: string[] = [];
  for (const row of rows) {
    created.push(...wakeAssistantBrainForegroundForChat(row.chatId, now));
  }
  return created;
}
