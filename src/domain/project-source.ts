import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ProjectSourcePreview } from "../contracts/project-config";
import { gitRemoteInput } from "../contracts/project-config";
import type { EnvironmentKind } from "../contracts/environment";
import { config } from "../lib/config";
import { projectWorkspacePath } from "../lib/repository-path";
import { EnvironmentError } from "./environment";

function invalid(message: string): never {
  throw new EnvironmentError("validation_failed", message);
}

export function boundProjectPath(source: string): string {
  if (source.includes("\\") || source.includes(":") || source.startsWith("~")) {
    invalid("请输入项目文件夹路径或有效的 Git URL。");
  }
  const root = resolve(config.SPROUT_REPO_DIR);
  const path = resolve(root, source);
  const name = relative(root, path);
  if (
    !name ||
    name.startsWith(`..${sep}`) ||
    name === ".." ||
    isAbsolute(name) ||
    [".workspaces", ".clones"].includes(name.split(sep)[0])
  ) {
    invalid("请选择 Sprout 仓库根目录内的项目文件夹。");
  }
  try {
    let cursor = root;
    for (const part of name.split(sep)) {
      cursor = resolve(cursor, part);
      if (lstatSync(cursor).isSymbolicLink()) invalid("项目文件夹路径不能经过符号链接。");
    }
    if (!statSync(path).isDirectory()) invalid("项目来源必须是文件夹。");
    return path;
  } catch (error) {
    if (error instanceof EnvironmentError) throw error;
    invalid("项目文件夹不存在或无法访问。");
  }
}

export function projectDirectoryIsGit(path: string): boolean {
  const result = spawnSync("git", ["-C", path, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    timeout: 5000,
  });
  return result.status === 0 && realpathSync(path) === result.stdout.trim();
}

export function projectDirectoryHasCommit(path: string): boolean {
  return (
    spawnSync("git", ["-C", path, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      timeout: 5000,
      stdio: "ignore",
    }).status === 0
  );
}

export function inspectProjectSource(
  projectId: string,
  source: string,
  kind: EnvironmentKind,
): ProjectSourcePreview {
  const direct = gitRemoteInput.safeParse(source);
  if (direct.success) return { kind: "remote" as const, url: direct.data };
  const remoteMode = kind === "container" || kind === "remote_machine";
  if (remoteMode && !source) return { kind: "needs_remote" as const };
  const path = source ? boundProjectPath(source) : projectWorkspacePath(projectId);
  const repository = existsSync(path) && projectDirectoryIsGit(path);
  if (remoteMode) {
    const origin = repository
      ? spawnSync("git", ["-C", path, "remote", "get-url", "origin"], {
          encoding: "utf8",
          timeout: 5000,
        })
      : undefined;
    const remote = gitRemoteInput.safeParse(
      origin?.status === 0 ? origin.stdout.trim() : undefined,
    );
    return remote.success
      ? { kind: "remote" as const, url: remote.data }
      : { kind: "needs_remote" as const };
  }
  if (kind === "worktree" && !repository) return { kind: "needs_init" as const, path };
  return { kind: "directory" as const, path: source ? path : undefined };
}

export function initializeProjectDirectory(path: string, create: boolean): void {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (projectDirectoryIsGit(path)) return;
  try {
    execFileSync("git", ["-C", path, "init", "--quiet"], { timeout: 5000, stdio: "pipe" });
  } catch {
    invalid("无法在项目文件夹中初始化 Git。");
  }
}
