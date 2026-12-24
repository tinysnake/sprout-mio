import { AGENT_SIDE, type AgentSide } from "../../contracts/agent-execution";
import { filterMemorySkillPaths } from "../../contracts/memory";
import { db } from "../../db";
import type { ProjectContext } from "../../domain/access";
import { config } from "../../lib/config";
import { resolveMemoryRuntime } from "../memory-runtime";
import { prepareInheritedResources } from "./skills";
import type { OpenSession } from "./protocol";

export async function resolveSideRuntime(
  side: AgentSide,
  projectId: string,
  ctx: ProjectContext,
): Promise<Pick<OpenSession, "memory" | "resources">> {
  if (side === AGENT_SIDE.chat) {
    return { memory: { state: "disabled" }, resources: { kind: "disabled" } };
  }
  const memory = resolveMemoryRuntime({
    db,
    projectId,
    dataDir: config.SPROUT_PI_DATA_DIR,
    env: process.env,
  });
  const resources = await prepareInheritedResources(projectId, ctx);
  return {
    memory,
    resources:
      resources.kind === "enabled"
        ? { ...resources, skillPaths: filterMemorySkillPaths(resources.skillPaths, memory.state) }
        : resources,
  };
}
