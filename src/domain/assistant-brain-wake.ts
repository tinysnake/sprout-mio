import { and, eq } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import {
  agentInstance,
  agentRun,
  assistantBrain,
  assistantBrainResult,
  assistantBrainTask,
  assistantBrainWake,
  message,
} from "../db/schema";
import { attachMessageToRun, reattachMessageToRun } from "./agent-run";
import { requireActiveAssistantDm } from "./assistant-brain";
import { getChat } from "./chat";

const MAX_WAKE_ATTEMPTS = 3;

function wakeBody(
  kind: "completed" | "failed",
  task: typeof assistantBrainTask.$inferSelect,
  resultId?: string,
): string {
  if (kind === "completed") {
    return [
      `[working-side 任务完成 · 内部唤醒]`,
      `任务 #${task.sequence} 已产出待投递结果（resultId=${resultId}）。`,
      "这是给你的内部通知，不是 Human 消息，也不是可直接展示的成品。请用 sprout_assistant_brain 的 status/claim 查看结果，并按当前对话顺序决定如何自然、简短地告诉用户；不要暴露内部 ID、工具字段或推理过程。",
    ].join("\n");
  }
  const code = task.errorCode ?? "brain_failed";
  const reason = task.errorMessage ?? "未提供详细原因";
  return [
    `[working-side 任务失败 · 内部唤醒]`,
    `任务 #${task.sequence} 最终失败（${code}：${reason}）。`,
    "这是给你的内部通知，不是 Human 消息。请向用户明确说明这次没有得到结论及已知原因，不要假装成功或编造结果；需要时可提出下一步建议或重新派发。",
  ].join("\n");
}

function resultNeedsWake(task: typeof assistantBrainTask.$inferSelect): {
  needed: boolean;
  held?: boolean;
  resultId?: string;
} {
  if (task.status === "failed") return { needed: true };
  if (task.status !== "completed") return { needed: false };
  const result = db
    .select()
    .from(assistantBrainResult)
    .where(eq(assistantBrainResult.taskId, task.id))
    .get();
  if (!result || result.deliveryStatus !== "pending") return { needed: false };
  if (result.kind === "question" && result.answeredByTaskId !== null) {
    return { needed: false };
  }
  if (result.deliveryClaimRunId) {
    const owner = db
      .select({ status: agentRun.status })
      .from(agentRun)
      .where(eq(agentRun.id, result.deliveryClaimRunId))
      .get();
    if (owner && (owner.status === "queued" || owner.status === "running")) {
      return { needed: true, held: true, resultId: result.id };
    }
  }
  return { needed: true, resultId: result.id };
}

function wakeTracking(taskId: string) {
  return db.select().from(assistantBrainWake).where(eq(assistantBrainWake.taskId, taskId)).get();
}

function setWakeTracking(
  taskId: string,
  state: "active" | "consumed" | "stopped" | "exhausted",
  attempts: number,
  now: Date,
): void {
  const safeAttempts = Math.max(1, Math.min(MAX_WAKE_ATTEMPTS, attempts));
  db.insert(assistantBrainWake)
    .values({
      taskId,
      state,
      attempts: safeAttempts,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: assistantBrainWake.taskId,
      set: { state, attempts: safeAttempts, updatedAt: now },
    })
    .run();
}

/**
 * 为一个仍有效的助理 DM 补发/恢复内部唤醒：已完成的 pending 结果与最终失败任务可唤醒。
 * 唤醒按实际 agent_run_input/run 终态判断恢复，隐藏消息不属于公开历史。
 */
