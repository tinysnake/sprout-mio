import { isAbsolute, join, resolve } from "node:path";
import { config } from "./config";

export function projectRepositoryPath(root: string, projectId: string, workDirectory?: string) {
  if (workDirectory && isAbsolute(workDirectory)) return resolve(workDirectory);
  return join(root, workDirectory ?? projectId);
}

export function automaticProjectDirectory(projectId: string) {
  return join(".workspaces", projectId);
}

/** 宿主机绝对路径是直接绑定的目录；相对路径仍以 Sprout 托管仓库根为基准。 */
export function projectWorkspacePath(projectId: string, workDirectory?: string) {
  if (workDirectory && isAbsolute(workDirectory)) return resolve(workDirectory);
  return join(config.SPROUT_REPO_DIR, workDirectory ?? automaticProjectDirectory(projectId));
}
