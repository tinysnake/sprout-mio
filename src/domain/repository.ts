import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ProjectRepoState,
  RepoCheckout,
  RepoErrorCode,
  RepoProvenance,
  RepoSourceKind,
  RunRepoSnapshot,
} from "../contracts/repository";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import {
  agentRun,
  chat,
  diagnosticEvent,
  projectEnvironment,
  repoCheckout,
  repoProvenance,
} from "../db/schema";
import { config } from "../lib/config";
import { directorySizeBytes, GitOpError, runGit, withRepoLock } from "../server/git";
import { assertProjectAccess } from "./access";
import type { ProjectContext } from "./access";
import { ProjectAccessError } from "./access";
import type { ProjectProfile } from "../contracts/project-config";
import { getProjectProfile } from "./project-config";
import { projectRepositoryPath, projectWorkspacePath } from "../lib/repository-path";
import {
  boundProjectPath,
  projectDirectoryHasCommit,
  projectDirectoryIsGit,
} from "./project-source";

export class RepositoryError extends Error {
  constructor(
    readonly code: RepoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RepositoryError";
  }
}

export type RepositoryHooks = {
  beforeGitOp?: (op: string) => void | Promise<void>;
  afterGitOp?: (op: string) => void;
};

export type PreparedRepo = {
  checkoutId: string;
  projectId: string;
  path: string;
  source: string;
  sourceKind: RepoSourceKind;
  ref: string;
  commit: string;
  fresh: boolean;
  sizeBytes: number;
  fetchedAt?: Date;
};

function wrap(error: unknown, fallback: RepoErrorCode): RepositoryError {
  if (error instanceof RepositoryError) return error;
  if (error instanceof GitOpError) return new RepositoryError(error.code, error.message);
  return new RepositoryError(fallback, "Git 工作副本准备失败");
}

async function git(op: string[], hooks: RepositoryHooks): Promise<string> {
  await hooks.beforeGitOp?.(op[0]);
  try {
    const { stdout } = await runGit(op);
    hooks.afterGitOp?.(op[0]);
    return stdout.trim();
  } catch (error) {
    throw wrap(error, "repo_git_failed");
  }
}

function markPreparing(projectId: string): void {
  db.update(repoCheckout)
    .set({ status: "preparing", updatedAt: new Date() })
    .where(eq(repoCheckout.projectId, projectId))
    .run();
}

function upsertCheckout(row: {
  projectId: string;
  path: string;
  sourceKind: RepoSourceKind;
  source: string;
  ref: string;
  commit: string;
  sizeBytes: number;
  fetchedAt?: Date;
}): RepoCheckout {
  const now = new Date();
  const existing = db
    .select()
    .from(repoCheckout)
    .where(eq(repoCheckout.projectId, row.projectId))
    .get();
  const fetchedAt = row.fetchedAt ?? existing?.fetchedAt ?? undefined;
  const updated = db
    .insert(repoCheckout)
    .values({
      id: existing?.id ?? newId(ID_PREFIXES.repoCheckout),
      ...row,
      fetchedAt,
      resolvedAt: now,
      status: "ready",
    })
    .onConflictDoUpdate({
      target: repoCheckout.projectId,
      set: { ...row, fetchedAt, resolvedAt: now, status: "ready", updatedAt: now },
    })
    .returning()
    .get();
  return toCheckout(updated);
}

function toCheckout(row: typeof repoCheckout.$inferSelect): RepoCheckout {
  return {
    id: row.id,
    projectId: row.projectId,
    path: row.path,
    sourceKind: row.sourceKind,
    source: row.source,
    ref: row.ref,
    commit: row.commit,
    resolvedAt: row.resolvedAt.toISOString(),
    sizeBytes: row.sizeBytes,
    status: row.status,
    updatedAt: row.updatedAt.toISOString(),
    ...(row.fetchedAt ? { fetchedAt: row.fetchedAt.toISOString() } : {}),
  };
}

