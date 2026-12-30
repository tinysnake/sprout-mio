import { z } from "zod";
import type { RunAttentionFacts } from "./run-attention";
import { chatIdInput } from "./chat";
import { appIdPattern, ID_PREFIXES } from "./ids";
import type { FieldErrors } from "./project";
import type { RunRepoSnapshot } from "./repository";
import type { ProjectContext, Situation } from "./prompt";
import type { AppResult } from "./result";
import type { InheritedResources } from "./skill";
import type { ChatSideContext } from "./chat-side";
import type { SessionHandoff, WakeUsageLink } from "./session-continuity";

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
  /** 本轮有效 skills 与 Profile prompt templates 是否进入 loader。 */
  resourcesEnabled: boolean;
  /** 本轮 loader 的 agentDir：分身自己的受控目录，不是宿主 Pi 配置目录。 */
  agentDir: string;
  /** 宿主 Pi agentDir：只提供全局安装的 Pi SDK/version。 */
  hostAgentDir: string;
  /** 本轮 Project Pi profile 目录（settings/扩展/prompts）；旧快照没有，读取侧按 projectId 回退。 */
  profileDir?: string;
  /** 本轮账号 Pi provider 目录（auth/models/models-store）；旧快照没有，读取侧按 Project 所有者回退。 */
  providerDir?: string;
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
  /** 工作侧会话打开时已存在的 seed 标记，供历史快照读取。 */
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
  /** 本轮 open 时的资源与上下文输入；系统生成的摘要请求复用它来保持原请求前缀。 */
  resourcesInput?: InheritedResources;
  projectExtensions?: string[];
  projectMcpConfigPath?: string;
  projectLead?: boolean;
  chatSide?: ChatSideContext;
  /** 新 session 带入的上一代交接材料；旧快照可缺省。 */
  handoff?: SessionHandoff;
  /** 本轮唤醒与摘要记录关联的待写入信息；首次业务请求用量落库时幂等补齐。 */
  wakeUsageLink?: WakeUsageLink;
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
 * 有产出消息的 run 由消息底部按 assistantMessageId 读取；小助理 DM 的
 * 工作侧成功没有 assistantMessageId，按 originRunId 挂到来源 chat-side 回复，
 * 保留自己的回复流。没有产出消息的失败/中止 run 由状态面板的 latest 摘要带出。
 */
export type ChatRunActivity = {
  runId: string;
  instanceId: string;
  /** 小助理工作侧成功没有最终消息时为缺省。 */
  assistantMessageId?: string;
  /** 小助理 DM 的工作侧 run 记录来源 chat-side run；其他 run 缺省。 */
  originRunId?: string;
  /** 所属运行侧；活动与回复流按侧区分。 */
  side?: import("./agent-execution").AgentSide;
  /** 用于与活动行一起按交办顺序排列。 */
  queuedAt?: string;
  status: AgentRunStatus;
  attention?: RunAttentionFacts;
  activity: RunActivity;
};

export type AgentRun = {
  id: string;
  side: import("./agent-execution").AgentSide;
  /** 小助理 DM 工作侧 run 的来源 chat-side run ID；其他 run 可空。 */
  originRunId?: string;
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

/** 运行中 reply stream 快照；小助理工作侧成功没有最终消息时随历史记录保留。 */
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
  /** 运行中快照携带；没有最终消息的工作侧成功记录也保留作独立回复流。 */
  responseStream?: RunResponseStream;
  /** 仅运行中快照携带：按事件顺序最近一次更新来自回复流还是工具活动，用于收起态二选一。缺省按 activity。 */
  latestKind?: "response_stream" | "activity";
};

/** 活动 run 回答「哪个分身在跑、跑到哪个状态」，并按需带上即时活动。 */
export type ChatRunActiveRun = {
  id: string;
  /** 所属运行侧；对话侧与工作侧可同时活动，按侧分别展示与取消。 */
  side: import("./agent-execution").AgentSide;
  /** 小助理 DM 工作侧 run 的来源 chat-side run ID；其他 run 可空。 */
  originRunId?: string;
  queuedAt?: string;
  instanceId: string;
  status: AgentRunStatus;
  attention?: RunAttentionFacts;
  activity?: RunActivity;
};

/** 单个运行侧的事实，对话侧与工作侧各自独立，互不覆盖。 */
export type ChatRunSideState = {
  latest: ChatRunSummary | null;
  active: ChatRunActiveRun[];
  inputs: AgentRunInput[];
};

export type ChatRunState = {
  enabled: boolean;
  /** 仍在排队或运行中的 run：每 tick 唯一需要观察的部分。 */
  active: ChatRunActiveRun[];
  /** 最近一条 run（任意状态）：状态标签、失败原因与输入投递态都读它。 */
  latest: ChatRunSummary | null;
  /** `latest` 的输入投递态。 */
  inputs: AgentRunInput[];
  /**
   * 按 side 区分的事实：对话侧与工作侧各自持有 latest/active/inputs。
   * 顶层 latest/active/inputs 保持给单侧读取者（普通 Agent DM、路由与验收脚本）。
   */
  sides?: Record<import("./agent-execution").AgentSide, ChatRunSideState>;
};

export type AgentRunResult<T> = AppResult<T> & { fieldErrors?: FieldErrors };
