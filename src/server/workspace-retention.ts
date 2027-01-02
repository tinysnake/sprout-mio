import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { and, desc, eq } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db } from "../db";
import {
  diagnosticEvent,
  environmentLease,
  environmentResource,
  projectEnvironment,
  repoCheckout,
} from "../db/schema";
import { destroyContainerTarget } from "./container-provider";
import { destroyLocalTarget } from "./local-runtime";

export type WorkspaceCleanliness =
  | { state: "clean"; head?: string }
  | { state: "dirty"; reason: string; head?: string }
  | { state: "unknown"; reason: string };

function git(cwd: string, args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

/** Git-verified worktree cleanliness: untracked counts as dirty, ignored does not, no unique commits. */
export function evaluateWorktreeCleanliness(
  providerRef: Record<string, unknown> | null,
): WorkspaceCleanliness {
  const realRoot = typeof providerRef?.realRoot === "string" ? providerRef.realRoot : null;
  if (!realRoot) return { state: "unknown", reason: "missing_root" };
  if (!existsSync(realRoot)) return { state: "unknown", reason: "root_missing" };
  const expectedBranch = typeof providerRef?.branch === "string" ? providerRef.branch : null;
  if (expectedBranch) {
    const branch = git(realRoot, ["symbolic-ref", "--short", "HEAD"]);
    if (!branch.ok || branch.stdout !== expectedBranch)
      return { state: "unknown", reason: "branch_mismatch" };
  }
  const status = git(realRoot, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (!status.ok) return { state: "unknown", reason: "git_status_failed" };
  if (status.stdout.length > 0) return { state: "dirty", reason: "working_tree_changes" };
  const head = git(realRoot, ["rev-parse", "HEAD"]);
  if (!head.ok || !head.stdout) return { state: "unknown", reason: "git_head_failed" };
  const merged = git(realRoot, ["branch", "-r", "--contains", head.stdout]);
  if (!merged.ok) return { state: "unknown", reason: "git_contains_failed" };
  if (merged.stdout.length === 0)
    return { state: "dirty", reason: "unique_commits", head: head.stdout };
  return { state: "clean", head: head.stdout };
}

/** Container cleanliness comes from the snapshot captured at release time (fail-closed when absent). */
export function evaluateContainerCleanliness(
  providerRef: Record<string, unknown> | null,
): WorkspaceCleanliness {
  const retention = providerRef?.retention;
  if (!retention || typeof retention !== "object")
    return { state: "unknown", reason: "no_retention_snapshot" };
  const record = retention as { clean?: unknown; head?: unknown };
  if (typeof record.clean !== "boolean")
    return { state: "unknown", reason: "invalid_retention_snapshot" };
  const head = typeof record.head === "string" ? { head: record.head } : {};
  return record.clean
    ? { state: "clean", ...head }
    : { state: "dirty", reason: "snapshot_dirty", ...head };
}

export function evaluateWorkspaceCleanliness(
  kind: string,
  providerRef: Record<string, unknown> | null,
): WorkspaceCleanliness {
  if (kind === "worktree") return evaluateWorktreeCleanliness(providerRef);
  if (kind === "container") return evaluateContainerCleanliness(providerRef);
  return { state: "unknown", reason: "not_pooled_kind" };
}

export type WorkspaceCleanlinessFact = {
  state: WorkspaceCleanliness["state"];
  reason: string | null;
};

/**
 * 读模型用的判定投影：仅对已保留（retained）的 worktree/container 计算；
 * 其他资源状态或 kind 返回 null（不参与池化清理）。
 */
export function workspaceCleanlinessFact(
  kind: string,
  resourceState: string | null | undefined,
  providerRef: Record<string, unknown> | null,
): WorkspaceCleanlinessFact | null {
  if (resourceState !== "retained") return null;
  if (kind !== "worktree" && kind !== "container") return null;
  const result = evaluateWorkspaceCleanliness(kind, providerRef);
  return {
    state: result.state,
    reason: "reason" in result ? result.reason : null,
  };
}

function poolKey(projectId: string, kind: string, providerRef: Record<string, unknown> | null) {
  const common =
    kind === "worktree" && typeof providerRef?.sourceCommonDir === "string"
      ? providerRef.sourceCommonDir
      : "";
  return `${projectId}\u0000${kind}\u0000${common}`;
}

/**
 * Keep at most one clean retained workspace per pool key (project + kind, worktree also by
 * sourceCommonDir); destroy extra clean retained ones. Dirty/unknown/lost are never touched.
 */
export function reconcileRetainedWorkspaces(now: Date): number {
  const resources = db
    .select()
    .from(environmentResource)
    .where(eq(environmentResource.state, "retained"))
    .all();
  if (resources.length === 0) return 0;
  const kindBy = new Map<string, string>();
  for (const binding of db.select().from(projectEnvironment).all())
    kindBy.set(`${binding.projectId}\u0000${binding.environmentId}`, binding.kind);
  const leaseBy = new Map<string, string>();
  for (const lease of db.select().from(environmentLease).all())
    leaseBy.set(`${lease.projectId}\u0000${lease.environmentId}`, lease.state);
  const groups = new Map<string, (typeof resources)[number][]>();
  for (const resource of resources) {
    const key = `${resource.projectId}\u0000${resource.environmentId}`;
    const kind = kindBy.get(key);
    if (kind !== "worktree" && kind !== "container") continue;
    if (leaseBy.has(key) && leaseBy.get(key) !== "free") continue;
    const group = poolKey(resource.projectId, kind, resource.providerRef);
    const list = groups.get(group) ?? [];
    list.push(resource);
    groups.set(group, list);
  }
  let removed = 0;
  for (const list of groups.values()) {
    if (list.length <= 1) continue;
    const clean: { resource: (typeof list)[number]; kind: string }[] = [];
    for (const resource of list) {
      const kind = kindBy.get(`${resource.projectId}\u0000${resource.environmentId}`)!;
      if (evaluateWorkspaceCleanliness(kind, resource.providerRef).state === "clean")
        clean.push({ resource, kind });
    }
    if (clean.length <= 1) continue;
    clean.sort((a, b) => b.resource.changedAt.getTime() - a.resource.changedAt.getTime());
    for (const extra of clean.slice(1)) {
      const key = {
        projectId: extra.resource.projectId,
        environmentId: extra.resource.environmentId,
      };
      try {
        if (extra.kind === "container") destroyContainerTarget(key, now);
        else destroyLocalTarget(key, now);
        removed += 1;
        db.insert(diagnosticEvent)
          .values({
            id: newId(ID_PREFIXES.diagnostic),
            at: now,
            level: "info",
            event: "workspace.retained_pruned",
            requestId: newId(ID_PREFIXES.request),
            projectId: extra.resource.projectId,
            message: `销毁多余 clean retained 工作空间 ${extra.resource.environmentId}`,
          })
          .run();
      } catch {
        // Keep retained; next reconcile retries.
      }
    }
  }
  return removed;
}

function currentWorktreeCommonDir(projectId: string): string | null {
  const checkout = db
    .select()
    .from(repoCheckout)
    .where(eq(repoCheckout.projectId, projectId))
    .get();
  if (!checkout) return null;
  const result = git(checkout.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return result.ok ? result.stdout : null;
}

/** Find a free clean retained workspace in the same pool key that acquire can reuse. */
export function findReusableRetainedWorkspace(
  projectId: string,
  kind: "worktree" | "container",
): string | undefined {
  const bindings = db
    .select()
    .from(projectEnvironment)
    .where(eq(projectEnvironment.projectId, projectId))
    .all()
    .filter((binding: typeof projectEnvironment.$inferSelect) => binding.kind === kind);
  if (bindings.length === 0) return undefined;
  const commonDir = kind === "worktree" ? currentWorktreeCommonDir(projectId) : null;
  const candidates: { environmentId: string; changedAt: number }[] = [];
  for (const binding of bindings) {
    const lease = db
      .select()
      .from(environmentLease)
      .where(
        and(
          eq(environmentLease.projectId, projectId),
          eq(environmentLease.environmentId, binding.environmentId),
        ),
      )
      .get();
    if (lease && lease.state !== "free") continue;
    const resource = db
      .select()
      .from(environmentResource)
      .where(
        and(
          eq(environmentResource.projectId, projectId),
          eq(environmentResource.environmentId, binding.environmentId),
        ),
      )
      .orderBy(desc(environmentResource.incarnation))
      .get();
    if (!resource || resource.state !== "retained") continue;
    const providerRef = resource.providerRef ?? null;
    if (kind === "worktree") {
      const candidateCommon =
        typeof providerRef?.sourceCommonDir === "string" ? providerRef.sourceCommonDir : null;
      if (!commonDir || !candidateCommon || candidateCommon !== commonDir) continue;
    }
    if (evaluateWorkspaceCleanliness(kind, providerRef).state !== "clean") continue;
    candidates.push({
      environmentId: binding.environmentId,
      changedAt: resource.changedAt.getTime(),
    });
  }
  candidates.sort((a, b) => b.changedAt - a.changedAt);
  return candidates[0]?.environmentId;
}
