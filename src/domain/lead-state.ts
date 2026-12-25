import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { agentProfile, project, projectMember } from "../db/schema";

export function isEligibleProjectAssistant(
  profile: Pick<
    typeof agentProfile.$inferSelect,
    "purpose" | "chatSideEnabled" | "chatSideAssistant"
  >,
): boolean {
  return profile.purpose === "assistant" && profile.chatSideEnabled && profile.chatSideAssistant;
}

export function resolveProjectAssistantLead(projectId: string): string | null {
  const row = db
    .select({
      id: agentProfile.id,
      purpose: agentProfile.purpose,
      chatSideEnabled: agentProfile.chatSideEnabled,
      chatSideAssistant: agentProfile.chatSideAssistant,
    })
    .from(project)
    .innerJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.agentProfileId, project.leadProfileId),
      ),
    )
    .innerJoin(agentProfile, eq(agentProfile.id, projectMember.agentProfileId))
    .where(eq(project.id, projectId))
    .get();
  return row && isEligibleProjectAssistant(row) ? row.id : null;
}
