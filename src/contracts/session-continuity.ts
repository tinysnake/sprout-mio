import { z } from "zod";
import type { PiRequestUsageReport } from "./pi-request-usage";

/** 主模型答复交回后，闲置多久可以发出摘要请求。 */
export const SESSION_SUMMARY_MIN_IDLE_MS = 25 * 60 * 1000;
/** 闲置窗口结束：超过后不再用失效的上下文做备用摘要。 */
export const SESSION_SUMMARY_WINDOW_END_MS = 28 * 60 * 1000;
/** 首版统一估算的缓存寿命；摘要发出时间与真实续聊都按它重新计时。 */
export const SESSION_CACHE_LIFETIME_MS = 30 * 60 * 1000;
/** 最近一次实际发给模型的输入（含缓存输入）达到该门槛才进入候选。 */
export const SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS = 100_000;
export const SESSION_SUMMARY_DETAILED_MAX_TOKENS = 3_000;
export const SESSION_SUMMARY_BRIEF_MAX_TOKENS = 1_000;
/** 预计可复用但实际仍重算的输入达到该值，标记复用异常。 */
export const SESSION_SUMMARY_REUSE_ANOMALY_TOKENS = 10_000;
export const SESSION_SUMMARY_MAX_OUTPUT_TOKENS = 12_000;
/** 本地确认未发出后的重试退避上限；只在 28 分钟窗口内生效。 */
export const SESSION_SUMMARY_UNSENT_RETRY_MAX_MS = 60_000;

export const SESSION_SUMMARY_SCHEDULE_STATES = [
  "scheduled",
  "dispatched",
  "completed",
  "failed",
  "skipped",
  "canceled",
] as const;
export type SessionSummaryScheduleState = (typeof SESSION_SUMMARY_SCHEDULE_STATES)[number];

export const SESSION_SUMMARY_STATUSES = ["dispatched", "completed", "failed"] as const;
export type SessionSummaryStatus = (typeof SESSION_SUMMARY_STATUSES)[number];

export const SESSION_SUMMARY_COVERAGE_POSITIONS = ["entry", "line"] as const;

export type SessionSummaryCoverage = {
  /** 可定位的最后一条 Pi session 记录；缺失或空串表示覆盖位置无法确认。 */
  entryId: string | null;
  /** 记录时间（ms）；无法确认时为 null。 */
  at: number | null;
  /** 可选的 JSONL 行号（从 1 开始）。 */
  line?: number | null;
};

export type SessionSummaryRunnerInput = {
  usageId: string;
  scheduleInstanceId: string;
  side: "working" | "chat";
  sessionId: string;
  chatId: string;
  projectId: string;
  replyRunId: string;
  instruction: string;
  maxOutputTokens: number;
  /** 当前摘要相对于紧邻上一代；尚无上一代时为 null。 */
  previousSessionId: string | null;
  /** 调用时读取当前上下文长度的注入点；无法本地核实时返回 null。 */
};

export type SessionSummaryRunnerOutcome = {
  /** 是否确认摘要请求已经进入模型调用。false 表示本地确认未发出，可在窗口内重试。 */
  requestSent: boolean;
  text?: string;
  reports?: readonly PiRequestUsageReport[];
  coverage?: SessionSummaryCoverage | null;
  errorCode?: string;
  errorMessage?: string;
};

/** 最近一轮原文（摘要已覆盖）与摘要后增量共用 8K tokens 预算。 */
export const SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS = 8_000;
/** 新 session 持久化交接材料的 custom entry 类型；不进入消息表。 */
export const SESSION_HANDOFF_ENTRY_TYPE = "sprout_session_handoff";

export const SESSION_SWITCH_DECISIONS = [
  "reuse_session",
  "switch_session",
  "fallback_original",
] as const;
export type SessionSwitchDecision = (typeof SESSION_SWITCH_DECISIONS)[number];

export type WakeUsageLink = {
  summaryId: string;
  wakeAt: number;
  switchDecision: SessionSwitchDecision;
};

const sessionHandoffCoverageSchema = z.object({
  entryId: z.string().min(1),
  at: z.number().int().nonnegative().nullable(),
  line: z.number().int().positive().nullable(),
});

const sessionHandoffGenerationSchema = z.object({
  generation: z.number().int().positive(),
  sessionId: z.string().min(1),
  startedAt: z.number().int().nonnegative().nullable(),
  replyEndedAt: z.number().int().nonnegative().nullable(),
  summaryId: z.string().min(1),
  summaryKind: z.enum(["detailed", "brief"]),
  summary: z.string().min(1),
  summaryTokens: z.number().int().nonnegative(),
  coverage: sessionHandoffCoverageSchema,
  relationPreviousSessionId: z.string().min(1).nullable(),
  relationScore: z.number().int().min(0).max(100).nullable(),
});

const sessionHandoffRecentMessageSchema = z.object({
  entryId: z.string().min(1),
  line: z.number().int().positive(),
  role: z.enum(["user", "assistant"]),
  timestamp: z.number().int().nonnegative().nullable(),
  text: z.string(),
});

const sessionHandoffIncrementEntrySchema = z.object({
  entryId: z.string().min(1),
  line: z.number().int().positive(),
  role: z.string().min(1),
  timestamp: z.number().int().nonnegative().nullable(),
  text: z.string(),
});

export const sessionHandoffSchema = z.object({
  version: z.literal(1),
  previousSessionId: z.string().min(1),
  summaryId: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  coverage: sessionHandoffCoverageSchema,
  generations: z.array(sessionHandoffGenerationSchema).min(1).max(3),
  recentRound: z.object({
    messages: z.array(sessionHandoffRecentMessageSchema).min(1),
    text: z.string().min(1),
    tokens: z.number().int().nonnegative(),
    originalTokens: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
  increment: z.object({
    entries: z.array(sessionHandoffIncrementEntrySchema),
    text: z.string(),
    tokens: z.number().int().nonnegative(),
    fromLine: z.number().int().positive().nullable(),
    toLine: z.number().int().positive().nullable(),
  }),
  recentAndIncrementTokens: z
    .number()
    .int()
    .nonnegative()
    .max(SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS),
  summaryTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  promptText: z.string().min(1),
});
export type SessionHandoff = z.infer<typeof sessionHandoffSchema>;
export type SessionHandoffGeneration = z.infer<typeof sessionHandoffGenerationSchema>;
export type SessionHandoffRecentMessage = z.infer<typeof sessionHandoffRecentMessageSchema>;
export type SessionHandoffIncrementEntry = z.infer<typeof sessionHandoffIncrementEntrySchema>;

export const wakeUsageLinkSchema = z.object({
  summaryId: z.string().min(1),
  wakeAt: z.number().int().nonnegative(),
  switchDecision: z.enum(SESSION_SWITCH_DECISIONS),
});
