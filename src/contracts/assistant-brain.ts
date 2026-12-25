import { z } from "zod";
import { AGENT_SIDE } from "./agent-execution";
import { appIdPattern, ID_PREFIXES } from "./ids";

export const ASSISTANT_BRAIN_RETRY_DELAYS_MS = [5_000, 30_000] as const;
export const ASSISTANT_BRAIN_MAX_RETRIES = ASSISTANT_BRAIN_RETRY_DELAYS_MS.length;
export const ASSISTANT_BRAIN_MAX_ATTEMPTS = ASSISTANT_BRAIN_RETRY_DELAYS_MS.length + 1;

export const ASSISTANT_BRAIN_TASK_STATUSES = [
  "queued",
  "running",
  "retrying",
  "completed",
  "failed",
  "cancelled",
] as const;
export const ASSISTANT_BRAIN_ACTIVE_TASK_STATUSES = ["running", "retrying"] as const;
export const ASSISTANT_BRAIN_TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled"] as const;
export const ASSISTANT_BRAIN_ATTEMPT_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export const ASSISTANT_BRAIN_RESULT_KINDS = ["message", "question"] as const;
export const ASSISTANT_BRAIN_DELIVERY_STATUSES = [
  "pending",
  "delivered",
  "acknowledged",
  "superseded",
] as const;
export const ASSISTANT_BRAIN_CANCEL_REASONS = [
  "user",
  "assistant_removed",
  "chat_archived",
] as const;
export const ASSISTANT_BRAIN_STOP_REASONS = ["assistant_removed", "chat_archived"] as const;

export type AssistantBrainTaskStatus = (typeof ASSISTANT_BRAIN_TASK_STATUSES)[number];
export type AssistantBrainAttemptStatus = (typeof ASSISTANT_BRAIN_ATTEMPT_STATUSES)[number];
export type AssistantBrainResultKind = (typeof ASSISTANT_BRAIN_RESULT_KINDS)[number];
export type AssistantBrainDeliveryStatus = (typeof ASSISTANT_BRAIN_DELIVERY_STATUSES)[number];
export type AssistantBrainCancelReason = (typeof ASSISTANT_BRAIN_CANCEL_REASONS)[number];
export type AssistantBrainStopReason = (typeof ASSISTANT_BRAIN_STOP_REASONS)[number];

export const assistantBrainIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.assistantBrain));
export const assistantBrainTaskIdSchema = z
  .string()
  .regex(appIdPattern(ID_PREFIXES.assistantBrainTask));
export const assistantBrainSteerIdSchema = z
  .string()
  .regex(appIdPattern(ID_PREFIXES.assistantBrainSteer));
export const assistantBrainAttemptIdSchema = z
  .string()
  .regex(appIdPattern(ID_PREFIXES.assistantBrainAttempt));
export const assistantBrainResultIdSchema = z
  .string()
  .regex(appIdPattern(ID_PREFIXES.assistantBrainResult));
export const assistantBrainEventIdSchema = z
  .string()
  .regex(appIdPattern(ID_PREFIXES.assistantBrainEvent));

function isCanonicalAssistantBrainTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(value);
  if (!match) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const expected = match[7] === undefined ? `${value.slice(0, -1)}.000Z` : value;
  return date.toISOString() === expected;
}

export const assistantBrainTimestampSchema = z
  .string()
  .refine(isCanonicalAssistantBrainTimestamp, "时间必须是 canonical UTC 时间");
export const assistantBrainTextSchema = z.string().trim().min(1).max(8000);
export const assistantBrainBriefSchema = assistantBrainTextSchema;
export const assistantBrainContextFactSchema = z.strictObject({
  source: z.string().trim().min(1).max(120),
  text: z.string().trim().min(1).max(4000),
});
export type AssistantBrainContextFact = z.infer<typeof assistantBrainContextFactSchema>;
export const assistantBrainContextSchema = z.array(assistantBrainContextFactSchema).max(50);

