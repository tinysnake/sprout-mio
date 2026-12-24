import { and, desc, eq, sql } from "drizzle-orm";
import {
  assistantBrainForegroundFailureSchema,
  type AssistantBrainControlInput,
  type AssistantBrainControlResponse,
  type AssistantBrainForegroundResultView,
  type AssistantBrainResultRecord,
} from "../contracts/assistant-brain";
import { db, sqlite } from "../db";
import {
  agentRunInput,
  assistantBrain,
  assistantBrainHumanIntent,
  assistantBrainResult,
  assistantBrainTask,
  assistantBrainWake,
  chat,
  message,
} from "../db/schema";
import {
  AssistantBrainError,
  acknowledgeAssistantBrainResultForRun,
  appendAssistantBrainSteer,
  assistantBrainResultFreshnessView,
  assistantBrainTaskDedupKey,
  cancelAssistantBrainTask,
  claimAssistantBrainResultForRun,
  enqueueAssistantBrainTask,
  getActiveAssistantBrainTask,
  getAssistantBrainResult,
  getAssistantBrainTask,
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

function currentRunHumanMessageId(
  runId: string,
  chatId: string,
  userId: string,
  sourceMessageId?: string,
): string | null {
  const row = db
    .select({ messageId: agentRunInput.messageId })
    .from(agentRunInput)
    .innerJoin(message, eq(message.id, agentRunInput.messageId))
    .where(
      and(
        eq(agentRunInput.runId, runId),
        eq(message.chatId, chatId),
        eq(message.senderKind, "human"),
        eq(message.senderId, userId),
        eq(agentRunInput.disposition, "delivered"),
        sourceMessageId ? eq(message.id, sourceMessageId) : undefined,
      ),
    )
    .orderBy(desc(sql`${message}.rowid`))
    .limit(1)
    .get();
  if (sourceMessageId && !row)
    throw new AssistantBrainError("conflict", "来源消息未投递给当前 run");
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
      and(eq(assistantBrainTask.id, taskId), eq(assistantBrain.assistantChatId, assistantChatId)),
    )
    .get();
  if (!row) throw new AssistantBrainError("not_found", "大脑任务不存在");
  return row.task;
}

/** 结果是否已落后于本 DM 中尚未被任务来源/已消费 steer 覆盖的新 Human 消息或新任务。 */
export function inspectAssistantBrainResultFreshness(
  assistantChatId: string,
  result: AssistantBrainResultRecord,
): AssistantBrainForegroundResultView {
  return assistantBrainResultFreshnessView(assistantChatId, result);
}

function viewFor(chatId: string, result: AssistantBrainResultRecord) {
  return inspectAssistantBrainResultFreshness(chatId, result);
}