async function prepareWorkingCopy(
  projectId: string,
  ctx: ProjectContext,
  profile: { gitRemote?: string; defaultBranch: string; workDirectory?: string },
  hooks: RepositoryHooks,
): Promise<PreparedRepo> {
  const managedRoot = config.SPROUT_REPO_DIR;
  const sourceKind: RepoSourceKind =
    profile.workDirectory || !profile.gitRemote ? "bound_copy" : "managed_clone";
  let path =
    sourceKind === "bound_copy"
      ? profile.workDirectory
        ? boundProjectPath(profile.workDirectory)
        : projectWorkspacePath(projectId)
      : projectRepositoryPath(managedRoot, projectId);
  const source = profile.gitRemote ?? path;
  if (sourceKind === "managed_clone" && existsSync(path)) {
    const origin = existsSync(join(path, ".git"))
      ? await git(["-C", path, "remote", "get-url", "origin"], hooks)
      : undefined;
    if (origin !== source) {
      const suffix = createHash("sha256").update(source).digest("hex").slice(0, 24);
      path = join(managedRoot, ".clones", projectId, suffix);
    }
  }
  markPreparing(projectId);

  let cloned = false;
  let fresh = false;
  let fetchedAt: Date | undefined;
  let ref: string;
  let commit: string;

  if (sourceKind === "bound_copy") {
    commit = await git(["-C", path, "rev-parse", "--verify", "HEAD"], hooks).catch((error) => {
      if (error instanceof RepositoryError && error.code === "repo_ref_not_found") {
        throw new RepositoryError(
          "repo_workdir_invalid",
          "请在项目文件夹中创建首个 Git 提交，再获取工作副本。",
        );
      }
      throw error;
    });
    if (profile.gitRemote) {
      await git(["-C", path, "fetch", profile.gitRemote, profile.defaultBranch], hooks);
      fetchedAt = new Date();
    }
    ref = await git(["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], hooks);
  } else {
    const isManagedRepo = existsSync(join(path, ".git"));
    if (!isManagedRepo) {
      if (existsSync(path)) {
        throw new RepositoryError(
          "repo_workdir_invalid",
          `托管目录已存在且缺少 Git 元数据：${path}`,
        );
      }
      mkdirSync(dirname(path), { recursive: true });
      await git(
        ["clone", "--branch", profile.defaultBranch, "--single-branch", source, path],
        hooks,
      );
      cloned = true;
      fresh = true;
    } else {
      const origin = await git(["-C", path, "remote", "get-url", "origin"], hooks);
      if (origin !== source) {
        throw new RepositoryError(
          "repo_workdir_invalid",
          `托管目录已有另一仓库的工作副本：${path}`,
        );
      }
      await git(["-C", path, "fetch", "origin", profile.defaultBranch], hooks);
      const current = await git(["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], hooks);
      if (current !== profile.defaultBranch) {
        const branches = await git(
          ["-C", path, "branch", "--list", "--format=%(refname:short)", profile.defaultBranch],
          hooks,
        );
        await git(
          [
            "-C",
            path,
            "switch",
            ...(branches ? [profile.defaultBranch] : ["-c", profile.defaultBranch, "FETCH_HEAD"]),
          ],
          hooks,
        );
      }
      await git(["-C", path, "merge", "--ff-only", "FETCH_HEAD"], hooks);
      fresh = true;
    }
    if (fresh) fetchedAt = new Date();
    ref = await git(["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], hooks);
    commit = await git(["-C", path, "rev-parse", "HEAD"], hooks);
  }

  const sizeBytes = directorySizeBytes(path);
  if (sizeBytes > config.SPROUT_REPO_MAX_BYTES) {
    if (cloned) rmSync(path, { recursive: true, force: true });
    throw new RepositoryError(
      "repo_disk_limit",
      `工作副本占用 ${sizeBytes} 字节，超过上限 ${config.SPROUT_REPO_MAX_BYTES} 字节` +
        (cloned ? "，半成品已清理" : ""),
    );
  }

  const checkout = sqlite
    .transaction(() => {
      const saved = upsertCheckout({
        projectId,
        path,
        sourceKind,
        source,
        ref,
        commit,
        sizeBytes,
        ...(fetchedAt ? { fetchedAt } : {}),
      });
      db.insert(diagnosticEvent)
        .values({
          id: newId(ID_PREFIXES.diagnostic),
          at: new Date(),
          level: "info",
          event: "repository.prepared",
          requestId: ctx.requestId,
          projectId,
          message: `工作副本已就绪：${sourceKind} ${commit}`,
        })
        .run();
      return saved;
    })
    .immediate();

  return {
    checkoutId: checkout.id,
    projectId,
    path,
    source,
    sourceKind,
    ref,
    commit,
    fresh,
    sizeBytes,
    ...(fetchedAt ? { fetchedAt } : {}),
  };
}

/** Project 设置页的「立即获取」入口。Project 归属经 assertProjectAccess 校验。 */
export async function prepareProjectRepo(
  projectId: string,
  ctx: ProjectContext,
  hooks: RepositoryHooks = {},
): Promise<RepoCheckout> {
  return withRepoLock(projectId, async () => {
    try {
      const profile = getProjectProfile(projectId, ctx);
      const path = projectWorkspacePath(projectId, profile.workDirectory);
      if (!profile.gitRemote && (!existsSync(path) || !projectDirectoryIsGit(path))) {
        throw new RepositoryError("repo_unconfigured", "当前项目文件夹还没有 Git 仓库。");
      }
      await prepareWorkingCopy(projectId, ctx, profile, hooks);
      const row = db.select().from(repoCheckout).where(eq(repoCheckout.projectId, projectId)).get();
      if (!row) throw new RepositoryError("repo_git_failed", "工作副本状态未保存");
      return toCheckout(row);
    } catch (error) {
      throw wrap(error, "repo_git_failed");
    }
  });
}

function runRow(runId: string, ctx: ProjectContext): { runId: string; projectId: string } {
  const found = db
    .select({ run: agentRun, owner: chat })
    .from(agentRun)
    .innerJoin(chat, and(eq(chat.id, agentRun.chatId), eq(chat.projectId, agentRun.projectId)))
    .where(eq(agentRun.id, runId))
    .get();
  if (!found || found.owner.createdBy !== ctx.userId) throw new ProjectAccessError();
  return { runId, projectId: found.run.projectId };
}

/** Resolve the repository basis when the project workspace has a commit. */
export async function prepareRunRepo(
  runId: string,
  ctx: ProjectContext,
  hooks: RepositoryHooks = {},
): Promise<PreparedRepo | undefined> {
  const { projectId } = runRow(runId, ctx);
  return withRepoLock(projectId, async () => {
    try {
      const profile = getProjectProfile(projectId, ctx);
      const localPath = projectWorkspacePath(projectId, profile.workDirectory);
      if (!profile.gitRemote || profile.workDirectory) {
        if (profile.workDirectory && !existsSync(localPath)) {
          throw new RepositoryError("repo_workdir_missing", `工作副本不存在：${localPath}`);
        }
        const path = profile.workDirectory ? boundProjectPath(profile.workDirectory) : localPath;
        if (!projectDirectoryIsGit(path) || !projectDirectoryHasCommit(path)) return undefined;
      }
      return await prepareWorkingCopy(projectId, ctx, profile, hooks);
    } catch (error) {
      throw wrap(error, "repo_git_failed");
    }
  });
}

/** open 成功后落 provenance，保证每行 provenance 都对应一次真实使用该副本的 run。 */
export function recordRunRepoBasis(
  runId: string,
  prepared: PreparedRepo,
  ctx: ProjectContext,
): RunRepoSnapshot {
  const { projectId } = runRow(runId, ctx);
  return sqlite
    .transaction(() => {
      const recordedAt = new Date();
      const id = newId(ID_PREFIXES.repoProvenance);
      db.insert(repoProvenance)
        .values({
          id,
          runId,
          projectId,
          checkoutId: prepared.checkoutId,
          path: prepared.path,
          source: prepared.source,
          sourceKind: prepared.sourceKind,
          ref: prepared.ref,
          commit: prepared.commit,
          fresh: prepared.fresh,
          sizeBytes: prepared.sizeBytes,
          recordedAt,
          ...(prepared.fetchedAt ? { fetchedAt: prepared.fetchedAt } : {}),
        })
        .run();
      return {
        provenanceId: id,
        path: prepared.path,
        source: prepared.source,
        sourceKind: prepared.sourceKind,
        ref: prepared.ref,
        commit: prepared.commit,
        fresh: prepared.fresh,
        sizeBytes: prepared.sizeBytes,
        recordedAt: recordedAt.toISOString(),
      };
    })
    .immediate();
}

type WorkspaceProfile = Pick<
  ProjectProfile,
  "projectId" | "workDirectory" | "gitRemote" | "environmentKind"
>;

export function usesTargetRepository(profile: WorkspaceProfile): boolean {
  if (
    profile.workDirectory ||
    !profile.gitRemote ||
    (profile.environmentKind !== "container" && profile.environmentKind !== "remote_machine")
  ) {
    return false;
  }
  // container 工作空间在 acquire 时才创建，宿主不预置检出，仓库由容器按 Profile 准备。
  if (profile.environmentKind === "container") return true;
  const target = db
    .select({ environmentId: projectEnvironment.environmentId })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, profile.projectId),
        eq(projectEnvironment.kind, profile.environmentKind),
      ),
    )
    .get();
  return target !== undefined;
}

export function projectHostWorkspace(
  profile: WorkspaceProfile,
  checkout?: { path: string },
): string {
  if (profile.workDirectory) return boundProjectPath(profile.workDirectory);
  if (profile.gitRemote && !usesTargetRepository(profile)) {
    return checkout?.path ?? projectRepositoryPath(config.SPROUT_REPO_DIR, profile.projectId);
  }
  return projectWorkspacePath(profile.projectId);
}

export function getProjectRepoState(projectId: string, ctx: ProjectContext): ProjectRepoState {
  const profile = getProjectProfile(projectId, ctx);
  const row = db.select().from(repoCheckout).where(eq(repoCheckout.projectId, projectId)).get();
  const directory = projectWorkspacePath(projectId, profile.workDirectory);
  const current =
    row &&
    (profile.workDirectory || !profile.gitRemote
      ? row.sourceKind === "bound_copy" && row.path === directory
      : row.sourceKind === "managed_clone" && row.source === profile.gitRemote);
  const checkout = current && row ? toCheckout(row) : undefined;
  const workspacePath =
    profile.workDirectory || !profile.gitRemote
      ? directory
      : projectHostWorkspace(profile, checkout);
  const preparation = usesTargetRepository(profile)
    ? "target"
    : profile.gitRemote
      ? "ready_to_prepare"
      : !projectDirectoryIsGit(workspacePath)
        ? "directory"
        : projectDirectoryHasCommit(workspacePath)
          ? "ready_to_prepare"
          : "waiting_for_commit";
  return {
    projectId,
    managedRoot: config.SPROUT_REPO_DIR,
    maxBytes: config.SPROUT_REPO_MAX_BYTES,
    workspacePath,
    preparation,
    ...(checkout ? { checkout } : {}),
  };
}

export function getRunRepoBasis(runId: string, ctx: ProjectContext): RepoProvenance | undefined {
  const row = db.select().from(repoProvenance).where(eq(repoProvenance.runId, runId)).get();
  if (!row) return undefined;
  assertProjectAccess(ctx, row.projectId);
  return {
    provenanceId: row.id,
    runId: row.runId,
    projectId: row.projectId,
    path: row.path,
    source: row.source,
    sourceKind: row.sourceKind,
    ref: row.ref,
    commit: row.commit,
    fresh: row.fresh,
    sizeBytes: row.sizeBytes,
    recordedAt: row.recordedAt.toISOString(),
    ...(row.fetchedAt ? { fetchedAt: row.fetchedAt.toISOString() } : {}),
  };
}
