import { and, desc, eq, isNull } from "drizzle-orm";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import type { EnvironmentHealth } from "../contracts/environment";
import type { RemoteOperation, RemoteResultPayload } from "../contracts/remote";
import type { REMOTE_FAILURE_REASONS } from "../contracts/remote";

type RemoteFailureReason = (typeof REMOTE_FAILURE_REASONS)[number];
import { db } from "../db";
import {
  environment,
  environmentBoundary,
  environmentLease,
  environmentResource,
  localExecution,
  projectProfile,
  repoCheckout,
} from "../db/schema";
import { projectHostWorkspace } from "../domain/repository";
import {
  ensureLocalEnvironment,
  ensureLocalHost,
  localEnvironmentId,
  localBinding,
} from "../domain/environment";
import { environmentRootBase } from "./environment-root";
import { environmentTarget } from "./environment-target";
import {
  assertInsideRoot,
  containmentStatus,
  liveProcessesFor,
  localProcessFor,
  LocalProviderError,
  signalProcessGroup,
  startTokenOf,
  unregisterLocalProcess,
  waitForProcessesGone,
} from "./local-sandbox";
import {
  provisionWorktree,
  releaseWorktree,
  worktreeDirty,
  worktreeHealthState,
} from "./worktree-provider";

export type TargetKey = { projectId: string; environmentId: string };

export function localRootBase(): string {
  return environmentRootBase();
}

type LocalKind = "localmachine" | "worktree";

function isLocalKind(kind: string | undefined): kind is LocalKind {
  return kind === "localmachine" || kind === "worktree";
}

/**
 * 确保 target 的身份行存在：本机环境没有 Machine，host 行就是它的执行宿主。
 * 只有确定性 environment id 才能落到本机 provider，避免一个 Project 出现第二个本机目标。
 */
function ensureLocalTarget(key: TargetKey, now: Date, kind: LocalKind): { hostId: string } {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, key.projectId))
    .get();
  if (!profile) {
    throw new LocalProviderError("forbidden", `Project 不存在`);
  }
  if (kind === "localmachine") {
    if (key.environmentId !== localEnvironmentId(key.projectId)) {
      throw new LocalProviderError("conflict", "environment 不是本机 target 的确定性 id");
    }
    ensureLocalEnvironment(key.projectId, now);
  }
  const bound = localBinding(key.projectId, key.environmentId);
  if (!bound) throw new LocalProviderError("not_found");
  const env = db
    .select()
    .from(environment)
    .where(and(eq(environment.projectId, key.projectId), eq(environment.id, key.environmentId)))
    .get();
  if (
    !env ||
    env.kind !== kind ||
    env.hostScope !== "local" ||
    env.hostId !== ensureLocalHost(now)
  ) {
    throw new LocalProviderError("conflict", `environment 不是 ${kind} target`);
  }
  return { hostId: env.hostId };
}

function latestResource(key: TargetKey): Array<typeof environmentResource.$inferSelect> {
  return db
    .select()
    .from(environmentResource)
    .where(
      and(
        eq(environmentResource.projectId, key.projectId),
        eq(environmentResource.environmentId, key.environmentId),
      ),
    )
    .orderBy(desc(environmentResource.incarnation))
    .all();
}

function resourceRealRoot(row: typeof environmentResource.$inferSelect): string | null {
  const ref = row.providerRef;
  return ref && typeof ref.realRoot === "string" ? ref.realRoot : null;
}

/**
 * 健康判定不猜：能读到 root 且 containment 可用才是 ready；权限或事实冲突是 ambiguous；
 * 确认不存在才是 missing。confirmed missing 之后不允许继承上一次授权。
 */