function responseStatus(
  chatId: string,
  projectId: string,
  runId: string,
  userId: string,
): AssistantBrainControlResponse {
  const humanSources = sqlite
    .prepare(`select m.id as messageId, m.body, h.action, h.target_task_id as targetTaskId
    from agent_run_input i join message m on m.id = i.message_id
    left join assistant_brain_human_intent h on h.source_message_id = m.id
    where i.run_id = ? and i.disposition = 'delivered' and m.chat_id = ? and m.sender_kind = 'human' and m.sender_id = ?
    order by m.rowid desc`)
    .all(runId, chatId, userId) as Array<{
    messageId: string;
    body: string;
    action: "dispatch" | "cancel_active" | null;
    targetTaskId: string | null;
  }>;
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
    humanSources,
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
  if (!sqlite.inTransaction) {
    return sqlite
      .transaction(() => dispatchAssistantBrainControl(source, rawInput, now))
      .immediate();
  }
  const input = rawInput;
  if (input.projectId !== source.projectId) {
    throw new AssistantBrainError("not_found", "项目或助理会话不匹配");
  }
  const activeDm = db.select().from(chat).where(eq(chat.id, source.chatId)).get();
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
      return responseStatus(chatId, projectId, source.runId, source.userId);
    case "dispatch": {
      const brain = rawBrainByChat(chatId);
      const sourceMessageId = currentRunHumanMessageId(
        source.runId,
        chatId,
        source.userId,
        input.sourceMessageId,
      );
      const intent =
        sourceMessageId &&
        db
          .select()
          .from(assistantBrainHumanIntent)
          .where(eq(assistantBrainHumanIntent.sourceMessageId, sourceMessageId))
          .get();
      if (
        intent &&
        intent.action === "dispatch" &&
        intent.targetTaskId &&
        !input.independentRequest &&
        !input.replyToResultId
      ) {
        taskInScope(chatId, intent.targetTaskId);
        return {
          projectId,
          action: "dispatch",
          task: getAssistantBrainTask(intent.targetTaskId),
          deduplicated: true,
        };
      }
      const dispatchInput = {
        brief: input.brief!,
        ...(input.context !== undefined ? { context: input.context } : {}),
        ...(input.replyToResultId !== undefined ? { replyToResultId: input.replyToResultId } : {}),
      };
      const dedupKey = assistantBrainTaskDedupKey(dispatchInput);
      const existing =
        brain && sourceMessageId
          ? db
              .select({ id: assistantBrainTask.id })
              .from(assistantBrainTask)
              .where(
                and(
                  eq(assistantBrainTask.brainId, brain.id),
                  eq(assistantBrainTask.sourceMessageId, sourceMessageId),
                  eq(assistantBrainTask.dedupKey, dedupKey),
                ),
              )
              .get()
          : undefined;
      const task = enqueueAssistantBrainTask(
        chatId,
        dispatchInput,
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
      if (input.taskId && input.taskId !== active.id) {
        throw new AssistantBrainError("conflict", "当前活跃大脑任务与调用方预期不一致");
      }
      const sourceMessageId = currentRunHumanMessageId(
        source.runId,
        chatId,
        source.userId,
        input.sourceMessageId,
      );
      const steer = appendAssistantBrainSteer(
        active.id,
        input.body!,
        now,
        sourceMessageId ? { sourceMessageId } : {},
      );
      return { projectId, action: "steer", taskId: active.id, steer };
    }
    case "cancel": {
      if (!input.sourceMessageId)
        throw new AssistantBrainError("conflict", "取消必须提供 sourceMessageId");
      const sourceMessageId = currentRunHumanMessageId(
        source.runId,
        chatId,
        source.userId,
        input.sourceMessageId,
      );
      if (!sourceMessageId)
        throw new AssistantBrainError("conflict", "取消必须绑定当前 run 的 Human 来源消息");
      const intent = db
        .select()
        .from(assistantBrainHumanIntent)
        .where(eq(assistantBrainHumanIntent.sourceMessageId, sourceMessageId))
        .get();
      if (intent) {
        if (
          intent.action !== "cancel_active" ||
          (input.taskId && input.taskId !== intent.targetTaskId)
        ) {
          throw new AssistantBrainError("conflict", "该消息已经绑定其他大脑意图");
        }
        return {
          projectId,
          action: "cancel",
          changed: false,
          task: intent.targetTaskId ? getAssistantBrainTask(intent.targetTaskId) : null,
        };
      }
      if (!input.taskId) {
        if (getActiveAssistantBrainTask(chatId))
          throw new AssistantBrainError("conflict", "首次取消需要明确 taskId");
        db.insert(assistantBrainHumanIntent)
          .values({
            sourceMessageId,
            brainId: rawBrainByChat(chatId)?.id ?? null,
            action: "cancel_active",
            createdAt: now,
          })
          .run();
        return { projectId, action: "cancel", changed: false, task: null };
      }
      const row = taskInScope(chatId, input.taskId);
      const task =
        row.status === "queued" || row.status === "running" || row.status === "retrying"
          ? cancelAssistantBrainTask(row.id, "user", now)
          : getAssistantBrainTask(row.id);
      const changed = row.status !== task.status;
      db.insert(assistantBrainHumanIntent)
        .values({
          sourceMessageId,
          brainId: row.brainId,
          action: "cancel_active",
          targetTaskId: row.id,
          changed,
          createdAt: now,
        })
        .run();
      return { projectId, action: "cancel", changed, task };
    }
    case "claim": {
      const result = resultInScope(chatId, input.resultId!);
      const view = viewFor(chatId, result);
      const mode = input.mode ?? "deliver";
      if (mode === "summarize") {
        if (view.stale && result.deliveryStatus === "pending") {
          db.insert(assistantBrainWake)
            .values({
              taskId: result.taskId,
              state: "retained",
              attempts: 1,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: assistantBrainWake.taskId,
              set: { state: "retained", updatedAt: now },
              setWhere: eq(assistantBrainWake.state, "active"),
            })
            .run();
        }
        return { projectId, action: "claim", claimed: false, result: view };
      }
      if (view.stale) {
        throw new AssistantBrainError(
          "conflict",
          "大脑结果已落后于更新的对话或任务；只能 summarize、保留或 supersede",
        );
      }
      const claim = claimAssistantBrainResultForRun(result.id, source.runId, now);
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
      const result = acknowledgeAssistantBrainResultForRun(input.resultId!, source.runId);
      return { projectId, action: "acknowledge", result };
    }
    case "supersede": {
      resultInScope(chatId, input.resultId!);
      const result = supersedeAssistantBrainResult(input.resultId!, input.reason!, now);
      return { projectId, action: "supersede", result };
    }
  }
}

