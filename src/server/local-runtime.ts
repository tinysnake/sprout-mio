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
  projectEnvironment,
  projectProfile,
  repoCheckout,
} from "../db/schema";
import { projectHostWorkspace } from "../domain/repository";
import { ensureLocalEnvironment, ensureLocalHost, localEnvironmentId } from "../domain/environment";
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
  worktreeHealthState,
  worktreeReleasePolicy,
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
  if (!profile || profile.environmentKind !== kind) {
    throw new LocalProviderError("forbidden", `Project 当前环境类型不是 ${kind}`);
  }
  if (kind === "localmachine") {
    if (key.environmentId !== localEnvironmentId(key.projectId)) {
      throw new LocalProviderError("conflict", "environment 不是本机 target 的确定性 id");
    }
    ensureLocalEnvironment({ projectId: key.projectId, now });
  }
  const bound = db
    .select()
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, key.projectId),
        eq(projectEnvironment.environmentId, key.environmentId),
      ),
    )
    .get();
  if (!bound) throw new LocalProviderError("not_found");
  if (bound.retiredAt !== null) throw new LocalProviderError("conflict", "environment 已退役");
  const env = db.select().from(environment).where(eq(environment.id, key.environmentId)).get();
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

function latestResource(environmentId: string): Array<typeof environmentResource.$inferSelect> {
  return db
    .select()
    .from(environmentResource)
    .where(eq(environmentResource.environmentId, environmentId))
    .orderBy(desc(environmentResource.incarnation))
    .all();
}

function resourceRealRoot(row: typeof environmentResource.$inferSelect): string | null {
  const ref = row.providerRef;
  return ref && typeof ref.realRoot === "string" ? ref.realRoot : null;
}

function releasePolicyFor(projectId: string): "retain" | "destroy" {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, projectId))
    .get();
  if (!profile) return "retain";
  try {
    const settings = JSON.parse(profile.environmentSettingsJson) as { release?: unknown };
    return settings.release === "destroy" ? "destroy" : "retain";
  } catch {
    return "retain";
  }
}

/**
 * 健康判定不猜：能读到 root 且 containment 可用才是 ready；权限或事实冲突是 ambiguous；
 * 确认不存在才是 missing。confirmed missing 之后不允许继承上一次授权。
 */
export function environmentHealth(environmentId: string): EnvironmentHealth {
  const missing = (detail: string): EnvironmentHealth => ({
    environmentId,
    state: "missing",
    detail,
  });
  const env = db.select().from(environment).where(eq(environment.id, environmentId)).get();
  if (!env) return missing("environment 不存在");
  if (!isLocalKind(env.kind) || env.hostScope !== "local") {
    return { environmentId, state: "ambiguous", detail: "environment 不是本机 target" };
  }
  const boundary = db
    .select()
    .from(environmentBoundary)
    .where(eq(environmentBoundary.environmentId, environmentId))
    .get();
  if (!boundary) return missing("未登记 environment_boundary");
  const resources = latestResource(environmentId);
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
  /** Worktree only: retained content in the checkout that the next acquire must see. */
  dirty?: boolean;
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
  if (kind === "worktree") {
    const prepared = provisionWorktree(key);
    root = prepared.root;
    dirty = prepared.dirty;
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
  retirePreviousLocalRoot(key.environmentId, realRoot, now);
  claimBoundary(key.environmentId, hostId, realRoot, now);
  const resource = claimResource(key, root, realRoot, now, providerExtra);
  return { root, realRoot, incarnation: resource.incarnation, dirty };
}

function retirePreviousLocalRoot(environmentId: string, realRoot: string, now: Date): void {
  const boundary = db
    .select()
    .from(environmentBoundary)
    .where(eq(environmentBoundary.environmentId, environmentId))
    .get();
  if (!boundary || boundary.boundaryKey === realRoot) return;
  db.delete(environmentBoundary).where(eq(environmentBoundary.environmentId, environmentId)).run();
  const previous = latestResource(environmentId).find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
  if (previous)
    db.update(environmentResource)
      .set({ state: "lost", changedAt: now })
      .where(
        and(
          eq(environmentResource.environmentId, environmentId),
          eq(environmentResource.incarnation, previous.incarnation),
        ),
      )
      .run();
}

function claimBoundary(environmentId: string, hostId: string, realRoot: string, now: Date): void {
  const existing = db
    .select()
    .from(environmentBoundary)
    .where(eq(environmentBoundary.environmentId, environmentId))
    .get();
  if (existing) {
    if (existing.hostId !== hostId || existing.boundaryKey !== realRoot) {
      throw new LocalProviderError("conflict", "environment 已被另一个目录认领");
    }
    return;
  }
  try {
    db.insert(environmentBoundary)
      .values({ environmentId, hostId, boundaryKey: realRoot, claimedAt: now })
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
): { incarnation: number; profileRevision: number } {
  const rows = latestResource(key.environmentId);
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
            eq(environmentResource.environmentId, key.environmentId),
            eq(environmentResource.incarnation, live.incarnation),
          ),
        )
        .run();
    }
    return { incarnation: live.incarnation, profileRevision: live.profileRevision };
  }
  if (live) {
    // 上次 acquire 没走完：creating 不能被继承，标 lost 后开新 incarnation。
    db.update(environmentResource)
      .set({ state: "lost", changedAt: now })
      .where(
        and(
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
      environmentId: key.environmentId,
      incarnation,
      state: "ready",
      providerRef: { root, realRoot, ...providerExtra },
      settingsSnapshot: {
        release:
          environmentTarget(key.projectId, key.environmentId)?.kind === "worktree"
            ? worktreeReleasePolicy(key.projectId)
            : releasePolicyFor(key.projectId),
      },
      profileRevision: profile?.environmentRevision ?? 1,
      createdAt: now,
      changedAt: now,
    })
    .run();
  return { incarnation, profileRevision: profile?.environmentRevision ?? 1 };
}