export function environmentHealth(projectId: string, environmentId: string): EnvironmentHealth {
  const key: TargetKey = { projectId, environmentId };
  const missing = (detail: string): EnvironmentHealth => ({
    environmentId,
    state: "missing",
    detail,
  });
  const env = db
    .select()
    .from(environment)
    .where(and(eq(environment.projectId, projectId), eq(environment.id, environmentId)))
    .get();
  if (!env) return missing("environment 不存在");
  if (!isLocalKind(env.kind) || env.hostScope !== "local") {
    return { environmentId, state: "ambiguous", detail: "environment 不是本机 target" };
  }
  const boundary = db
    .select()
    .from(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, projectId),
        eq(environmentBoundary.environmentId, environmentId),
      ),
    )
    .get();
  if (!boundary) return missing("未登记 environment_boundary");
  const resources = latestResource(key);
  const current = resources.find(
    (row) => row.state === "creating" || row.state === "ready" || row.state === "retained",
  );
  if (!current) return missing("没有可用的 environment_resource");
  if (current.state === "creating") {
    return { environmentId, state: "stopped", detail: "resource 仍在创建中" };
  }
  const realRoot = resourceRealRoot(current);
  if (!realRoot || boundary.boundaryKey !== realRoot) {
    return { environmentId, state: "ambiguous", detail: "boundary 与 resource 的 root 不一致" };
  }
  if (env.kind === "worktree") {
    const worktree = worktreeHealthState(current.providerRef);
    if (worktree.state !== "ready") {
      return { environmentId, state: worktree.state, detail: worktree.detail };
    }
  }
  const containment = containmentStatus();
  if (!containment.available) {
    return { environmentId, state: "unreachable", detail: containment.detail };
  }
  try {
    if (!statSync(realRoot).isDirectory()) {
      return { environmentId, state: "ambiguous", detail: "root 不是目录" };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return missing("root 目录不存在");
    return { environmentId, state: "ambiguous", detail: `root 不可读：${code ?? "unknown"}` };
  }
  return { environmentId, state: "ready", detail: null };
}

export type LocalProvision = {
  root: string;
  realRoot: string;
  incarnation: number;
  /** True when this acquire created a new resource instead of reopening a retained one. */
  created: boolean;
  /** Worktree only: retained content in the checkout that the next acquire must see. */
  dirty?: boolean;
  /** Worktree only: true when an existing valid checkout was adopted rather than created. */
  adopted?: boolean;
  /** Captured provider ref for rollback cleanup without consulting rolled-back rows. */
  providerRef?: Record<string, unknown>;
};

/**
 * Acquire 发布租约前解析 Project 目录或隔离的 Worktree，再认领 boundary 和 resource。
 */
export function provisionLocalTarget(key: TargetKey, now: Date): LocalProvision {
  const kind = environmentTarget(key.projectId, key.environmentId)?.kind;
  if (!isLocalKind(kind)) {
    throw new LocalProviderError("forbidden", "environment 不是本机或 worktree target");
  }
  const { hostId } = ensureLocalTarget(key, now, kind);
  const containment = containmentStatus();
  if (!containment.available) {
    throw new LocalProviderError("machine_unavailable", containment.detail);
  }
  const base = localRootBase();
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const realBase = realpathSync(base);
  let root: string;
  let providerExtra: Record<string, unknown> | undefined;
  let dirty: boolean | undefined;
  let adopted: boolean | undefined;
  if (kind === "worktree") {
    const prepared = provisionWorktree(key);
    root = prepared.root;
    dirty = prepared.dirty;
    adopted = prepared.adopted;
    providerExtra = {
      kind: "worktree",
      projectId: key.projectId,
      baseClone: prepared.basePath,
      branch: prepared.branch,
      sourceCommonDir: prepared.sourceCommonDir,
      dirty: prepared.dirty,
    };
  } else {
    const profile = db
      .select()
      .from(projectProfile)
      .where(eq(projectProfile.projectId, key.projectId))
      .get()!;
    const checkout =
      profile.gitRemote && !profile.workDirectory
        ? db.select().from(repoCheckout).where(eq(repoCheckout.projectId, key.projectId)).get()
        : undefined;
    if (
      profile.gitRemote &&
      !profile.workDirectory &&
      (checkout?.status !== "ready" || checkout.source !== profile.gitRemote)
    ) {
      throw new LocalProviderError("directory_unavailable", "请先获取项目的 Git 工作副本。");
    }
    try {
      root = projectHostWorkspace(
        {
          projectId: key.projectId,
          environmentKind: "localmachine",
          gitRemote: profile.gitRemote ?? undefined,
          workDirectory: profile.workDirectory ?? undefined,
        },
        checkout,
      );
    } catch (error) {
      throw new LocalProviderError(
        "directory_unavailable",
        error instanceof Error ? error.message : undefined,
      );
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    providerExtra = { kind: "project_workspace" };
  }
  const realRoot = realpathSync(root);
  if (kind === "worktree") assertInsideRoot(realBase, realRoot);
  const capturedRef = { ...providerExtra, root, realRoot };
  try {
    retirePreviousLocalRoot(key, realRoot, now);
    claimBoundary(key, hostId, realRoot, now);
    const resource = claimResource(key, root, realRoot, now, providerExtra);
    return {
      root,
      realRoot,
      incarnation: resource.incarnation,
      created: resource.created,
      dirty,
      ...(adopted === undefined ? {} : { adopted }),
      providerRef: capturedRef,
    };
  } catch (error) {
    if (kind === "worktree" && adopted === false) {
      try {
        releaseWorktree({
          projectId: key.projectId,
          environmentId: key.environmentId,
          policy: "force_remove",
          providerRef: capturedRef,
        });
      } catch {
        // Preserve the original failure; the database transaction rolls back.
      }
    }
    throw error;
  }
}

/** Removes a checkout this acquire created; never called for an adopted checkout. */
export function discardProvisionedWorktree(
  key: TargetKey,
  providerRef: Record<string, unknown>,
): void {
  releaseWorktree({
    projectId: key.projectId,
    environmentId: key.environmentId,
    policy: "force_remove",
    providerRef,
  });
}

function retirePreviousLocalRoot(key: TargetKey, realRoot: string, now: Date): void {
  const boundary = db
    .select()
    .from(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, key.projectId),
        eq(environmentBoundary.environmentId, key.environmentId),
      ),
    )
    .get();
  if (!boundary || boundary.boundaryKey === realRoot) return;
  db.delete(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, key.projectId),
        eq(environmentBoundary.environmentId, key.environmentId),
      ),
    )
    .run();
  const previous = latestResource(key).find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
  if (previous)
    db.update(environmentResource)
      .set({ state: "lost", changedAt: now })
      .where(
        and(
          eq(environmentResource.projectId, key.projectId),
          eq(environmentResource.environmentId, key.environmentId),
          eq(environmentResource.incarnation, previous.incarnation),
        ),
      )
      .run();
}

