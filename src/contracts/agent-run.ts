import { z } from "zod";
import type { RunAttentionFacts } from "./run-attention";
import { chatIdInput } from "./chat";
import { appIdPattern, ID_PREFIXES } from "./ids";
import type { FieldErrors } from "./project";
import type { RunRepoSnapshot } from "./repository";
import type { ProjectContext, Situation } from "./prompt";
import type { AppResult } from "./result";

export const AGENT_RUN_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "aborted",
  "interrupted",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/** 运行中活动的类别：只用于展示与图标，不参与 run 状态机。 */
export const RUN_ACTIVITY_KINDS = [
  "bash",
  "file",
  "mcp",
  "code_mode",
  "search",
  "remote",
  "task",
  "assistant",
  "web",
  "tool",
  "system",
] as const;
export type RunActivityKind = (typeof RUN_ACTIVITY_KINDS)[number];
export type RunActivityStatus = "running" | "done" | "error";

/** 一次 run 的工作记录上限，防止长 run 无限占用进程内存。 */
export const RUN_ACTIVITY_ENTRY_LIMIT = 200;
/** 输入行的投递态；cancelled 记录扇出后被成员变更或人类停止取消的输入。 */
export type RunInputDisposition = "pending" | "delivered" | "cancelled";
export type RunInputCancelReason =
  | "membership_revoked"
  | "human_stop"
  | "group_dissolved"
  | "task_context_changed"
  | "automation_context_changed"
  | "assistant_context_changed";

export type RunResourceSnapshot = {
  /** 宿主 skills 与 prompt templates 是否进入本轮 loader。 */
  inheritHostResources: boolean;
  /** 本轮 loader 的 agentDir：分身自己的受控目录，不是宿主 Pi 配置目录。 */
  agentDir: string;
  /** 宿主 Pi 配置目录：只用于凭据、模型目录与（开关打开时）skills/prompts。 */
  hostAgentDir: string;
  skillPaths: string[];
  promptPaths: string[];
  skills: string[];
  prompts: string[];
  themes: string[];
  contextFiles: string[];
  systemPromptChars: number;
};

export type RunConfigSnapshot = {
  model: string;
  provider: string;
  thinking: string;
  tools: string[];
  /** registry 里注册的全部工具（含未加入 allowlist、未声明给模型的）。 */
  registeredTools?: string[];
  extensions: string[];
  sessionId: string;
  sessionFile: string;
  cwd: string;
  sdkVersion: string;
  /** 大脑持久会话打开时是否已有 seed 标记（旧快照没有，可选）。 */
  brainHistorySeeded?: boolean;
  /**
   * 本轮 Pi resource loader 的实际装载结果与继承开关状态。
   * 旧快照没有这一段字段，读取侧可选。
   */
  resources?: RunResourceSnapshot;
  /** 本轮实际使用的仓库工作副本与 commit；Project 未配置仓库时缺省。 */
  repo?: RunRepoSnapshot;
  purpose?: "worker" | "assistant";
  side?: import("./agent-execution").AgentSide;
  /** 与 `profile` 平级，随配置快照落库；旧快照没有，读取侧可选。 */
  situation?: Situation;
  projectContext?: ProjectContext;
  profile: {
    purpose?: "worker" | "assistant";
    id: string;
    name: string;
    persona: string;
    description?: string;
    harness: "pi";
    model?: string;
    effort?: string;
    updatedAt: string;
  };
};

/**
 * 已结束 run 的完整工作记录。它只在收尾时随 run 行一起落库，之后不再变化；
 * 有产出消息的 run 由消息底部按 assistantMessageId 读取，没有产出消息的
 * 失败/中止 run 由状态面板的 latest 摘要带出。
 */
export type ChatRunActivity = {
  runId: string;
  instanceId: string;
  assistantMessageId: string;
  status: AgentRunStatus;
  attention?: RunAttentionFacts;
  activity: RunActivity;
};