export const assistantBrainResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("message"), text: assistantBrainTextSchema }),
  z.strictObject({ kind: z.literal("question"), text: assistantBrainTextSchema }),
]);
export type AssistantBrainResult = z.infer<typeof assistantBrainResultSchema>;

export const assistantBrainUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type AssistantBrainUsage = z.infer<typeof assistantBrainUsageSchema>;
export const EMPTY_ASSISTANT_BRAIN_USAGE: AssistantBrainUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
};
export function addAssistantBrainUsage(
  left: AssistantBrainUsage,
  right: AssistantBrainUsage,
): AssistantBrainUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

export const assistantBrainFailureSchema = z.strictObject({
  code: z.string().trim().min(1).max(100),
  message: z.string().trim().min(1).max(4000).optional(),
  transient: z.boolean(),
});
export type AssistantBrainFailure = z.infer<typeof assistantBrainFailureSchema>;

export const enqueueAssistantBrainTaskInputSchema = z.strictObject({
  brief: assistantBrainBriefSchema,
  context: assistantBrainContextSchema.default([]),
  replyToResultId: assistantBrainResultIdSchema.optional(),
});
export type EnqueueAssistantBrainTaskInput = z.input<typeof enqueueAssistantBrainTaskInputSchema>;

export const assistantBrainSchema = z.strictObject({
  id: assistantBrainIdSchema,
  assistantChatId: z.string().min(1),
  projectId: z.string().min(1),
  agentProfileId: z.string().min(1),
  createdAt: assistantBrainTimestampSchema,
});
export type AssistantBrain = z.infer<typeof assistantBrainSchema>;

export const assistantBrainTaskSchema = z.strictObject({
  id: assistantBrainTaskIdSchema,
  brainId: assistantBrainIdSchema,
  sequence: z.number().int().min(1),
  status: z.enum(ASSISTANT_BRAIN_TASK_STATUSES),
  brief: z.string().trim().min(1).max(8000),
  context: assistantBrainContextSchema,
  model: z.string().trim().min(1).max(200).nullable(),
  effort: z.string().trim().min(1).max(200).nullable(),
  attemptCount: z.number().int().min(0).max(ASSISTANT_BRAIN_MAX_ATTEMPTS),
  usage: assistantBrainUsageSchema,
  errorCode: z.string().trim().min(1).max(100).nullable(),
  errorMessage: z.string().trim().min(1).max(4000).nullable(),
  cancelReason: z.enum(ASSISTANT_BRAIN_CANCEL_REASONS).nullable(),
  queuedAt: assistantBrainTimestampSchema,
  startedAt: assistantBrainTimestampSchema.nullable(),
  finishedAt: assistantBrainTimestampSchema.nullable(),
  nextAttemptAt: assistantBrainTimestampSchema.nullable(),
  updatedAt: assistantBrainTimestampSchema,
});
export type AssistantBrainTask = z.infer<typeof assistantBrainTaskSchema>;

export const assistantBrainSteerSchema = z.strictObject({
  id: assistantBrainSteerIdSchema,
  taskId: assistantBrainTaskIdSchema,
  sequence: z.number().int().min(1),
  body: z.string().trim().min(1).max(8000),
  createdAt: assistantBrainTimestampSchema,
});
export type AssistantBrainSteer = z.infer<typeof assistantBrainSteerSchema>;

