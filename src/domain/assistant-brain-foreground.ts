import { and, desc, eq, sql } from "drizzle-orm";
import {
  assistantBrainForegroundFailureSchema,
  assistantBrainForegroundResultViewSchema,
  type AssistantBrainControlInput,
  type AssistantBrainControlResponse,
  type AssistantBrainForegroundResultView,
  type AssistantBrainResultRecord,
} from "../contracts/assistant-brain";
import { db, sqlite } from "../db";
import {
  agentRunInput,
  assistantBrain,
  assistantBrainResult,
  assistantBrainTask,
  chat,
  message,
} from "../db/schema";
import {
  AssistantBrainError,
  acknowledgeAssistantBrainResult,
  appendAssistantBrainSteer,
  cancelAssistantBrainTask,
  claimAssistantBrainResultForDelivery,
  enqueueAssistantBrainTask,
  getActiveAssistantBrainTask,
  getAssistantBrainResult,
  listAssistantBrainResults,
  listAssistantBrainTasks,
  listPendingAssistantBrainResults,
  supersedeAssistantBrainResult,
} from "./assistant-brain";

export type AssistantBrainForegroundSource = {
  chatId: string;
  projectId: string;
  runId: string;
  userId: string;
  requestId: string;
};

function rawBrainByChat(chatId: string) {
  return db.select().from(assistantBrain).where(eq(assistantBrain.assistantChatId, chatId)).get();
}

function currentRunMessageId(runId: string, chatId: string): string | null {
  const row = db
    .select({ messageId: agentRunInput.messageId })
    .from(agentRunInput)
    .innerJoin(message, eq(message.id, agentRunInput.messageId))
    .where(
      and(
        eq(agentRunInput.runId, runId),
        eq(message.chatId, chatId),
        eq(agentRunInput.disposition, "delivered"),
      ),
    )
    .orderBy(desc(sql`${message}.rowid`))
    .limit(1)
    .get();
  return row?.messageId ?? null;
}

function resultInScope(assistantChatId: string, resultId: string): AssistantBrainResultRecord {
  const owner = db
    .select({ chatId: assistantBrain.assistantChatId })
    .from(assistantBrainResult)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainResult.brainId))
    .where(eq(assistantBrainResult.id, resultId))
    .get();
  if (!owner || owner.chatId !== assistantChatId) {
    throw new AssistantBrainError("not_found", "大脑结果不存在");
  }
  return getAssistantBrainResult(resultId);
}

function taskInScope(assistantChatId: string, taskId: string) {
  const row = db
    .select({ task: assistantBrainTask })
    .from(assistantBrainTask)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainTask.brainId))
    .where(
      and(
        eq(assistantBrainTask.id, taskId),
        eq(assistantBrain.assistantChatId, assistantChatId),
      ),
    )
    .get();
  if (!row) throw new AssistantBrainError("not_found", "大脑任务不存在");
  return row.task;
}