const EXACT_DISMISSAL_PATTERNS = [
  /^(?:算了|不用了|不要了|别做了)(?:吧|它|这个|一下)?[。.!！\s]*$/i,
  /^(?:cancel|stop)(?:\s+(?:it|this|that|please))?[。.!！\s]*$/i,
];

const EXPLICIT_BRAIN_DISPATCH_PATTERNS = [
  /^(?:请\s*|麻烦\s*)?(?:让|交给|叫)\s*(?:你的|我的)?\s*(?:大脑|后台智囊)\s*(?:[:：]\s*\S|(?:帮我|给我|替我|帮忙|去|来|把|将|整理|查|分析|处理|看看?|研究|总结|回答|规划|设计|写|做|跑|执行|复核|审查|评估|确认|起草|翻译|计算|搜索|找)(?:一下)?\s*\S*)/i,
  /^(?:请|麻烦)\s*(?:用|使用)(?:一下)?\s*(?:你的)?\s*(?:大脑|后台智囊)\s*(?:[:：]\s*\S|(?:帮我|给我|替我|帮忙|整理|查|分析|处理|看看?|研究|总结|回答|规划|设计|写|做|跑|执行|复核|审查|评估|确认|起草|翻译|计算|搜索|找)(?:一下)?\s*\S*)/i,
  /^(?:用|使用)(?:一下)?\s*(?:你的)?\s*(?:大脑|后台智囊)\s*(?:[:：]\s*\S|(?:帮我|给我|替我|帮忙|整理|查|分析|处理|看看?|研究|总结|回答|规划|设计|写|做|跑|执行|复核|审查|评估|确认|起草|翻译|计算|搜索|找)(?:一下)?\s*\S*)/i,
  /^问(?:一下)?\s*(?:你的)?\s*(?:大脑|后台智囊)\s*(?:[:：]\s*\S|(?:帮我|给我|替我|帮忙)(?:一下)?\s*\S*)/i,
  /^(?:大脑|后台智囊)\s*[:：]\s*\S/i,
  /^(?:please\s+)?(?:ask|delegate\s+to|send\s+to|hand\s+(?:it|this|that)\s+to)\s+(?:the\s+)?brain\b(?=\s+(?:to|about|whether|if|for)\b|\s*$)/i,
  /^(?:please\s+)?use\s+(?:the\s+)?brain\s+(?:to|for)\b/i,
];

const EXPLICIT_BRAIN_CANCEL_PATTERNS = [
  /^(?:请\s*)?(?:取消|停止|中止|终止)\s*(?:当前的?|这个|正在运行的)?\s*(?:大脑(?:任务)?|后台任务)(?:吧|一下)?[。.!！\s]*$/i,
  /^(?:大脑(?:任务)?|后台任务)\s*(?:请\s*)?(?:取消|停止|中止|终止)(?:吧|一下)?[。.!！\s]*$/i,
  /^(?:please\s+)?(?:cancel|stop)\s+(?:(?:the|current|this)\s+)*(?:brain(?:\s+task)?|background\s+task)(?:\s+please)?[.!！。\s]*$/i,
];

