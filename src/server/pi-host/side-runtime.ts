import { existsSync } from "node:fs";
import { AGENT_SIDE, type AgentSide } from "../../contracts/agent-execution";
import type { ProjectContext } from "../../domain/access";
import { resolveProjectExtensionPaths } from "../../domain/project-extension";
import { hostPiAgentDir, projectMcpConfigPath } from "../../lib/pi-instance-path";
import { prepareInheritedResources } from "./skills";
import type { OpenSession } from "./protocol";

export async function resolveSideRuntime(
  side: AgentSide,
  projectId: string,
  ctx: ProjectContext,
): Promise<Pick<OpenSession, "resources" | "projectExtensions" | "projectMcpConfigPath">> {
  const resources = await prepareInheritedResources(projectId, ctx);
  if (side === AGENT_SIDE.chat) return { resources, projectExtensions: [] };
  const projectExtensions = await resolveProjectExtensionPaths(projectId, hostPiAgentDir()).catch(
    () => {
      console.warn("[pi-host] Project 扩展目录无法解析，本次不加载 Project 扩展");
      return [];
    },
  );
  const mcpConfigPath = projectMcpConfigPath(projectId);
  return {
    resources,
    projectExtensions,
    ...(existsSync(mcpConfigPath) ? { projectMcpConfigPath: mcpConfigPath } : {}),
  };
}
