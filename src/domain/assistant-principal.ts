import { AGENT_SIDE } from "../contracts/agent-execution";
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import {
  agentInstance,
  agentProfile,
  agentRun,
  chatEffectiveMember,
  projectMember,
} from "../db/schema";
import type { ProjectContext } from "./access";
import { AssistantError } from "./assistant-errors";
import { getChat } from "./chat";

export function chatSidePrincipal(
  runId: string,
  userId: string,
  requestId: string,
  options: { watch?: boolean } = {},
) {
  const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get();
  const instance =
    run && db.select().from(agentInstance).where(eq(agentInstance.id, run.instanceId)).get();
  if (
    !run ||
    !instance ||
    run.side !== AGENT_SIDE.chat ||
    run.status !== "running" ||
    instance.chatId !== run.chatId ||
    instance.projectId !== run.projectId
  )
    throw new AssistantError("not_found");
  const ctx: ProjectContext = { userId, requestId };
  let current: ReturnType<typeof getChat>;
  try {
    current = getChat(run.chatId, ctx);
  } catch {
    throw new AssistantError("not_found");
  }
  if (current.projectId !== run.projectId || current.archivedAt)
    throw new AssistantError("not_found");
  const profile = db
    .select({ profile: agentProfile })
    .from(chatEffectiveMember)
    .innerJoin(agentProfile, eq(agentProfile.id, chatEffectiveMember.memberId))
    .innerJoin(
      projectMember,
      and(
        eq(projectMember.projectId, run.projectId),
        eq(projectMember.agentProfileId, agentProfile.id),
      ),
    )
    .where(
      and(
        eq(chatEffectiveMember.chatId, run.chatId),
        eq(chatEffectiveMember.memberKind, "agent"),
        eq(chatEffectiveMember.memberId, instance.agentProfileId),
        eq(agentProfile.chatSideEnabled, true),
        eq(agentProfile.createdBy, userId),
      ),
    )
    .get()?.profile;
  if (!profile || profile.id !== instance.agentProfileId) throw new AssistantError("not_found");
  if (current.kind !== "dm" && current.kind !== "crew") throw new AssistantError("not_found");
  if (options.watch) {
    if (
      !profile.chatSideAssistant ||
      current.kind !== "dm" ||
      current.owner.kind !== "human" ||
      current.owner.id !== userId
    )
      throw new AssistantError("not_found");
  }
  return { current, profile, run, ctx };
}
