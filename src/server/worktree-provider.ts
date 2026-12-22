import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { projectProfile, repoCheckout } from "../db/schema";
import { environmentRootBase } from "./environment-root";
import { withGitBrokerLock } from "./git-broker";
import { LocalProviderError } from "./local-sandbox";

/**
 * A worktree target shares one provider-managed bare clone. Only Git metadata operations
 * are serialized; each linked worktree keeps its own writable checkout.
 */
export type WorktreeProvision = {
  projectId: string;
  root: string;
  realRoot: string;
  basePath: string;
  branch: string;
  sourceCommonDir: string;
  dirty: boolean;
};

export type WorktreeReleasePolicy = "keep" | "remove_if_clean" | "force_remove";

export type WorktreeReleaseOutcome = {
  state: "retained" | "destroyed";
  dirty: boolean;
};

export type WorktreeHealth = { state: "ready" | "missing" | "ambiguous"; detail: string | null };

export function worktreeProjectRoot(projectId: string): string {
  return join(environmentRootBase(), projectId);
}

export function baseClonePath(projectId: string): string {
  return join(worktreeProjectRoot(projectId), "base.git");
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
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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

function baseCommitRef(commit: string): string {
  return `refs/sprout/base/${commit.slice(0, 16)}`;
}

const SOURCE_MARKER = "sprout-source.json";

/** A base clone belongs to exactly one canonical source repository. */
function assertSourceIdentity(base: string, commonDir: string): void {
  const marker = join(base, SOURCE_MARKER);
  if (existsSync(marker)) {
    let recorded: { sourceCommonDir?: string };
    try {
      recorded = JSON.parse(readFileSync(marker, "utf8")) as { sourceCommonDir?: string };
    } catch {
      throw new LocalProviderError("conflict", "base clone 的源仓库标记不可读");
    }
    if (!recorded.sourceCommonDir || canonicalPath(recorded.sourceCommonDir) !== commonDir) {
      throw new LocalProviderError("conflict", "base clone 属于另一份源仓库，不能混用");
    }
    return;
  }
  writeFileSync(marker, JSON.stringify({ sourceCommonDir: commonDir }), { mode: 0o600 });
}

function ensureBaseClone(
  checkoutPath: string,
  commit: string,
  commonDir: string,
  base: string,
): string {
  mkdirSync(dirname(base), { recursive: true, mode: 0o700 });
  if (!existsSync(join(base, "HEAD"))) {
    if (existsSync(base)) {
      throw new LocalProviderError("conflict", "base clone 路径已被占用且不是 Git 仓库");
    }
    git(dirname(base), ["init", "--bare", base]);
  }
  assertSourceIdentity(base, commonDir);
  const ref = baseCommitRef(commit);
  const current = gitResult(base, ["rev-parse", "--verify", "--quiet", ref]);
  if (!current.ok || current.stdout !== commit) {
    // Push the exact commit instead of fetching by ref: a bound copy may be detached.
    git(checkoutPath, ["push", "--quiet", "--force", base, `${commit}:${ref}`]);
  }
  git(base, ["cat-file", "-e", `${commit}^{commit}`]);
  return canonicalPath(base);
}

type WorktreeEntry = { path: string; branch: string | null };

function listWorktrees(base: string): WorktreeEntry[] {
  const raw = git(base, ["worktree", "list", "--porcelain"]);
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

function branchExists(base: string, branch: string): boolean {
  return gitResult(base, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}

function isValidWorktree(root: string, base: string): boolean {
  if (!existsSync(join(root, ".git"))) return false;
  if (gitResult(root, ["rev-parse", "--is-inside-work-tree"]).stdout !== "true") return false;
  const common = gitResult(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common.ok && canonicalPath(common.stdout) === base;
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
 * and only then is a missing checkout re-added from the preserved branch or the imported commit.
 */
function reconcileWorktree(input: {
  base: string;
  root: string;
  branch: string;
  commit: string;
}): void {
  git(input.base, ["worktree", "prune"]);
  const entry = listWorktrees(input.base).find(
    (candidate) => canonicalPath(candidate.path) === canonicalPath(input.root),
  );
  if (existsSync(input.root) && !statSync(input.root).isDirectory()) {
    throw new LocalProviderError("conflict", "worktree 路径不是目录");
  }
  if (entry) {
    if (!isValidWorktree(input.root, input.base)) {
      gitResult(input.base, ["worktree", "repair", input.root]);
      if (!isValidWorktree(input.root, input.base)) {
        throw new LocalProviderError("conflict", "worktree admin 文件不一致且无法修复");
      }
    }
    const branch = currentBranch(input.root);
    if (branch !== input.branch) {
      throw new LocalProviderError("conflict", `worktree 检出的分支不是 ${input.branch}`);
    }
    return;
  }
  if (existsSync(input.root)) {
    // A pruned admin record can still be rebuilt from the linked tree's own `.git` file.
    gitResult(input.base, ["worktree", "repair", input.root]);
    const repaired = listWorktrees(input.base).find(
      (candidate) => canonicalPath(candidate.path) === canonicalPath(input.root),
    );
    if (repaired && isValidWorktree(input.root, input.base)) return;
    if (!isEmptyDirectory(input.root)) {
      throw new LocalProviderError("conflict", "worktree 目录存在但不是有效的 linked worktree");
    }
    rmSync(input.root, { recursive: true, force: true });
  }
  mkdirSync(dirname(input.root), { recursive: true, mode: 0o700 });
  if (branchExists(input.base, input.branch)) {
    git(input.base, ["worktree", "add", input.root, input.branch]);
  } else {
    git(input.base, ["worktree", "add", "-b", input.branch, input.root, input.commit]);
  }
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
  const basePath =
    revision === 1
      ? baseClonePath(input.projectId)
      : join(projectRoot, `source-${revision}`, "base.git");
  return withGitBrokerLock(input.projectId, () => {
    const base = ensureBaseClone(checkout.path, checkout.commit, commonDir, basePath);
    const root =
      revision === 1
        ? worktreeRootFor(input.projectId, input.environmentId)
        : join(projectRoot, `source-${revision}`, input.environmentId, "worktree");
    const branch = worktreeBranchFor(input.projectId, input.environmentId);
    reconcileWorktree({ base, root, branch, commit: checkout.commit });
    const realRoot = canonicalPath(root);
    return {
      projectId: input.projectId,
      root,
      realRoot,
      basePath: base,
      branch,
      sourceCommonDir: commonDir,
      dirty: worktreeDirty(root),
    };
  });
}

/** Project settings choose the worktree release policy; worktree defaults to keep. */
export function worktreeReleasePolicy(projectId: string): WorktreeReleasePolicy {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, projectId))
    .get();
  if (!profile) return "keep";
  try {
    const settings = JSON.parse(profile.environmentSettingsJson) as { release?: unknown };
    if (settings.release === "remove_if_clean" || settings.release === "force_remove") {
      return settings.release;
    }
  } catch {
    // Fall through to keep.
  }
  return "keep";
}

/**
 * Removal never touches the base clone or the branch ref. A dirty tree under
 * `remove_if_clean` is retained, so the next acquire can report `dirty: true`.
 */
export function releaseWorktree(input: {
  projectId: string;
  environmentId: string;
  policy: WorktreeReleasePolicy;
  providerRef: Record<string, unknown> | null;
}): WorktreeReleaseOutcome {
  const ref = input.providerRef ?? {};
  const base = typeof ref.baseClone === "string" ? ref.baseClone : baseClonePath(input.projectId);
  const root =
    typeof ref.realRoot === "string"
      ? ref.realRoot
      : worktreeRootFor(input.projectId, input.environmentId);
  if (!existsSync(join(base, "HEAD"))) {
    // Without the base clone no Git check can attest a clean tree, so only force_remove may
    // discard it; remove_if_clean keeps the checkout instead of guessing.
    const dirty = existsSync(root) ? worktreeDirty(root) : false;
    if (input.policy === "keep" || (input.policy === "remove_if_clean" && dirty)) {
      return { state: "retained", dirty };
    }
    rmSync(root, { recursive: true, force: true });
    return { state: "destroyed", dirty: false };
  }
  return withGitBrokerLock(input.projectId, () => {
    const dirty = existsSync(root) ? worktreeDirty(root) : false;
    if (input.policy === "keep") return { state: "retained", dirty };
    if (input.policy === "remove_if_clean" && dirty) return { state: "retained", dirty };
    if (existsSync(root)) {
      const removed = gitResult(base, [
        "worktree",
        "remove",
        ...(input.policy === "force_remove" ? ["--force"] : []),
        root,
      ]);
      if (!removed.ok) {
        if (input.policy === "force_remove") {
          rmSync(root, { recursive: true, force: true });
        } else {
          throw new LocalProviderError("conflict", "worktree 无法安全移除");
        }
      }
    }
    git(base, ["worktree", "prune"]);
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
  const base = typeof ref.baseClone === "string" ? ref.baseClone : null;
  const root = typeof ref.realRoot === "string" ? ref.realRoot : null;
  if (!base || !root)
    return { state: "missing", detail: "resource 缺少 base clone 或 worktree 路径" };
  if (!existsSync(join(base, "HEAD"))) return { state: "missing", detail: "base clone 缺失" };
  if (!existsSync(root)) return { state: "missing", detail: "worktree 目录不存在" };
  try {
    if (!statSync(root).isDirectory()) {
      return { state: "ambiguous", detail: "worktree 路径不是目录" };
    }
  } catch {
    return { state: "missing", detail: "worktree 目录不可读" };
  }
  if (isValidWorktree(root, canonicalPath(base))) return { state: "ready", detail: null };
  if (projectId) {
    try {
      withGitBrokerLock(projectId, () => {
        gitResult(base, ["worktree", "prune"]);
        gitResult(base, ["worktree", "repair", root]);
      });
    } catch {
      // Repair failure is reported as missing below, never as ready.
    }
  }
  return isValidWorktree(root, canonicalPath(base))
    ? { state: "ready", detail: null }
    : { state: "missing", detail: "worktree admin 文件不一致" };
}
