import type { ChatActiveRun, ChatSession } from "../contracts/chat";
import type { ProjectContext } from "./access";
import { getAgentProfile } from "./agent";
import { listAgentRunInputs, listAgentRuns } from "./agent-run";
import { actorFromContext } from "./chat-actor";
import { chatGovernanceFacts } from "./chat-capabilities";
import {
  ChatError,
  chatGovernanceScope,
  getChat,
  listChatMembers,
  listInstancesForChat,
} from "./chat";

export function getChatSession(chatId: string, ctx: ProjectContext): ChatSession {
  const chat = getChat(chatId, ctx);
  const governance = chatGovernanceFacts(chatGovernanceScope(chat), actorFromContext(ctx));
  const members = listChatMembers(chatId, ctx);
  const instances = listInstancesForChat(chatId, ctx);
  if (chat.kind === "dm") {
    const instance = instances.at(0);
    // DM 建立时就在同一事务里建好唯一分身；缺失说明数据被破坏，不静默返回半截视图。
    if (!instance) throw new ChatError("not_found", "对话分身不存在");
    return { kind: "dm", chat, instance, governance };
  }
  const activeRuns = activeRunByInstance(chatId, ctx);
  const participants = instances.map((instance) => {
    const active = activeRuns.get(instance.id);
    return {
      instanceId: instance.id,
      agentProfileId: instance.agentProfileId,
      profileName: getAgentProfile(instance.agentProfileId, ctx).name,
      ...(active ? { activeRun: active } : {}),
    };
  });
  if (chat.kind === "collab") {
    return { kind: "collab", chat, members, instances: participants, governance };
  }
  return { kind: "crew", chat, members, instances: participants, governance };
}

/**
 * 本会话每个分身的活跃 run：一次 `listAgentRuns` 取齐后按 instance 收口，不在分身循环里逐条查库。
 * 同一分身至多一条活跃 run，由 `agent_run_one_active_instance` 局部唯一索引保证。
 */
function activeRunByInstance(chatId: string, ctx: ProjectContext): Map<string, ChatActiveRun> {
  const active = listAgentRuns(chatId, ctx).filter(
    (run) => run.status === "queued" || run.status === "running",
  );
  return new Map(
    active.map((run) => [
      run.instanceId,
      {
        runId: run.id,
        status: run.status as ChatActiveRun["status"],
        queuedAt: run.queuedAt,
        pendingInputs: listAgentRunInputs(run.id, ctx).filter(
          (input) => input.disposition === "pending",
        ).length,
      },
    ]),
  );
}