export type AgentRun = {
  id: string;
  side: import("./agent-execution").AgentSide;
  instanceId: string;
  chatId: string;
  projectId: string;
  requestId: string;
  status: AgentRunStatus;
  queuedAt: string;
  startedAt?: string;
  settledAt?: string;
  stopReason?: string;
  errorCode?: string;
  errorMessage?: string;
  sessionId: string;
  configSnapshot?: RunConfigSnapshot;
  /** 收尾时的完整工作记录：与 status 一起写入，用于回看这一轮做过什么。 */
  activity?: RunActivity;
  attention?: RunAttentionFacts;
  assistantMessageId?: string;
};

export type AgentRunInput = {
  runId: string;
  messageId: string;
  disposition: RunInputDisposition;
  admittedAt?: string;
  deliveredAt?: string;
  cancelledAt?: string;
  cancelReason?: RunInputCancelReason;
};

export const runIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.run));

export const abortAgentRunInput = z.object({ runId: runIdSchema });
export const chatRunStateInput = chatIdInput;
export const chatRunSelectionInput = chatIdInput.extend({ runId: runIdSchema });
export const chatRunActivitiesInput = chatIdInput;

/**
 * 状态轮询需要的 run 字段：整行去掉 `configSnapshot`。
 * 配置快照只在诊断与验收里按需读，状态面板一个字段都不从它取。
 * `sessionFile` 是唯一从快照里提出来的值，验收脚本靠它定位 Pi 会话文件。
 */
export type ChatRunSummary = Omit<AgentRun, "configSnapshot"> & { sessionFile?: string };

/** 运行中 reply stream 快照。终态落库前丢弃（最终消息已承载全文）。 */
export type RunResponseStream = {
  /** 到目前为止聚合出的完整回复流文本（已剥离协议标记、逐块 trim、空块过滤、\n\n 连接）。 */
  text: string;
  updatedAt: string;
};

/** 一条正在执行或刚结束的工具步骤；`detail` 是给人看的一句话摘要。 */
export type RunActivityStep = {
  id: string;
  kind: RunActivityKind;
  /** 动作名，例如「Bash 命令」「读取文件」「MCP 调用」。 */
  label: string;
  /** 命令首行、文件路径、查询词等摘要；无法摘要时缺省。 */
  detail?: string;
  /** 原始工具名，保留用于诊断与去重。 */
  toolName?: string;
  startedAt: string;
  finishedAt?: string;
  status: RunActivityStatus;
  durationMs?: number;
};

/**
 * 运行中的工作记录。它与 `status` 并列，不改变状态枚举：
 * status 回答「这个 run 处于哪个生命周期」，activity 回答「这一秒在做什么」。
 * 同一 run 的非 assistant 工作记录归为一组，由界面默认收起、只露出最后一条。
 */
export type RunActivity = {
  /** 正在执行的步骤；没有工具在跑时为 null。 */
  current: RunActivityStep | null;
  /** 本 run 的工作记录，最新在前；保留完整历史，上限见 RUN_ACTIVITY_ENTRY_LIMIT。 */
  entries: RunActivityStep[];
  updatedAt: string;
  /** 仅运行中快照携带；历史落库 activity 没有该字段。 */
  responseStream?: RunResponseStream;
  /** 仅运行中快照携带：按事件顺序最近一次更新来自回复流还是工具活动，用于收起态二选一。缺省按 activity。 */
  latestKind?: "response_stream" | "activity";
};

/** 活动 run 回答「哪个分身在跑、跑到哪个状态」，并按需带上即时活动。 */
export type ChatRunActiveRun = {
  id: string;
  instanceId: string;
  status: AgentRunStatus;
  attention?: RunAttentionFacts;
  activity?: RunActivity;
};

export type ChatRunState = {
  enabled: boolean;
  /** 仍在排队或运行中的 run：每 tick 唯一需要观察的部分。 */
  active: ChatRunActiveRun[];
  /** 最近一条 run（任意状态）：状态标签、失败原因与输入投递态都读它。 */
  latest: ChatRunSummary | null;
  /** `latest` 的输入投递态。 */
  inputs: AgentRunInput[];
};

export type AgentRunResult<T> = AppResult<T> & { fieldErrors?: FieldErrors };
