import { AGENT_SIDE, type AgentSide } from "../../contracts/agent-execution";
import type { ProjectContext } from "../../domain/access";
import { prepareInheritedResources } from "./skills";
import type { OpenSession } from "./protocol";

export async function resolveSideRuntime(
  side: AgentSide,
  projectId: string,
  ctx: ProjectContext,
): Promise<Pick<OpenSession, "resources">> {
  if (side === AGENT_SIDE.chat) return { resources: { kind: "disabled" } };
  return { resources: await prepareInheritedResources(projectId, ctx) };
}
