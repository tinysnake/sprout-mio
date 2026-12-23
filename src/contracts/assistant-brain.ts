import { z } from "zod";
import type { AgentProfile } from "./agent";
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
    status: z.enum(ASSISTANT_BRAIN_ATTEMPT_STATUSES),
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
    if (attempt.status === "failed") return;
    if (attempt.model === null)
      ctx.addIssue({ code: "custom", path: ["model"], message: "非失败尝试必须有 model" });
    if (attempt.effort === null)
      ctx.addIssue({ code: "custom", path: ["effort"], message: "非失败尝试必须有 effort" });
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

export const assistantThinkingTargetSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("model_default") }),
  z.strictObject({ mode: z.literal("off") }),
  z.strictObject({ mode: z.literal("effort"), effort: z.string().trim().min(1).max(200) }),
]);
export type AssistantThinkingTarget = z.infer<typeof assistantThinkingTargetSchema>;

export const assistantModelTargetSchema = z.strictObject({
  model: z.string().trim().min(1).max(200).nullable(),
  thinking: assistantThinkingTargetSchema,
});
export type AssistantModelTarget = z.infer<typeof assistantModelTargetSchema>;

export const assistantProfileModelResolutionSchema = z.discriminatedUnion("enabled", [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({
    enabled: z.literal(true),
    front: assistantModelTargetSchema,
    brain: assistantModelTargetSchema,
  }),
]);
export type AssistantProfileModelResolution = z.infer<typeof assistantProfileModelResolutionSchema>;

export type AssistantBrainProfileModels = {
  purpose: AgentProfile["purpose"];
  model?: string | null;
  effort?: string | null;
  brainModel?: string | null;
  brainEffort?: string | null;
};

function configuredOption(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function effortThinking(effort: string | null): AssistantThinkingTarget {
  return effort === null ? { mode: "model_default" } : { mode: "effort", effort };
}

/**
 * Q9 配置解析：只返回宿主可执行的模型与思考目标，不猜测某个模型自己的默认思考等级。
 * `model: null` / `mode: "model_default"` 都表示交给 Pi 宿主取默认值。
 */
export function resolveAssistantBrainProfile(
  input: AssistantBrainProfileModels,
): AssistantProfileModelResolution {
  if (input.purpose !== "assistant") return { enabled: false };
  const frontModel = configuredOption(input.model);
  const brainModel = configuredOption(input.brainModel);
  const frontEffort = configuredOption(input.effort);
  const brainEffort = configuredOption(input.brainEffort);

  if (frontModel === null && brainModel === null) {
    return {
      enabled: true,
      front: { model: null, thinking: { mode: "model_default" } },
      brain: { model: null, thinking: { mode: "model_default" } },
    };
  }
  if (frontModel === null || brainModel === null) {
    const sharedModel = frontModel ?? brainModel;
    const brainTargetEffort =
      frontModel !== null && brainModel === null ? frontEffort : brainEffort;
    return {
      enabled: true,
      front: { model: sharedModel, thinking: { mode: "off" } },
      brain: { model: sharedModel, thinking: effortThinking(brainTargetEffort) },
    };
  }
  return {
    enabled: true,
    front: { model: frontModel, thinking: effortThinking(frontEffort) },
    brain: { model: brainModel, thinking: effortThinking(brainEffort) },
  };
}

export function assistantThinkingSnapshotEffort(target: AssistantThinkingTarget): string | null {
  if (target.mode === "effort") return target.effort;
  if (target.mode === "off") return "off";
  return null;
}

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
    "Submit the final structured result of this brain task. Call once after your analysis: use kind='message' with the final deliverable for the foreground assistant, or kind='question' when Human input is required. The tool is private; the Human does not see this process or tool output.",
} as const;