const QUOTED_OR_META =
  /[「」『』“”"`]|解释一下|什么意思|举例|例如|比如|测试句子|反例|论文|文章|标题|meaning\s+of|what\s+does|example\s+of|for\s+example/i;
const QUESTION_OR_HYPOTHETICAL =
  /[?？]|是否|是不是|会不会|怎么|如何|为什么|为何|什么|哪|谁|吗|呢|如果|假如|假设|要是|万一|讨论|聊一下|提到|\b(?:what\s+does|what\s+is|what's|why|how\s+(?:do|does|to|would)|if|suppose|explain|discuss|whether|meaning)\b/i;
const NEGATED_BRAIN =
  /(?:不要|别|不用|不需要|不必|无需|勿|不想|没必要|用不着)[^。.!！?？]{0,12}(?:用|让|叫|请|找|问|交给|使用)?[^。.!！?？]{0,8}(?:大脑|后台智囊|后台任务|brain)|\b(?:don't|do\s+not|never|no\s+need\s+to|avoid)\b[^.!?]{0,30}\b(?:use|ask|call|delegate|send|stop|cancel|touch)\b[^.!?]{0,20}\bbrain\b/i;

export type AssistantBrainHumanIntent =
  | { kind: "dispatch"; brief: string }
  | { kind: "cancel_active" }
  | null;

/** 显式句式的确定性兜底；只在 Human DM 消息上调用，不推断模糊、否定、引用或讨论意图。 */
export function classifyAssistantBrainHumanIntent(body: string): AssistantBrainHumanIntent {
  const text = body.trim();
  if (!text) return null;
  const questionLike = /[?？]$/.test(text) || QUESTION_OR_HYPOTHETICAL.test(text);
  if (!questionLike && EXACT_DISMISSAL_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "cancel_active" };
  }
  if (QUOTED_OR_META.test(text) || /[?？]$/.test(text) || NEGATED_BRAIN.test(text)) return null;
  if (!questionLike && EXPLICIT_BRAIN_CANCEL_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "cancel_active" };
  }
  if (EXPLICIT_BRAIN_DISPATCH_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: "dispatch", brief: text };
  }
  return null;
}

/**
 * 在 Human DM 消息落库后立即应用显式触发/取消词。取消当前活跃任务不会触碰排队任务；
 * 取消意图按来源消息持久化，供同一消息唤醒的前台 run 幂等复用，避免误取消后续排队任务。
 */
export function applyAssistantBrainHumanIntent(
  assistantChatId: string,
  sourceMessageId: string,
  body: string,
  now = new Date(),
): void {
  if (!sqlite.inTransaction) {
    return sqlite
      .transaction(() =>
        applyAssistantBrainHumanIntent(assistantChatId, sourceMessageId, body, now),
      )
      .immediate();
  }
  const intent = classifyAssistantBrainHumanIntent(body);
  if (!intent) return;
  if (intent.kind === "cancel_active") {
    const applyCancel = () => {
      const brain = rawBrainByChat(assistantChatId);
      const existing = db
        .select({ id: assistantBrainHumanIntent.sourceMessageId })
        .from(assistantBrainHumanIntent)
        .where(eq(assistantBrainHumanIntent.sourceMessageId, sourceMessageId))
        .get();
      if (existing) return;
      const active = getActiveAssistantBrainTask(assistantChatId);
      let targetTaskId: string | null = null;
      if (active) {
        try {
          cancelAssistantBrainTask(active.id, "user", now);
          targetTaskId = active.id;
        } catch (error) {
          if (!(error instanceof AssistantBrainError)) throw error;
        }
      }
      db.insert(assistantBrainHumanIntent)
        .values({
          sourceMessageId,
          brainId: brain?.id ?? null,
          action: "cancel_active",
          targetTaskId,
          changed: targetTaskId !== null,
          createdAt: now,
        })
        .onConflictDoNothing()
        .run();
    };
    if (sqlite.inTransaction) {
      applyCancel();
      return;
    }
    return sqlite.transaction(applyCancel).immediate();
  }
  try {
    const task = enqueueAssistantBrainTask(assistantChatId, { brief: intent.brief }, now, {
      sourceMessageId,
    });
    const brain = rawBrainByChat(assistantChatId)!;
    db.insert(assistantBrainHumanIntent)
      .values({
        sourceMessageId,
        brainId: brain.id,
        action: "dispatch",
        targetTaskId: task.id,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
  } catch (error) {
    if (
      !(error instanceof AssistantBrainError) &&
      !(error instanceof Error && error.message.includes("不是 assistant"))
    ) {
      throw error;
    }
  }
}