function claimBoundary(key: TargetKey, hostId: string, realRoot: string, now: Date): void {
  const existing = db
    .select()
    .from(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, key.projectId),
        eq(environmentBoundary.environmentId, key.environmentId),
      ),
    )
    .get();
  if (existing) {
    if (existing.hostId !== hostId || existing.boundaryKey !== realRoot) {
      throw new LocalProviderError("conflict", "environment 已被另一个目录认领");
    }
    return;
  }
  try {
    db.insert(environmentBoundary)
      .values({
        projectId: key.projectId,
        environmentId: key.environmentId,
        hostId,
        boundaryKey: realRoot,
        claimedAt: now,
      })
      .run();
  } catch {
    throw new LocalProviderError("conflict", "目录已被其它 environment 认领");
  }
}

function claimResource(
  key: TargetKey,
  root: string,
  realRoot: string,
  now: Date,
  providerExtra?: Record<string, unknown>,
): { incarnation: number; profileRevision: number; created: boolean } {
  const rows = latestResource(key);
  const live = rows.find(
    (row) => row.state === "creating" || row.state === "ready" || row.state === "retained",
  );
  if (live && (live.state === "ready" || live.state === "retained")) {
    if (resourceRealRoot(live) !== realRoot) {
      throw new LocalProviderError("conflict", "resource 指向另一个 root");
    }
    if (live.state === "retained") {
      db.update(environmentResource)
        .set({
          state: "ready",
          changedAt: now,
          ...(providerExtra ? { providerRef: { ...live.providerRef, ...providerExtra } } : {}),
        })
        .where(
          and(
            eq(environmentResource.projectId, key.projectId),
            eq(environmentResource.environmentId, key.environmentId),
            eq(environmentResource.incarnation, live.incarnation),
          ),
        )
        .run();
    }
    return { incarnation: live.incarnation, profileRevision: live.profileRevision, created: false };
  }
  if (live) {
    // 上次 acquire 没走完：creating 不能被继承，标 lost 后开新 incarnation。
    db.update(environmentResource)
      .set({ state: "lost", changedAt: now })
      .where(
        and(
          eq(environmentResource.projectId, key.projectId),
          eq(environmentResource.environmentId, key.environmentId),
          eq(environmentResource.incarnation, live.incarnation),
        ),
      )
      .run();
  }
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, key.projectId))
    .get();
  const incarnation = (rows[0]?.incarnation ?? 0) + 1;
  db.insert(environmentResource)
    .values({
      projectId: key.projectId,
      environmentId: key.environmentId,
      incarnation,
      state: "ready",
      providerRef: { root, realRoot, ...providerExtra },
      settingsSnapshot: {},
      profileRevision: profile?.environmentRevision ?? 1,
      createdAt: now,
      changedAt: now,
    })
    .run();
  return { incarnation, profileRevision: profile?.environmentRevision ?? 1, created: true };
}

