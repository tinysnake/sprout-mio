import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { projectProfile, repoCheckout } from "../db/schema";
import { environmentRootBase } from "./environment-root";
import { withGitBrokerLock } from "./git-broker";
import { LocalProviderError } from "./local-sandbox";

/**
 * A worktree target is a direct linked worktree of the Project's host repo checkout.
 * It shares the host checkout's Git common directory, config and origin; only Git
 * metadata operations are serialized through the broker lock.
 */
export type WorktreeProvision = {
  projectId: string;
  root: string;
  realRoot: string;
  branch: string;
  sourceCommonDir: string;
  dirty: boolean;
  /** True when an existing valid checkout was adopted instead of created by this call. */
  adopted: boolean;
};

export type WorktreeReleasePolicy = "keep" | "force_remove";

export type WorktreeReleaseOutcome = {
  state: "retained" | "destroyed";
  dirty: boolean;
};

export type WorktreeHealth = { state: "ready" | "missing" | "ambiguous"; detail: string | null };

export function worktreeProjectRoot(projectId: string): string {
  return join(environmentRootBase(), projectId);
}

export function worktreeRootFor(projectId: string, environmentId: string): string {
  return join(worktreeProjectRoot(projectId), environmentId, "worktree");
}

function refComponent(value: string): string {
  return value.replace(/[^A-Za-z0-9._/-]/g, "-");
}