export const assistantBrainAttemptSchema = z
  .strictObject({
    id: assistantBrainAttemptIdSchema,
    taskId: assistantBrainTaskIdSchema,
    attemptNumber: z.number().int().min(1).max(ASSISTANT_BRAIN_MAX_ATTEMPTS),
    side: z.literal(AGENT_SIDE.working),
    status: z.enum(ASSISTANT_BRAIN_ATTEMPT_STATUSES),
    phase: z.enum(["preflight", "execution"]).default("execution"),
    model: z.string().trim().min(1).max(200).nullable(),
    effort: z.string().trim().min(1).max(200).nullable(),
    consumedSteerSequence: z.number().int().nonnegative(),
    usage: assistantBrainUsageSchema,
    errorCode: z.string().trim().min(1).max(100).nullable(),
    errorMessage: z.string().trim().min(1).max(4000).nullable(),
    startedAt: assistantBrainTimestampSchema,
    finishedAt: assistantBrainTimestampSchema.nullable(),
  })
  .superRefine((attempt, ctx) => {
    // 仅预检阶段（模型尚未解析）的 failed 终态允许缺失 model/effort；
    // 真正启动过的尝试以及所有非失败状态仍必须有完整快照。
    if (attempt.phase === "preflight") {
      if (
        attempt.status !== "failed" ||
        attempt.attemptNumber !== 1 ||
        attempt.consumedSteerSequence !== 0 ||
        Object.values(attempt.usage).some((count) => count !== 0) ||
        !attempt.errorCode ||
        !attempt.finishedAt
      )
        ctx.addIssue({
          code: "custom",
          path: ["phase"],
          message: "预检尝试必须是首次失败且未执行模型",
        });
      return;
    }
    if (attempt.model === null)
      ctx.addIssue({ code: "custom", path: ["model"], message: "已执行尝试必须有 model" });
    if (attempt.effort === null)
      ctx.addIssue({ code: "custom", path: ["effort"], message: "已执行尝试必须有 effort" });
  });
export type AssistantBrainAttempt = z.infer<typeof assistantBrainAttemptSchema>;

export const assistantBrainResultRecordSchema = z.strictObject({
  id: assistantBrainResultIdSchema,
  brainId: assistantBrainIdSchema,
  taskId: assistantBrainTaskIdSchema,
  attemptId: assistantBrainAttemptIdSchema,
  sequence: z.number().int().min(1),
  result: assistantBrainResultSchema,
  consumedSteerSequence: z.number().int().nonnegative(),
  deliveryStatus: z.enum(ASSISTANT_BRAIN_DELIVERY_STATUSES),
  createdAt: assistantBrainTimestampSchema,
  deliveredAt: assistantBrainTimestampSchema.nullable(),
  acknowledgedAt: assistantBrainTimestampSchema.nullable(),
  supersededAt: assistantBrainTimestampSchema.nullable(),
  supersededReason: z.string().trim().min(1).max(500).nullable(),
  answeredByTaskId: assistantBrainTaskIdSchema.nullable(),
});
export type AssistantBrainResultRecord = z.infer<typeof assistantBrainResultRecordSchema>;

export const assistantBrainResultSupersedeInputSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});

/**
 * 宿主第一次领取任务时必须提交自身已经解析出的实际 model/effort（例如 0 配置时的 Pi 默认模型
 * 与实际 effort，或单模型未填 effort 时的模型默认思考等级）。核心只持久化宿主给出的值，
 * 不猜测任何默认值；任务已有显式快照的字段优先保留且必须与宿主解析值一致，后续重试复用同一快照。
 */
export const assistantBrainResolvedModelSchema = z.strictObject({
  model: z.string().trim().min(1).max(200),
  effort: z.string().trim().min(1).max(200),
});
export type AssistantBrainResolvedModel = z.infer<typeof assistantBrainResolvedModelSchema>;

export type AssistantBrainResultDeliveryClaim = {
  claimed: boolean;
  result: AssistantBrainResultRecord;
};