/** 执行前的检查：lease 的 incarnation 必须对上当前 live resource，否则 fail closed。 */
export function readyLocalRoot(key: TargetKey): {
  realRoot: string;
  incarnation: number;
  worktreeBase?: string;
} {
  const health = environmentHealth(key.projectId, key.environmentId);
  if (health.state !== "ready") {
    throw new LocalProviderError("directory_unavailable", health.detail ?? health.state);
  }
  const lease = db
    .select()
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, key.projectId),
        eq(environmentLease.environmentId, key.environmentId),
      ),
    )
    .get();
  if (!lease) throw new LocalProviderError("not_found");
  const resources = latestResource(key);
  const current = resources.find((row) => row.state === "ready" || row.state === "retained");
  const realRoot = current ? resourceRealRoot(current) : null;
  if (!current || !realRoot || current.incarnation !== lease.incarnation) {
    throw new LocalProviderError("directory_unavailable", "lease 的 incarnation 没有对应 resource");
  }
  const providerRef = current.providerRef;
  const worktreeBase =
    providerRef && providerRef.kind === "worktree" && typeof providerRef.baseClone === "string"
      ? providerRef.baseClone
      : undefined;
  return { realRoot, incarnation: current.incarnation, worktreeBase };
}

function terminalFailure(
  operation: RemoteOperation,
  now: Date,
  failureReason: RemoteFailureReason,
): {
  state: "failed";
  failureReason: RemoteFailureReason;
  terminalAt: Date;
  resultJson: RemoteResultPayload;
} {
  return {
    state: "failed",
    failureReason,
    terminalAt: now,
    resultJson: { kind: operation.kind, failureReason },
  };
}

/**
 * 释放前必须证明 target 是空的：先 TERM 整个进程组，等 2s，仍在的 KILL，再等 3s。
 * 只要还有本进程组存活就拒绝释放（事务回滚，lease 保持 fencing）。
 */
export function drainLocalTarget(key: TargetKey, now: Date): void {
  const rows = db
    .select()
    .from(localExecution)
    .where(
      and(
        eq(localExecution.projectId, key.projectId),
        eq(localExecution.environmentId, key.environmentId),
        isNull(localExecution.terminalAt),
      ),
    )
    .orderBy(localExecution.createdAt)
    .all();
  if (rows.length === 0) return;
  const pending: Array<{ id: string; operation: RemoteOperation; pid: number; pgid: number }> = [];
  for (const row of rows) {
    if (row.state === "queued") {
      db.update(localExecution)
        .set(terminalFailure(row.operationJson, now, "cancelled"))
        .where(eq(localExecution.id, row.id))
        .run();
      unregisterLocalProcess(row.id);
      continue;
    }
    db.update(localExecution).set({ state: "draining" }).where(eq(localExecution.id, row.id)).run();
    const live = localProcessFor(row.id);
    const pid = live?.pid ?? row.pid;
    const pgid = live?.pgid ?? row.processGroupId;
    const expected = live?.startToken ?? row.pidStart;
    if (pid === null || pgid === null || expected === null) {
      db.update(localExecution)
        .set(terminalFailure(row.operationJson, now, "executor_error"))
        .where(eq(localExecution.id, row.id))
        .run();
      unregisterLocalProcess(row.id);
      continue;
    }
    const observed = live ? live.startToken : startTokenOf(pid);
    // PID 被复用：原来那次执行已经没了，不要杀无关进程。
    if (observed !== expected) {
      db.update(localExecution)
        .set(terminalFailure(row.operationJson, now, "executor_error"))
        .where(eq(localExecution.id, row.id))
        .run();
      unregisterLocalProcess(row.id);
      continue;
    }
    pending.push({ id: row.id, operation: row.operationJson, pid, pgid });
  }
  if (pending.length === 0) return;
  for (const entry of pending) signalProcessGroup(entry.pid, entry.pgid, "SIGTERM");
  let alive = waitForProcessesGone(
    pending.map((entry) => entry.pid),
    2000,
  );
  if (alive.length > 0) {
    for (const entry of pending) {
      if (alive.includes(entry.pid)) signalProcessGroup(entry.pid, entry.pgid, "SIGKILL");
    }
    alive = waitForProcessesGone(alive, 3000);
  }
  if (alive.length > 0) {
    throw new LocalProviderError("conflict", "本机执行仍有进程存活，拒绝释放");
  }
  for (const entry of pending) {
    db.update(localExecution)
      .set(terminalFailure(entry.operation, now, "cancelled"))
      .where(eq(localExecution.id, entry.id))
      .run();
    unregisterLocalProcess(entry.id);
  }
}