export function wakeAssistantBrainChatSideForChat(
  assistantChatId: string,
  now = new Date(),
): string[] {
  if (!sqlite.inTransaction) {
    return sqlite
      .transaction(() => wakeAssistantBrainChatSideForChat(assistantChatId, now))
      .immediate();
  }
  let current: ReturnType<typeof requireActiveAssistantDm>["current"];
  let profileId: string;
  try {
    const active = requireActiveAssistantDm(assistantChatId);
    current = active.current;
    profileId = active.profile.id;
  } catch {
    return [];
  }
  if (current.archivedAt || current.kind !== "dm" || current.ownerKind !== "human") return [];
  const brain = db
    .select()
    .from(assistantBrain)
    .where(eq(assistantBrain.assistantChatId, assistantChatId))
    .get();
  if (!brain || brain.projectId !== current.projectId || brain.agentProfileId !== profileId) {
    return [];
  }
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
  if (!instance) return [];
  const ctx = {
    userId: current.ownerId,
    requestId: `assistant-brain-wake:${newId(ID_PREFIXES.message)}`,
  };
  const chatForRun = getChat(assistantChatId, ctx);
  const tasks = db
    .select()
    .from(assistantBrainTask)
    .where(eq(assistantBrainTask.brainId, brain.id))
    .orderBy(assistantBrainTask.sequence)
    .all();
  const created: string[] = [];
  for (const task of tasks) {
    if (task.status !== "completed" && task.status !== "failed") continue;
    const tracking = wakeTracking(task.id);
    if (
      tracking &&
      (tracking.state === "consumed" ||
        tracking.state === "stopped" ||
        tracking.state === "retained" ||
        tracking.state === "exhausted")
    ) {
      continue;
    }
    const { needed, held, resultId } = resultNeedsWake(task);
    if (held) continue;
    const existing = sqlite
      .prepare(
        `select id from message where chat_id = ? and sender_kind = 'assistant_brain_wake' and sender_id = ?`,
      )
      .get(assistantChatId, task.id) as { id: string } | undefined;

    if (!existing) {
      if (!needed) continue;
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
              body: wakeBody(task.status as "completed" | "failed", task, resultId),
              createdAt: now,
            })
            .onConflictDoNothing()
            .returning({ id: message.id })
            .get();
          if (!row) return null;
          attachMessageToRun({ id: messageId }, chatForRun, instance, ctx, {
            skipInterrupt: true,
          });
          setWakeTracking(task.id, "active", 1, now);
          return row.id;
        })
        .immediate();
      if (inserted) created.push(inserted);
      continue;
    }

    // Wake 行已存在：检查它实际挂载的输入与 run 终态，而不是只看消息是否存在。
    const linked = sqlite
      .prepare(
        `select i.run_id as runId, i.disposition as disposition,
                i.admitted_at as admittedAt, i.delivered_at as deliveredAt,
                r.status as runStatus, r.stop_reason as stopReason
           from agent_run_input i
           join agent_run r on r.id = i.run_id
          where i.message_id = ?
          order by case when r.status in ('queued', 'running') then 0 else 1 end, r.rowid desc
          limit 1`,
      )
      .get(existing.id) as
      | {
          runId: string;
          disposition: string;
          admittedAt: number | null;
          deliveredAt: number | null;
          runStatus: string;
          stopReason: string | null;
        }
      | undefined;
    if (!linked) {
      if (!needed) {
        setWakeTracking(task.id, "consumed", Math.max(1, tracking?.attempts ?? 1), now);
        continue;
      }
      reattachMessageToRun(existing.id, chatForRun, instance, ctx, { skipInterrupt: true });
      setWakeTracking(task.id, "active", Math.max(1, tracking?.attempts ?? 1), now);
      continue;
    }
    if (linked.runStatus === "queued" || linked.runStatus === "running") {
      if (!tracking || tracking.state !== "active" || tracking.attempts < 1) {
        setWakeTracking(task.id, "active", Math.max(1, tracking?.attempts ?? 1), now);
      }
      continue;
    }
    if (linked.runStatus === "aborted" && linked.stopReason === "aborted") {
      setWakeTracking(task.id, "stopped", Math.max(1, tracking?.attempts ?? 1), now);
      continue;
    }
    // A failure notification has no result to claim. A successful result remains
    // eligible for wake until its public delivery or explicit retirement.
    if (
      task.status === "failed" &&
      linked.runStatus === "completed" &&
      linked.disposition === "delivered"
    ) {
      setWakeTracking(task.id, "consumed", Math.max(1, tracking?.attempts ?? 1), now);
      continue;
    }
    // 任务已不再需要唤醒（已投递/已作废/已回答等）时任何终态都可收尾。
    if (!needed) {
      setWakeTracking(task.id, "consumed", Math.max(1, tracking?.attempts ?? 1), now);
      continue;
    }
    // failed/interrupted/未交付的 completed 等异常终态：有效任务有限次恢复；显式用户停止不复活。
    const attempts = Math.max(1, tracking?.attempts ?? 1);
    if (attempts >= MAX_WAKE_ATTEMPTS) {
      setWakeTracking(task.id, "exhausted", attempts, now);
      continue;
    }
    sqlite
      .transaction(() => {
        reattachMessageToRun(existing.id, chatForRun, instance, ctx, { skipInterrupt: true });
        setWakeTracking(task.id, "active", attempts + 1, now);
      })
      .immediate();
  }
  return created;
}

/** 调度器 tick 的补偿入口：恢复失败/中断的对话侧唤醒，并补齐缺失的唤醒。 */
export function reconcileAssistantBrainChatSideWakes(now = new Date()): string[] {
  const rows = sqlite
    .prepare(
      `select distinct b.assistant_chat_id as chatId
         from assistant_brain b
         join assistant_brain_task t on t.brain_id = b.id
        left join assistant_brain_wake w on w.task_id = t.id
        where t.status in ('failed', 'completed')
          and (w.task_id is null or w.state = 'active')`,
    )
    .all() as { chatId: string }[];
  const created: string[] = [];
  for (const row of rows) {
    created.push(...wakeAssistantBrainChatSideForChat(row.chatId, now));
  }
  return created;
}