const eventBase = { taskId: assistantBrainTaskIdSchema };
export const assistantBrainEventPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("task_queued"),
    ...eventBase,
    taskSequence: z.number().int().min(1),
    model: z.string().trim().min(1).max(200).nullable(),
    effort: z.string().trim().min(1).max(200).nullable(),
  }),
  z.strictObject({
    kind: z.literal("task_started"),
    ...eventBase,
    attemptNumber: z.number().int().min(1).max(ASSISTANT_BRAIN_MAX_ATTEMPTS),
  }),
  z.strictObject({
    kind: z.literal("task_steered"),
    ...eventBase,
    steerId: assistantBrainSteerIdSchema,
    steerSequence: z.number().int().min(1),
  }),
  z.strictObject({
    kind: z.literal("attempt_failed"),
    ...eventBase,
    attemptNumber: z.number().int().min(1).max(ASSISTANT_BRAIN_MAX_ATTEMPTS),
    errorCode: z.string().trim().min(1).max(100),
    transient: z.boolean(),
    nextAttemptAt: assistantBrainTimestampSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("task_completed"),
    ...eventBase,
    attemptNumber: z.number().int().min(1).max(ASSISTANT_BRAIN_MAX_ATTEMPTS),
    resultId: assistantBrainResultIdSchema,
    resultKind: z.enum(ASSISTANT_BRAIN_RESULT_KINDS),
    resultSequence: z.number().int().min(1),
  }),
  z.strictObject({
    kind: z.literal("task_failed"),
    ...eventBase,
    attemptCount: z.number().int().min(1).max(ASSISTANT_BRAIN_MAX_ATTEMPTS),
    errorCode: z.string().trim().min(1).max(100),
    errorMessage: z.string().trim().min(1).max(4000).nullable(),
  }),
  z.strictObject({
    kind: z.literal("task_cancelled"),
    ...eventBase,
    cancelReason: z.enum(ASSISTANT_BRAIN_CANCEL_REASONS),
  }),
  z.strictObject({
    kind: z.literal("result_delivered"),
    ...eventBase,
    resultId: assistantBrainResultIdSchema,
    resultSequence: z.number().int().min(1),
  }),
  z.strictObject({
    kind: z.literal("result_acknowledged"),
    ...eventBase,
    resultId: assistantBrainResultIdSchema,
    resultSequence: z.number().int().min(1),
  }),
  z.strictObject({
    kind: z.literal("result_superseded"),
    ...eventBase,
    resultId: assistantBrainResultIdSchema,
    resultSequence: z.number().int().min(1),
    reason: z.string().trim().min(1).max(500),
  }),
]);
export type AssistantBrainEventPayload = z.infer<typeof assistantBrainEventPayloadSchema>;

export const assistantBrainEventSchema = z.strictObject({
  id: assistantBrainEventIdSchema,
  brainId: assistantBrainIdSchema,
  sequence: z.number().int().min(1),
  taskId: assistantBrainTaskIdSchema,
  at: assistantBrainTimestampSchema,
  payload: assistantBrainEventPayloadSchema,
});
export type AssistantBrainEvent = z.infer<typeof assistantBrainEventSchema>;

export function assistantBrainRetryDelayMs(attemptNumber: number): number | null {
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1) return null;
  return ASSISTANT_BRAIN_RETRY_DELAYS_MS[attemptNumber - 1] ?? null;
}

export const assistantBrainOverviewSchema = z.strictObject({
  brain: assistantBrainSchema.nullable(),
  activeTask: assistantBrainTaskSchema.nullable(),
  queuedTasks: z.array(assistantBrainTaskSchema),
  pendingResults: z.array(assistantBrainResultRecordSchema),
  usage: assistantBrainUsageSchema,
});
export type AssistantBrainOverview = z.infer<typeof assistantBrainOverviewSchema>;