/** Branch is validated as `prefix/project/target`; it never carries a user-supplied ref. */
export function worktreeBranchFor(projectId: string, environmentId: string): string {
  return `sprout/${refComponent(projectId)}/${refComponent(environmentId)}`;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || result.stdout || "").trim();
    throw new LocalProviderError(
      "machine_unavailable",
      `git ${args[0]} 失败：${detail.slice(0, 200)}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function gitResult(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: result.status === 0, stdout: (result.stdout ?? "").trim() };
}

function checkoutFor(projectId: string): typeof repoCheckout.$inferSelect {
  const checkout = db
    .select()
    .from(repoCheckout)
    .where(eq(repoCheckout.projectId, projectId))
    .get();
  if (!checkout || checkout.status !== "ready") {
    throw new LocalProviderError("machine_unavailable", "Project 没有可用的 repo checkout");
  }
  if (!existsSync(checkout.path)) {
    throw new LocalProviderError("machine_unavailable", "repo checkout 路径不存在");
  }
  if (checkout.commit.length === 0) {
    throw new LocalProviderError("machine_unavailable", "repo checkout 没有可用提交");
  }
  return checkout;
}

function sourceCommonDir(checkoutPath: string): string {
  const common = git(checkoutPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return canonicalPath(common);
}

type WorktreeEntry = { path: string; branch: string | null };

function listWorktrees(commonDir: string): WorktreeEntry[] {
  const raw = git(commonDir, ["worktree", "list", "--porcelain"]);
  const entries: WorktreeEntry[] = [];
  for (const block of raw.split("\n\n")) {
    let path: string | null = null;
    let branch: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      if (line.startsWith("branch ")) branch = line.slice("branch ".length);
    }
    if (path) entries.push({ path, branch });
  }
  return entries;
}

function branchExists(commonDir: string, branch: string): boolean {
  return gitResult(commonDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}

function isValidWorktree(root: string, commonDir: string): boolean {
  if (!existsSync(join(root, ".git"))) return false;
  if (gitResult(root, ["rev-parse", "--is-inside-work-tree"]).stdout !== "true") return false;
  const common = gitResult(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common.ok && canonicalPath(common.stdout) === canonicalPath(commonDir);
}

function currentBranch(root: string): string | null {
  const result = gitResult(root, ["symbolic-ref", "--short", "HEAD"]);
  return result.ok ? result.stdout : null;
}

function isEmptyDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory() && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/**
 * Reconcile an interrupted add or remove before deciding what to do:
 * orphan admin entries are pruned, a valid linked tree with a stale admin file is repaired,
 * and only then is a missing checkout re-added from the preserved branch or the source commit.
 */
function reconcileWorktree(input: {
  commonDir: string;
  root: string;
  branch: string;
  commit: string;
}): boolean {
  git(input.commonDir, ["worktree", "prune"]);
  const entry = listWorktrees(input.commonDir).find(
    (candidate) => canonicalPath(candidate.path) === canonicalPath(input.root),
  );
  if (existsSync(input.root) && !statSync(input.root).isDirectory()) {
    throw new LocalProviderError("conflict", "worktree 路径不是目录");
  }
  if (entry) {
    if (!isValidWorktree(input.root, input.commonDir)) {
      gitResult(input.commonDir, ["worktree", "repair", input.root]);
      if (!isValidWorktree(input.root, input.commonDir)) {
        throw new LocalProviderError("conflict", "worktree admin 文件不一致且无法修复");
      }
    }
    const branch = currentBranch(input.root);
    if (branch !== input.branch) {
      throw new LocalProviderError("conflict", `worktree 检出的分支不是 ${input.branch}`);
    }
    return true;
  }
  if (existsSync(input.root)) {
    gitResult(input.commonDir, ["worktree", "repair", input.root]);
    const repaired = listWorktrees(input.commonDir).find(
      (candidate) => canonicalPath(candidate.path) === canonicalPath(input.root),
    );
    if (repaired && isValidWorktree(input.root, input.commonDir)) {
      const branch = currentBranch(input.root);
      if (branch !== input.branch) {
        throw new LocalProviderError("conflict", `worktree 检出的分支不是 ${input.branch}`);
      }
      return true;
    }
    if (!isEmptyDirectory(input.root)) {
      throw new LocalProviderError("conflict", "worktree 目录存在但不是有效的 linked worktree");
    }
    rmSync(input.root, { recursive: true, force: true });
  }
  mkdirSync(dirname(input.root), { recursive: true, mode: 0o700 });
  if (branchExists(input.commonDir, input.branch)) {
    git(input.commonDir, ["worktree", "add", input.root, input.branch]);
  } else {
    git(input.commonDir, ["worktree", "add", "-b", input.branch, input.root, input.commit]);
  }
  return false;
}

/** Dirty means tracked, staged, untracked or ignored content exists; all of it blocks removal. */
export function worktreeDirty(root: string): boolean {
  const result = gitResult(root, [
    "status",
    "--porcelain=v1",
    "--ignored",
    "--untracked-files=all",
    "--",
    ".",
    ":(exclude).tmp",
  ]);
  return !result.ok || result.stdout.length > 0;
}

export function provisionWorktree(input: {
  projectId: string;
  environmentId: string;
}): WorktreeProvision {
  const checkout = checkoutFor(input.projectId);
  const commonDir = sourceCommonDir(checkout.path);
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, input.projectId))
    .get();
  const revision = profile?.environmentRevision ?? 1;
  const projectRoot = worktreeProjectRoot(input.projectId);
  return withGitBrokerLock(input.projectId, () => {
    const root =
      revision === 1
        ? worktreeRootFor(input.projectId, input.environmentId)
        : join(projectRoot, `source-${revision}`, input.environmentId, "worktree");
    const branch = worktreeBranchFor(input.projectId, input.environmentId);
    const adopted = reconcileWorktree({ commonDir, root, branch, commit: checkout.commit });
    const realRoot = canonicalPath(root);
    return {
      projectId: input.projectId,
      root,
      realRoot,
      branch,
      sourceCommonDir: commonDir,
      dirty: worktreeDirty(root),
      adopted,
    };
  });
}

/**
 * Removal never touches the source repository's branch ref. Release always keeps the
 * checkout; only an explicit destroy forces removal of a dirty tree.
 */
export function releaseWorktree(input: {
  projectId: string;
  environmentId: string;
  policy: WorktreeReleasePolicy;
  providerRef: Record<string, unknown> | null;
}): WorktreeReleaseOutcome {
  const ref = input.providerRef ?? {};
  const root =
    typeof ref.realRoot === "string"
      ? ref.realRoot
      : worktreeRootFor(input.projectId, input.environmentId);
  const commonDir = typeof ref.sourceCommonDir === "string" ? ref.sourceCommonDir : null;
  if (!commonDir || !existsSync(join(commonDir, "HEAD"))) {
    const dirty = existsSync(root) ? worktreeDirty(root) : false;
    if (input.policy === "keep") return { state: "retained", dirty };
    rmSync(root, { recursive: true, force: true });
    return { state: "destroyed", dirty: false };
  }
  return withGitBrokerLock(input.projectId, () => {
    const dirty = existsSync(root) ? worktreeDirty(root) : false;
    if (input.policy === "keep") return { state: "retained", dirty };
    if (existsSync(root)) {
      const removed = gitResult(commonDir, ["worktree", "remove", "--force", root]);
      if (!removed.ok) {
        if (input.policy === "force_remove") {
          rmSync(root, { recursive: true, force: true });
        } else {
          throw new LocalProviderError("conflict", "worktree 无法安全移除");
        }
      }
    }
    git(commonDir, ["worktree", "prune"]);
    return { state: "destroyed", dirty: false };
  });
}

/**
 * Read-only health check. A missing admin record triggers one repair under the broker lock;
 * if the linked tree still cannot be attested, the target is missing and needs a new acquire.
 */
export function worktreeHealthState(providerRef: Record<string, unknown> | null): WorktreeHealth {
  const ref = providerRef ?? {};
  const projectId = typeof ref.projectId === "string" ? ref.projectId : null;
  const commonDir = typeof ref.sourceCommonDir === "string" ? ref.sourceCommonDir : null;
  const root = typeof ref.realRoot === "string" ? ref.realRoot : null;
  if (!commonDir || !root)
    return { state: "missing", detail: "resource 缺少源仓库或 worktree 路径" };
  if (!existsSync(join(commonDir, "HEAD"))) {
    return { state: "missing", detail: "源仓库 Git 目录缺失" };
  }
  if (!existsSync(root)) return { state: "missing", detail: "worktree 目录不存在" };
  try {
    if (!statSync(root).isDirectory()) {
      return { state: "ambiguous", detail: "worktree 路径不是目录" };
    }
  } catch {
    return { state: "missing", detail: "worktree 目录不可读" };
  }
  if (isValidWorktree(root, commonDir)) return { state: "ready", detail: null };
  if (projectId) {
    try {
      withGitBrokerLock(projectId, () => {
        gitResult(commonDir, ["worktree", "prune"]);
        gitResult(commonDir, ["worktree", "repair", root]);
      });
    } catch {
      // Repair failure is reported as missing below, never as ready.
    }
  }
  return isValidWorktree(root, commonDir)
    ? { state: "ready", detail: null }
    : { state: "missing", detail: "worktree admin 文件不一致" };
}