/** 执行前的检查：lease 的 incarnation 必须对上当前 live resource，否则 fail closed。 */
export function readyLocalRoot(key: TargetKey): { realRoot: string; incarnation: number } {
  const health = environmentHealth(key.environmentId);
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
  const resources = latestResource(key.environmentId);
  const current = resources.find((row) => row.state === "ready" || row.state === "retained");
  const realRoot = current ? resourceRealRoot(current) : null;
  if (!current || !realRoot || current.incarnation !== lease.incarnation) {
    throw new LocalProviderError("directory_unavailable", "lease 的 incarnation 没有对应 resource");
  }
  return { realRoot, incarnation: current.incarnation };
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
 * 释放策略：retain 保留目录，destroy 删除。两都只在 drain 成功之后执行；
 * destroy 同时删掉 boundary 行，避免下一次 acquire 悄悄继承旧路径的认领。
 */
export type LocalReleasePolicy = "keep" | "remove_if_clean" | "force_remove" | "remove";

export function releaseLocalTarget(
  key: TargetKey,
  now: Date,
  policyOverride?: LocalReleasePolicy,
): void {
  const resources = latestResource(key.environmentId);
  const live = resources.find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
  if (!live) return;
  const realRoot = resourceRealRoot(live);
  const worktreeResource =
    environmentTarget(key.projectId, key.environmentId)?.kind === "worktree" ||
    live.providerRef?.kind === "worktree";
  if (worktreeResource) {
    const policy =
      policyOverride === "keep" ||
      policyOverride === "remove_if_clean" ||
      policyOverride === "force_remove"
        ? policyOverride
        : worktreeReleasePolicy(key.projectId);
    const outcome = releaseWorktree({
      projectId: key.projectId,
      environmentId: key.environmentId,
      policy,
      providerRef: live.providerRef,
    });
    if (outcome.state === "destroyed") {
      db.delete(environmentBoundary)
        .where(eq(environmentBoundary.environmentId, key.environmentId))
        .run();
      db.update(environmentResource)
        .set({ state: "destroyed", changedAt: now })
        .where(
          and(
            eq(environmentResource.environmentId, key.environmentId),
            eq(environmentResource.incarnation, live.incarnation),
          ),
        )
        .run();
      return;
    }
    db.update(environmentResource)
      .set({
        state: "retained",
        changedAt: now,
        providerRef: { ...live.providerRef, dirty: outcome.dirty },
      })
      .where(
        and(
          eq(environmentResource.environmentId, key.environmentId),
          eq(environmentResource.incarnation, live.incarnation),
        ),
      )
      .run();
    return;
  }
  const destroy =
    policyOverride === "remove" ||
    (!policyOverride && releasePolicyFor(key.projectId) === "destroy");
  if (destroy && live.providerRef?.kind !== "project_workspace") {
    if (realRoot) {
      const base = localRootBase();
      if (existsSync(base)) assertInsideRoot(realpathSync(base), realRoot);
      rmSync(realRoot, { recursive: true, force: true });
    }
    db.delete(environmentBoundary)
      .where(eq(environmentBoundary.environmentId, key.environmentId))
      .run();
    db.update(environmentResource)
      .set({ state: "destroyed", changedAt: now })
      .where(
        and(
          eq(environmentResource.environmentId, key.environmentId),
          eq(environmentResource.incarnation, live.incarnation),
        ),
      )
      .run();
    return;
  }
  db.update(environmentResource)
    .set({ state: "retained", changedAt: now })
    .where(
      and(
        eq(environmentResource.environmentId, key.environmentId),
        eq(environmentResource.incarnation, live.incarnation),
      ),
    )
    .run();
}

export function liveLocalProcesses(environmentId: string) {
  return liveProcessesFor(environmentId);
}