/** 大脑私有提交入口的跨进程调用；结果只存 attempt 私有列，绝不写公开 message。 */
export const assistantBrainSubmitInputSchema = z.strictObject({
  projectId: z.string().trim().min(1).max(100),
  kind: z.enum(ASSISTANT_BRAIN_RESULT_KINDS),
  text: assistantBrainTextSchema,
  /** 生成该工具调用的模型轮次实际已消费进入上下文的大脑 steer；用于绑定提交水位。 */
  contextSteerMessageIds: z.array(assistantBrainSteerIdSchema).max(2000).optional(),
});
export const assistantBrainSubmitResponseSchema = z.strictObject({ accepted: z.literal(true) });
export const ASSISTANT_BRAIN_SUBMIT_TOOL = "sprout_brain_submit";
export const ASSISTANT_BRAIN_SUBMIT_TOOL_SPEC = {
  name: ASSISTANT_BRAIN_SUBMIT_TOOL,
  description:
    "Submit the final structured result of this working-side task. Call once after your analysis: use kind='message' with the final deliverable for the chat-side assistant, or kind='question' when Human input is required. The tool is private; the Human does not see this process or tool output.",
} as const;

/** 小助手对话侧的内部大脑控制入口。 */
export const ASSISTANT_BRAIN_CONTROL_TOOL = "sprout_assistant_brain";
export const assistantBrainControlInputSchema = z
  .strictObject({
    projectId: z.string().trim().min(1).max(100),
    action: z.enum(["status", "dispatch", "steer", "cancel", "claim", "acknowledge", "supersede"]),
    brief: assistantBrainTextSchema.optional(),
    context: assistantBrainContextSchema.optional(),
    replyToResultId: assistantBrainResultIdSchema.optional(),
    taskId: assistantBrainTaskIdSchema.optional(),
    sourceMessageId: z.string().trim().min(1).max(100).optional(),
    independentRequest: z.boolean().optional(),
    body: assistantBrainTextSchema.optional(),
    resultId: assistantBrainResultIdSchema.optional(),
    mode: z.enum(["deliver", "summarize"]).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (
      value.sourceMessageId !== undefined &&
      !["dispatch", "cancel", "steer"].includes(value.action)
    )
      issue("sourceMessageId", "只有 dispatch/cancel/steer 可以携带来源消息");
    if (value.independentRequest !== undefined && value.action !== "dispatch")
      issue("independentRequest", "只有 dispatch 可以声明独立请求");
    if (value.action === "dispatch") {
      if (!value.brief) issue("brief", "dispatch 需要 brief");
      if (value.replyToResultId !== undefined && value.context?.length)
        issue("context", "回答澄清问题时不能附带新 context");
    } else if (
      value.brief !== undefined ||
      value.replyToResultId !== undefined ||
      value.context !== undefined
    )
      issue("action", "只有 dispatch 可以携带 brief/context/replyToResultId");
    if (value.action === "steer") {
      if (!value.body) issue("body", "steer 需要 body");
    } else if (value.body !== undefined) issue("body", "只有 steer 可以携带 body");
    if (value.action === "cancel") {
      // taskId 可省略（当前活跃任务）；保留显式取消排队项。
    } else if (value.action !== "steer" && value.taskId !== undefined)
      issue("taskId", "只有 steer/cancel 可以携带 taskId");
    if (
      value.action === "claim" ||
      value.action === "acknowledge" ||
      value.action === "supersede"
    ) {
      if (!value.resultId) issue("resultId", `${value.action} 需要 resultId`);
    } else if (value.resultId !== undefined || value.mode !== undefined)
      issue("resultId", "只有 claim/acknowledge/supersede 可以携带 resultId/mode");
    if (value.action === "claim") {
      // mode 默认 deliver；summarize 仅用于明确落后于新对话的结果。
    } else if (value.mode !== undefined) issue("mode", "只有 claim 可以携带 mode");
    if (value.action === "supersede") {
      if (!value.reason) issue("reason", "supersede 需要 reason");
    } else if (value.reason !== undefined) issue("reason", "只有 supersede 可以携带 reason");
  });
export type AssistantBrainControlInput = z.infer<typeof assistantBrainControlInputSchema>;

