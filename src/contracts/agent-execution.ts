import { z } from "zod";

export const AGENT_SIDE = { chat: "chat", working: "working" } as const;
export const agentSideSchema = z.enum(AGENT_SIDE);
export type AgentSide = z.infer<typeof agentSideSchema>;

export type SideModel = { model: string | null; effort: string | null };
export type AgentExecutionProfile = SideModel & {
  chatSideEnabled: boolean;
  chatSideModel: string | null;
  chatSideEffort: string | null;
};

export function sideForChatRun(profile: AgentExecutionProfile): AgentSide {
  return profile.chatSideEnabled ? AGENT_SIDE.chat : AGENT_SIDE.working;
}

export function resolveSideModel(profile: AgentExecutionProfile, side: AgentSide): SideModel {
  if (side === AGENT_SIDE.chat) {
    if (!profile.chatSideEnabled) throw new Error("Agent profile 缺少对话侧配置");
    return { model: profile.chatSideModel, effort: profile.chatSideEffort };
  }
  if (!profile.chatSideEnabled || profile.model) {
    return { model: profile.model, effort: profile.effort };
  }
  return {
    model: profile.chatSideModel,
    effort: profile.chatSideModel ? profile.chatSideEffort : null,
  };
}