/**
 * 租约释放永远保留目录：worktree 保留检出与未提交改动，localmachine 保留 Project 目录。
 * 只有人类显式销毁（destroyLocalTarget）才删除数据；销毁 worktree 时保留分支与 base clone。
 */
export function releaseLocalTarget(key: TargetKey, now: Date): void {
  const resources = latestResource(key);
  const live = resources.find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
  if (!live) return;
  const realRoot = resourceRealRoot(live);
  const providerRef =
    live.providerRef?.kind === "worktree" && realRoot && existsSync(realRoot)
      ? { ...live.providerRef, dirty: worktreeDirty(realRoot) }
      : live.providerRef;
  db.update(environmentResource)
    .set({ state: "retained", providerRef, changedAt: now })
    .where(
      and(
        eq(environmentResource.projectId, key.projectId),
        eq(environmentResource.environmentId, key.environmentId),
        eq(environmentResource.incarnation, live.incarnation),
      ),
    )
    .run();
}

/** 显式销毁：删除 worktree 检出（分支与 base clone 保留）或本机目录；Project 自身目录不动。 */
export function destroyLocalTarget(key: TargetKey, now: Date): void {
  const resources = latestResource(key);
  const live = resources.find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
  if (!live) return;
  const realRoot = resourceRealRoot(live);
  const worktreeResource =
    environmentTarget(key.projectId, key.environmentId)?.kind === "worktree" ||
    live.providerRef?.kind === "worktree";
  if (worktreeResource) {
    const outcome = releaseWorktree({
      projectId: key.projectId,
      environmentId: key.environmentId,
      policy: "force_remove",
      providerRef: live.providerRef,
    });
    if (outcome.state === "destroyed") {
      db.delete(environmentBoundary)
        .where(
          and(
            eq(environmentBoundary.projectId, key.projectId),
            eq(environmentBoundary.environmentId, key.environmentId),
          ),
        )
        .run();
      db.update(environmentResource)
        .set({ state: "destroyed", changedAt: now })
        .where(
          and(
            eq(environmentResource.projectId, key.projectId),
            eq(environmentResource.environmentId, key.environmentId),
            eq(environmentResource.incarnation, live.incarnation),
          ),
        )
        .run();
      return;
    }
  }
  if (live.providerRef?.kind !== "project_workspace") {
    if (realRoot) {
      const base = localRootBase();
      if (existsSync(base)) assertInsideRoot(realpathSync(base), realRoot);
      rmSync(realRoot, { recursive: true, force: true });
    }
    db.delete(environmentBoundary)
      .where(
        and(
          eq(environmentBoundary.projectId, key.projectId),
          eq(environmentBoundary.environmentId, key.environmentId),
        ),
      )
      .run();
  }
  db.update(environmentResource)
    .set({ state: "destroyed", changedAt: now })
    .where(
      and(
        eq(environmentResource.projectId, key.projectId),
        eq(environmentResource.environmentId, key.environmentId),
        eq(environmentResource.incarnation, live.incarnation),
      ),
    )
    .run();
}

export function liveLocalProcesses(projectId: string, environmentId: string) {
  return liveProcessesFor(projectId, environmentId);
}
