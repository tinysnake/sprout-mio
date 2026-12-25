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
export const SESSION_SUMMARY_MAX_OUTPUT_TOKENS = 5_000;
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