export const ASSISTANT_BRAIN_CONTROL_TOOL_SPEC = {
  [ASSISTANT_BRAIN_CONTROL_TOOL]: {
    call: "assistant_brain_control",
    description:
      "Internal chat-side-only control for the working-side of this assistant DM. status: read activeTask, queuedTasks, pendingResults (with stale flags), waitingQuestions and recentFailures. dispatch: enqueue a background task (queue, never replaces active); give brief and, when continuing a publicly presented unanswered question shown by status, replyToResultId. steer: append a correction to the current active task (body; optional taskId must match active). cancel: provide sourceMessageId from status.humanSources and the intended taskId (omit taskId only when no task exists or reusing an already recorded cancellation); silent and idempotent per source Human message. dispatch: use sourceMessageId from humanSources to reuse an explicit dispatch intent; set independentRequest=true only for a separate request in the same message. claim: reserve a pending result for this run before presenting it (mode='deliver' default; if stale=true you MUST use mode='summarize' or leave/supersede it — never present an outdated result as the answer to newer input). Delivery is committed automatically only when your normal public assistant reply is saved; a failed/crashed run leaves it recoverable. acknowledge: idempotent no-op/status check for the result reserved by this run (it never shortens delivery before public reply). supersede: discard an unanswered pending result deliberately with reason. Tool content is private planning context; only your normal public reply reaches the Human.",
    input: assistantBrainControlInputSchema,
  },
} as const;

export const assistantBrainChatSideResultViewSchema = z.strictObject({
  result: assistantBrainResultRecordSchema,
  stale: z.boolean(),
  staleReasons: z.array(z.enum(["newer_human_message", "newer_task"])),
  staleSinceMessageId: z.string().nullable(),
});
export type AssistantBrainChatSideResultView = z.infer<
  typeof assistantBrainChatSideResultViewSchema
>;
export const assistantBrainChatSideFailureSchema = z.strictObject({
  taskId: assistantBrainTaskIdSchema,
  sequence: z.number().int().min(1),
  errorCode: z.string().trim().min(1).max(100),
  errorMessage: z.string().trim().min(1).max(4000).nullable(),
  finishedAt: assistantBrainTimestampSchema,
});
export type AssistantBrainChatSideFailure = z.infer<typeof assistantBrainChatSideFailureSchema>;

export const assistantBrainControlResponseSchema = z.discriminatedUnion("action", [
  z.strictObject({
    projectId: z.string(),
    action: z.literal("status"),
    activeTask: assistantBrainTaskSchema.nullable(),
    queuedTasks: z.array(assistantBrainTaskSchema),
    pendingResults: z.array(assistantBrainChatSideResultViewSchema),
    waitingQuestions: z.array(assistantBrainResultRecordSchema),
    recentFailures: z.array(assistantBrainChatSideFailureSchema),
    humanSources: z.array(
      z.strictObject({
        messageId: z.string(),
        body: z.string(),
        action: z.enum(["dispatch", "cancel_active"]).nullable(),
        targetTaskId: assistantBrainTaskIdSchema.nullable(),
      }),
    ),
  }),
  z.strictObject({
    projectId: z.string(),
    action: z.literal("dispatch"),
    task: assistantBrainTaskSchema,
    deduplicated: z.boolean(),
  }),
  z.strictObject({
    projectId: z.string(),
    action: z.literal("steer"),
    taskId: assistantBrainTaskIdSchema,
    steer: assistantBrainSteerSchema,
  }),
  z.strictObject({
    projectId: z.string(),
    action: z.literal("cancel"),
    changed: z.boolean(),
    task: assistantBrainTaskSchema.nullable(),
  }),
  z.strictObject({
    projectId: z.string(),
    action: z.literal("claim"),
    claimed: z.boolean(),
    result: assistantBrainChatSideResultViewSchema,
  }),
  z.strictObject({
    projectId: z.string(),
    action: z.literal("acknowledge"),
    result: assistantBrainResultRecordSchema,
  }),
  z.strictObject({
    projectId: z.string(),
    action: z.literal("supersede"),
    result: assistantBrainResultRecordSchema,
  }),
]);
export type AssistantBrainControlResponse = z.infer<typeof assistantBrainControlResponseSchema>;