function latestHumanMessageId(chatId: string): string | null {
  const row = sqlite
    .prepare(
      `select id from message where chat_id = ? and sender_kind = 'human' order by rowid desc limit 1`,
    )
    .get(chatId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * 结果是否已经落后于这条 DM 的对话：
 * - 任务触发消息（或唤醒消息）之后出现了新的 Human 消息；
 * - 同大脑又新建了序号更大的任务（包括 steer 后继续执行的新任务）。
 * 判断只用持久化消息/任务的 rowid 与序号，不依赖调用方时钟。
 */
export function inspectAssistantBrainResultFreshness(
  assistantChatId: string,
  result: AssistantBrainResultRecord,
): AssistantBrainForegroundResultView {
  const task = db
    .select({
      sequence: assistantBrainTask.sequence,
      brainId: assistantBrainTask.brainId,
      sourceMessageId: assistantBrainTask.sourceMessageId,
    })
    .from(assistantBrainTask)
    .where(eq(assistantBrainTask.id, result.taskId))
    .get();
  if (!task || task.brainId !== result.brainId) {
    throw new AssistantBrainError("conflict", "大脑结果数据损坏");
  }
  const staleReasons: Array<"newer_human_message" | "newer_task"> = [];
  let staleSinceMessageId: string | null = null;
  const latestHuman = sqlite
    .prepare(
      `select id, rowid from message where chat_id = ? and sender_kind = 'human' order by rowid desc limit 1`,
    )
    .get(assistantChatId) as { id: string; rowid: number } | undefined;
  if (latestHuman) {
    const wake = sqlite
      .prepare(
        `select rowid from message where chat_id = ? and sender_kind = 'assistant_brain_wake' and sender_id = ?`,
      )
      .get(assistantChatId, result.taskId) as { rowid: number } | undefined;
    const sourceRow = task.sourceMessageId
      ? (sqlite
          .prepare(`select rowid from message where id = ? and chat_id = ?`)
          .get(task.sourceMessageId, assistantChatId) as { rowid: number } | undefined)
      : undefined;
    const originRowid = sourceRow?.rowid ?? wake?.rowid;
    if (originRowid !== undefined) {
      if (Number(latestHuman.rowid) > Number(originRowid)) {
        staleReasons.push("newer_human_message");
        staleSinceMessageId = latestHuman.id;
      }
    } else {
      const created = sqlite
        .prepare(`select created_at from message where id = ?`)
        .get(latestHuman.id) as { created_at: number } | undefined;
      if (created && created.created_at > Math.floor(new Date(result.createdAt).getTime() / 1000)) {
        staleReasons.push("newer_human_message");
        staleSinceMessageId = latestHuman.id;
      }
    }
  }
  const newerTask = db
    .select({ id: assistantBrainTask.id })
    .from(assistantBrainTask)
    .where(
      and(
        eq(assistantBrainTask.brainId, result.brainId),
        sql`${assistantBrainTask.sequence} > ${task.sequence}`,
      ),
    )
    .limit(1)
    .get();
  if (newerTask) staleReasons.push("newer_task");
  return assistantBrainForegroundResultViewSchema.parse({
    result,
    stale: staleReasons.length > 0,
    staleReasons,
    staleSinceMessageId,
  });
}

function viewFor(chatId: string, result: AssistantBrainResultRecord) {
  return inspectAssistantBrainResultFreshness(chatId, result);
}

function responseStatus(chatId: string, projectId: string): AssistantBrainControlResponse {
  const activeTask = getActiveAssistantBrainTask(chatId);
  const tasks = listAssistantBrainTasks(chatId);
  const queuedTasks = tasks.filter((task) => task.status === "queued");
  const pendingResults = listPendingAssistantBrainResults(chatId).map((result) =>
    viewFor(chatId, result),
  );
  const waitingQuestions = listAssistantBrainResults(chatId).filter(
    (result) =>
      result.result.kind === "question" &&
      result.answeredByTaskId === null &&
      result.deliveryStatus !== "superseded",
  );
  const recentFailures = tasks
    .filter((task) => task.status === "failed")
    .sort((a, b) => {
      const at = a.finishedAt ?? a.updatedAt;
      const bt = b.finishedAt ?? b.updatedAt;
      return bt.localeCompare(at) || b.sequence - a.sequence;
    })
    .slice(0, 10)
    .map((task) =>
      assistantBrainForegroundFailureSchema.parse({
        taskId: task.id,
        sequence: task.sequence,
        errorCode: task.errorCode ?? "brain_failed",
        errorMessage: task.errorMessage,
        finishedAt: task.finishedAt ?? task.updatedAt,
      }),
    );
  return {
    projectId,
    action: "status",
    activeTask,
    queuedTasks,
    pendingResults,
    waitingQuestions,
    recentFailures,
  };
}

/**
 * 前台助理唯一的内部大脑工具入口。每个操作都绑定当前助理 DM/Project/run，
 * 不允许跨 DM 操作任务或结果；大脑与 worker 的网关路径不会走到这里。
 */
export function dispatchAssistantBrainControl(
  source: AssistantBrainForegroundSource,
  rawInput: AssistantBrainControlInput,
  now = new Date(),
): AssistantBrainControlResponse {
  const input = rawInput;
  if (input.projectId !== source.projectId) {
    throw new AssistantBrainError("not_found", "项目或助理会话不匹配");
  }
  const activeDm = db
    .select()
    .from(chat)
    .where(eq(chat.id, source.chatId))
    .get();
  if (
    !activeDm ||
    activeDm.projectId !== source.projectId ||
    activeDm.kind !== "dm" ||
    activeDm.archivedAt ||
    activeDm.ownerKind !== "human" ||
    activeDm.ownerId !== source.userId
  ) {
    throw new AssistantBrainError("not_found", "助理会话不可用");
  }
  const chatId = source.chatId;
  const projectId = source.projectId;
  switch (input.action) {
    case "status":
      return responseStatus(chatId, projectId);
    case "dispatch": {
      const brain = rawBrainByChat(chatId);
      const sourceMessageId = currentRunMessageId(source.runId, chatId) ?? latestHumanMessageId(chatId);
      const existing =
        brain && sourceMessageId
          ? db
              .select({ id: assistantBrainTask.id })
              .from(assistantBrainTask)
              .where(
                and(
                  eq(assistantBrainTask.brainId, brain.id),
                  eq(assistantBrainTask.sourceMessageId, sourceMessageId),
                ),
              )
              .get()
          : undefined;
      const task = enqueueAssistantBrainTask(
        chatId,
        {
          brief: input.brief!,
          ...(input.context !== undefined ? { context: input.context } : {}),
          ...(input.replyToResultId !== undefined
            ? { replyToResultId: input.replyToResultId }
            : {}),
        },
        now,
        sourceMessageId ? { sourceMessageId } : {},
      );
      return {
        projectId,
        action: "dispatch",
        task,
        deduplicated: Boolean(existing && existing.id === task.id),
      };
    }
    case "steer": {
      const active = getActiveAssistantBrainTask(chatId);
      if (!active) throw new AssistantBrainError("conflict", "当前没有可插话的大脑任务");
      const steer = appendAssistantBrainSteer(active.id, input.body!, now);
      return { projectId, action: "steer", taskId: active.id, steer };
    }
    case "cancel": {
      if (input.taskId) {
        const row = taskInScope(chatId, input.taskId);
        if (row.status === "completed" || row.status === "failed") {
          throw new AssistantBrainError("conflict", "已结束的大脑任务不能再取消");
        }
        const before = row.status;
        const task = cancelAssistantBrainTask(row.id, "user", now);
        return { projectId, action: "cancel", changed: before !== task.status, task };
      }
      const active = getActiveAssistantBrainTask(chatId);
      if (!active) return { projectId, action: "cancel", changed: false, task: null };
      const task = cancelAssistantBrainTask(active.id, "user", now);
      return { projectId, action: "cancel", changed: true, task };
    }
    case "claim": {
      const result = resultInScope(chatId, input.resultId!);
      const view = viewFor(chatId, result);
      const mode = input.mode ?? "deliver";
      if (mode === "summarize") {
        return { projectId, action: "claim", claimed: false, result: view };
      }
      if (view.stale) {
        throw new AssistantBrainError(
          "conflict",
          "大脑结果已落后于更新的对话或任务；只能 summarize、保留或 supersede",
        );
      }
      const claim = claimAssistantBrainResultForDelivery(result.id, now);
      const claimedRecord = claim.result;
      return {
        projectId,
        action: "claim",
        claimed: claim.claimed,
        result: viewFor(chatId, claimedRecord),
      };
    }
    case "acknowledge": {
      resultInScope(chatId, input.resultId!);
      const result = acknowledgeAssistantBrainResult(input.resultId!, now);
      return { projectId, action: "acknowledge", result };
    }
    case "supersede": {
      resultInScope(chatId, input.resultId!);
      const result = supersedeAssistantBrainResult(input.resultId!, input.reason!, now);
      return { projectId, action: "supersede", result };
    }
  }
}

const EXPLICIT_BRAIN_DISPATCH_PATTERNS = [
  /(让|交给|请|叫|用|问)(一下)?(你的)?大脑/i,
  /(大脑|后台智囊)[:：]/i,
  /\b(ask|use|delegate\s+to|send\s+to)\s+(the\s+)?brain\b/i,
  /^\s*(brain|大脑)[:：]/i,
];

const EXPLICIT_BRAIN_CANCEL_PATTERNS = [
  /(取消|停止|中止|算了|不用了|不要了|别做了|cancel|stop).{0,8}(大脑|后台任务|brain)/i,
  /(大脑|后台任务|brain).{0,8}(取消|停止|中止|cancel|stop)/i,
  /^\s*(取消|停止|算了|不用了|不要了|别做了|cancel|stop)(吧|它|这个|一下)?[。.!！?？]?\s*$/i,
];

export type AssistantBrainHumanIntent =
  | { kind: "dispatch"; brief: string }
  | { kind: "cancel_active" }
  | null;

/** 显式句式的确定性兜底；只在 Human DM 消息上调用，不推断模糊意图。 */
export function classifyAssistantBrainHumanIntent(body: string): AssistantBrainHumanIntent {
  const text = body.trim();
  if (!text) return null;
  if (EXPLICIT_BRAIN_CANCEL_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "cancel_active" };
  }
  if (EXPLICIT_BRAIN_DISPATCH_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "dispatch", brief: text };
  }
  return null;
}

/**
 * 在 Human DM 消息落库后立即应用显式触发/取消词。取消当前活跃任务不会触碰排队任务；
 * 显式派发走队列而不是替换当前任务，失败只影响兜底自身，不阻断正常前台消息。
 */
export function applyAssistantBrainHumanIntent(
  assistantChatId: string,
  sourceMessageId: string,
  body: string,
  now = new Date(),
): void {
  const intent = classifyAssistantBrainHumanIntent(body);
  if (!intent) return;
  if (intent.kind === "cancel_active") {
    const active = getActiveAssistantBrainTask(assistantChatId);
    if (active) {
      try {
        cancelAssistantBrainTask(active.id, "user", now);
      } catch (error) {
        if (!(error instanceof AssistantBrainError)) throw error;
      }
    }
    return;
  }
  try {
    enqueueAssistantBrainTask(
      assistantChatId,
      { brief: intent.brief },
      now,
      { sourceMessageId },
    );
  } catch (error) {
    if (
      !(error instanceof AssistantBrainError) &&
      !(error instanceof Error && error.message.includes("不是 assistant"))
    ) {
      throw error;
    }
  }
}
