import { z } from "zod";
import { appIdRefPattern, ID_PREFIXES } from "./ids";

const id = (prefix: (typeof ID_PREFIXES)[keyof typeof ID_PREFIXES]) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{8,16}$`));
const collabId = z.string().regex(appIdRefPattern(ID_PREFIXES.collab));

export const collabKindSchema = z.enum(["agent", "system", "brain"]);
export type CollabKind = z.infer<typeof collabKindSchema>;

export const collabSideSchema = z.enum(["initiator", "target"]);
export type CollabSide = z.infer<typeof collabSideSchema>;

export const collabEndpointKindSchema = z.enum(["agent", "crew"]);
export type CollabEndpointKind = z.infer<typeof collabEndpointKindSchema>;

/** 协作目标：直连一个 Project Agent，或投递给一个 Crew（由当前 Crew Lead 接收）。 */
export const collabTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("agent"), agentProfileId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("crew"), chatId: id(ID_PREFIXES.chat) }),
]);
export type CollabTarget = z.infer<typeof collabTargetSchema>;

export const collabCreateInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  target: collabTargetSchema,
  body: z.string().trim().min(1).max(8000),
  wake: z.boolean().optional(),
});
export type CollabCreateInput = z.infer<typeof collabCreateInputSchema>;

export const collabSendInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  collabChatId: collabId,
  body: z.string().trim().min(1).max(8000),
  wake: z.boolean().optional(),
});
export type CollabSendInput = z.infer<typeof collabSendInputSchema>;

export const collabParticipantSchema = z.strictObject({
  side: collabSideSchema,
  endpointKind: collabEndpointKindSchema,
  endpointProfileId: z.string().nullable(),
  entryChatId: id(ID_PREFIXES.chat),
});
export type CollabParticipant = z.infer<typeof collabParticipantSchema>;

export const collabDeliveryStatusSchema = z.enum([
  "recorded",
  "queued",
  "delivered",
  "waiting_lead",
  "invalid",
  "cancelled",
]);
export type CollabDeliveryStatus = z.infer<typeof collabDeliveryStatusSchema>;

export const collabWriteResultSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  collabChatId: collabId,
  messageId: id(ID_PREFIXES.message),
  messageIds: z.array(id(ID_PREFIXES.message)),
  deliveryStatus: collabDeliveryStatusSchema,
  targetProfileId: z.string().nullable(),
  reason: z.string().nullable(),
});
export type CollabWriteResult = z.infer<typeof collabWriteResultSchema>;

export const collabEntryCardSchema = z.strictObject({
  chatId: collabId,
  projectId: id(ID_PREFIXES.project),
  kind: collabKindSchema,
  title: z.string(),
  participantSide: collabSideSchema,
  counterpartLabel: z.string(),
  updatedAt: z.iso.datetime(),
  lastMessagePreview: z.string().nullable(),
  lastDeliveryStatus: collabDeliveryStatusSchema.nullable(),
});
export type CollabEntryCard = z.infer<typeof collabEntryCardSchema>;

export type CollabSummaryDelivery = {
  messageId: string;
  targetSide: CollabSide;
  status: CollabDeliveryStatus;
  attempts: number;
  targetProfileId: string | null;
  targetName: string | null;
  lastError: string | null;
  runId: string | null;
  runStatus: string | null;
  runError: string | null;
  nextAttemptAt: string | null;
  updatedAt: string;
};

export type CollabSummary = {
  projectId: string;
  chatId: string;
  kind: CollabKind;
  title: string;
  participants: CollabParticipant[];
  deliveries: CollabSummaryDelivery[];
};

export const systemEventCategorySchema = z.enum([
  "lease_contention",
  "worker_network",
  "model_upstream",
]);
export type SystemEventCategory = z.infer<typeof systemEventCategorySchema>;

export const systemEventStatusSchema = z.enum(["open", "acknowledged", "resolved"]);
export type SystemEventStatus = z.infer<typeof systemEventStatusSchema>;

export type CollabJsonValue =
  | string
  | number
  | boolean
  | null
  | CollabJsonValue[]
  | { [key: string]: CollabJsonValue };
const collabJsonValueSchema: z.ZodType<CollabJsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(collabJsonValueSchema),
    z.record(z.string(), collabJsonValueSchema),
  ]),
);
export const systemEventRefsSchema = z.object({
  machineId: z.string().optional(),
  leaseId: z.string().optional(),
  holderInstanceId: z.string().optional(),
  waiterInstanceId: z.string().optional(),
  runIds: z.array(z.string()).optional(),
  crewChatIds: z.array(z.string()).optional(),
  upstream: z.string().optional(),
});
export type SystemEventRefs = z.infer<typeof systemEventRefsSchema>;

export const systemEventSchema = z.strictObject({
  id: id(ID_PREFIXES.systemEvent),
  projectId: id(ID_PREFIXES.project),
  collabChatId: collabId,
  category: systemEventCategorySchema,
  scopeKey: z.string(),
  status: systemEventStatusSchema,
  impact: z.string(),
  summary: z.string(),
  detail: z.record(z.string(), collabJsonValueSchema),
  refs: systemEventRefsSchema,
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  delivery: z
    .strictObject({
      state: z.enum(["pending", "delivered", "waiting_lead"]),
      reason: z.string(),
      attempts: z.number().int(),
      messageId: z.string().nullable(),
      lastError: z.string().nullable(),
      nextAttemptAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    })
    .nullable()
    .optional(),
});
export type SystemEvent = z.infer<typeof systemEventSchema>;
export type SystemEventDelivery = NonNullable<SystemEvent["delivery"]>;

export const systemEventReportSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  category: systemEventCategorySchema,
  scopeKey: z.string().min(1).max(200),
  impact: z.string().min(1).max(500),
  summary: z.string().min(1).max(2000),
  detail: z.record(z.string(), collabJsonValueSchema).default({}),
  refs: systemEventRefsSchema.default({}),
});
export type SystemEventReport = z.infer<typeof systemEventReportSchema>;

export const systemEventIdInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  eventId: id(ID_PREFIXES.systemEvent),
});

/** 只有持久化观测能在 Lead 不可用时保留事实；首版默认值由可控时钟测试锁定。 */
export const UPSTREAM_FAILURE_WINDOW_MS = 5 * 60 * 1000;
export const UPSTREAM_FAILURE_MIN_RUNS = 3;
export const PENDING_WAKE_RETRY_BASE_MS = 30 * 1000;
export const PENDING_WAKE_RETRY_MAX_MS = 15 * 60 * 1000;

/** 上游故障分类：显式连接错误与上游暂时不可用；普通任务错误不进入共享故障。 */
export function classifyUpstreamFailure(input: {
  errorCode?: string | null;
  errorMessage?: string | null;
}): { upstream: string; safeSummary: string } | null {
  const text = `${input.errorCode ?? ""} ${input.errorMessage ?? ""}`.toLowerCase();
  const matched =
    /econnrefused|econnreset|etimedout|enotfound|fetch failed|network error|socket hang up|connection (?:error|closed|reset|refused|timed out)|upstream|service unavailable|temporarily unavailable|503|502|504|rate limit|overloaded/.test(
      text,
    );
  if (!matched) return null;
  const upstream = /anthropic|claude/.test(text)
    ? "anthropic"
    : /openai|gpt/.test(text)
      ? "openai"
      : /gemini|google/.test(text)
        ? "gemini"
        : /deepseek/.test(text)
          ? "deepseek"
          : "configured-upstream";
  const safeSummary =
    /econnrefused|connection refused|fetch failed|network error|socket hang up/.test(text)
      ? "上游连接失败"
      : /timed?out|504/.test(text)
        ? "上游临时不可用（超时）"
        : /503|service unavailable|temporarily unavailable|overloaded/.test(text)
          ? "上游临时不可用"
          : "上游请求失败";
  return { upstream, safeSummary };
}

export const collabEntriesInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  chatId: id(ID_PREFIXES.chat),
});
export type CollabEntriesInput = z.infer<typeof collabEntriesInputSchema>;
export const collabSummaryInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  collabChatId: id(ID_PREFIXES.collab),
});
export type CollabSummaryInput = z.infer<typeof collabSummaryInputSchema>;
export const systemEventListInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  status: systemEventStatusSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type SystemEventListInput = z.infer<typeof systemEventListInputSchema>;
