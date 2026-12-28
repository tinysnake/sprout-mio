import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectSourcePreview } from "../contracts/project-config";
import { gitRemoteInput } from "../contracts/project-config";
import type { EnvironmentKind } from "../contracts/environment";
import { config } from "../lib/config";
import { projectWorkspacePath } from "../lib/repository-path";
import { EnvironmentError } from "./environment";

function invalid(message: string): never {
  throw new EnvironmentError("validation_failed", message);
}

function homeDirectory(): string | undefined {
  const fromEnv = homedir();
  if (isAbsolute(fromEnv)) return fromEnv;
  try {
    const fromPasswd = userInfo().homedir;
    if (isAbsolute(fromPasswd)) return fromPasswd;
  } catch {
    // 用户数据库里查不到时仍按无法展开处理。
  }
  return undefined;
}

export function expandSource(source: string, home: string | undefined = homeDirectory()): string {
  if (source !== "~" && !source.startsWith("~/")) return source;
  if (!home || !isAbsolute(home)) invalid("无法确定当前用户主目录，请输入绝对路径。");
  return source === "~" ? home : join(home, source.slice(2));
}

/**
 * 项目来源可以绑定宿主机上的任意绝对路径，也可以继续使用相对 Sprout 仓库根目录的路径。
 * 只校验路径可解析、目标存在且是文件夹，不再要求目录位于托管根内。
 */
export function boundProjectPath(source: string): string {
  const expanded = expandSource(source.trim());
  if (!expanded || expanded.includes("\0") || /[\r\n]/.test(expanded)) {
    invalid("请输入项目文件夹路径或有效的 Git URL。");
  }
  if (expanded.includes("\\") || (!isAbsolute(expanded) && expanded.includes(":"))) {
    invalid("请输入项目文件夹路径或有效的 Git URL。");
  }
  let path: string;
  if (isAbsolute(expanded)) {
    path = resolve(expanded);
  } else {
    if (expanded.startsWith("~")) invalid("请输入项目文件夹路径或有效的 Git URL。");
    const root = resolve(config.SPROUT_REPO_DIR);
    path = resolve(root, expanded);
    const name = relative(root, path);
    if (
      !name ||
      name.startsWith(`..${sep}`) ||
      name === ".." ||
      isAbsolute(name) ||
      [".workspaces", ".clones"].includes(name.split(sep)[0])
    ) {
      invalid("相对路径必须位于 Sprout 仓库根目录内，或使用宿主机绝对路径。");
    }
  }
  try {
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
