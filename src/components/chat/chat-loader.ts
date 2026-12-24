import type { AgentProfile, AgentResult, ProjectMember } from "../../contracts/agent";
import type {
  AgentRunResult,
  ChatRunActivity,
  ChatRunState,
  ChatRunSummary,
} from "../../contracts/agent-run";
import type {
  AgentInstance,
  Chat,
  ChatMember,
  ChatResult,
  ChatSession,
  MessageWindow,
} from "../../contracts/chat";
import type { ChatInfoView, InfoHubResult, ProjectInfoHub } from "../../contracts/info-hub";
import type { TurnContextReadResult } from "../../contracts/turn-context";
import type { AppError, AppResult } from "../../contracts/result";
import type { ExecutionView } from "../../contracts/remote";
import type { MachineDetail } from "../../contracts/machine";
import type { LeaseView } from "../../contracts/lease";

/** 列表里的每条对话关联的参与分身；群与频道可以有多条，DM 一条。 */
export type ChatAgent = { chatId: string; agentProfileId?: string };

/** 父 Chats 路由的列表数据：列表与详情共用，详情不再单独取一次列表。 */
export type ChatsLoaderData = {
  chats: AppResult<Chat[]>;
  members: AppResult<ProjectMember[]>;
  profiles: AppResult<AgentProfile[]>;
  chatAgents: ChatAgent[];
  infoHub: AppResult<ProjectInfoHub>;
};

export type ChatMachineFacts = {
  projectId: string;
  machines: MachineDetail[];
  leases: readonly LeaseView[];
  executions: readonly ExecutionView[];
  holderNames?: Readonly<Record<string, string>>;
  /** 挂靠目标与领取者显示用的权威名称（Info Hub 摘要与 Agent 列表）。 */
  chatNames?: Readonly<Record<string, string>>;
  chatKinds?: Readonly<Record<string, "dm" | "crew" | "delegation" | "thread" | "collab">>;
  agentNames?: Readonly<Record<string, string>>;
};

/** 详情数据：会话读模型与消息 / Info Hub / run 状态各自带成功或失败，逐块呈现。 */
export type ChatDetailLoaderData =
  | { ok: false; error: AppError }
  | {
      ok: true;
      session: ChatSession;
      members: ChatResult<ChatMember[]>;
      /** 首屏读最新一页，同时带回增量读与向更早翻页的游标。 */
      messages: ChatResult<MessageWindow>;
      profile: AgentResult<AgentProfile> | null;
      info: ChatResult<ChatInfoView>;
      /**
       * 轮初快照按明确 runId 读：`null` 表示这条 Chat 还没有任何 run，连可读的 runId 都没有；
       * `not_captured` 表示这个 run 还没被宿主捕获。两者都不是错误，也不伪造快照。
       */
      turnContext: InfoHubResult<TurnContextReadResult> | null;
      runState: AgentRunResult<ChatRunState>;
      selectedRun?: AgentRunResult<ChatRunSummary> | null;
      /** 已结束 run 的工作记录，按 assistantMessageId 归属到消息底部。 */
      runActivities: AgentRunResult<ChatRunActivity[]>;
      skills: ChatResult<import("../../contracts/skill").ChatSkillChoices>;
      childSessions?: AppResult<import("../../contracts/child-sessions").ChildSessionsRail>;
      collabSummary?: AppResult<import("../../contracts/collab").CollabSummary>;
      systemEvents?: AppResult<import("../../contracts/collab").SystemEvent[]>;
      brainCollab?: AppResult<
        import("../../contracts/assistant-brain-collab").AssistantBrainCollabView
      >;
    };

/** 分身身份优先取 instance 的 profile，其次取成员表里的 agent 成员。 */
export function resolveAgentProfileId(
  instances: ChatResult<AgentInstance[]>,
  members: ChatResult<ChatMember[]>,
): string | undefined {
  const fromInstance = instances.ok ? instances.data[0]?.agentProfileId : undefined;
  if (fromInstance) return fromInstance;
  if (!members.ok) return undefined;
  return members.data.find((member) => member.memberKind === "agent")?.memberId;
}

/** 展示名来自 profile；profile 缺失或失败时退回 id 或通用名。 */
export function agentDisplayName(
  profile: AgentResult<AgentProfile> | null,
  fallback?: string,
): string {
  if (profile?.ok) return profile.data.name;
  return fallback ?? "Agent";
}
