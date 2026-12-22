import { join } from "node:path";
import { config } from "./config";

export function projectRepositoryPath(root: string, projectId: string, workDirectory?: string) {
  return join(root, workDirectory ?? projectId);
}

export function automaticProjectDirectory(projectId: string) {
  return join(".workspaces", projectId);
}

export function projectWorkspacePath(projectId: string, workDirectory?: string) {
  return join(config.SPROUT_REPO_DIR, workDirectory ?? automaticProjectDirectory(projectId));
}
