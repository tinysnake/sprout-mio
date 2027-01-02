import { and, desc, eq } from "drizzle-orm";
import {
  releaseEnvironmentInputSchema,
  type EnvironmentProviderRef,
  type EnvironmentReleasePolicy,
  type ProjectEnvironmentView,
  type ReleaseEnvironmentResult,
} from "../contracts/environment";
import { db } from "../db";
import {
  environment,
  environmentLease,
  environmentResource,
  projectEnvironment,
} from "../db/schema";
import { assertProjectAccess, ProjectAccessError } from "../domain/access";
import type { ProjectContext } from "../domain/access";
import { EnvironmentError } from "../domain/environment";
import {
  destroyContainerTarget,
  drainContainerTarget,
  releaseContainerTarget,
} from "./container-provider";
import { retiredEnvironmentIds } from "./environment-target";
import { destroyLocalTarget, drainLocalTarget, releaseLocalTarget } from "./local-runtime";
import { workspaceCleanlinessFact } from "./workspace-retention";

type Binding = typeof projectEnvironment.$inferSelect;
type EnvironmentRow = typeof environment.$inferSelect;

const PROVIDER_REF_KEYS = [
  "containerId",
  "volumeName",
  "image",
  "uid",
  "gid",
  "branch",
  "realRoot",
  "dirty",
] as const;

function providerRef(ref: Record<string, unknown> | null): EnvironmentProviderRef | null {
  if (!ref) return null;
  const safe: EnvironmentProviderRef = {};
  for (const key of PROVIDER_REF_KEYS) {
    const value = ref[key];
    if (value === undefined) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      safe[key] = value;
    }
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

function toView(binding: Binding, env: EnvironmentRow): ProjectEnvironmentView {
  const lease = db
    .select()
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, binding.projectId),
        eq(environmentLease.environmentId, binding.environmentId),
      ),
    )
    .get();
  const resource = db
    .select()
    .from(environmentResource)
    .where(
      and(
        eq(environmentResource.projectId, binding.projectId),
        eq(environmentResource.environmentId, binding.environmentId),
      ),
    )
    .orderBy(desc(environmentResource.incarnation))
    .get();
  return {
    projectId: binding.projectId,
    environmentId: binding.environmentId,
    kind: binding.kind,
    description: binding.description,
    revision: binding.revision,
    attachedAt: binding.attachedAt.toISOString(),
    hostId: env.hostId,
    hostScope: env.hostScope,
    lease: lease
      ? {
          state: lease.state,
          generation: lease.generation,
          holderInstanceId: lease.holderInstanceId,
          ownerKind: lease.ownerKind,
          changedAt: lease.changedAt.toISOString(),
        }
      : null,
    resource: resource
      ? {
          incarnation: resource.incarnation,
          state: resource.state,
          providerRef: providerRef(resource.providerRef),
          changedAt: resource.changedAt.toISOString(),
        }
      : null,
    cleanliness: resource
      ? workspaceCleanlinessFact(binding.kind, resource.state, resource.providerRef ?? null)
      : null,
  };
}

function listBindings(projectId: string): { binding: Binding; env: EnvironmentRow }[] {
  return db
    .select({ binding: projectEnvironment, env: environment })
    .from(projectEnvironment)
    .innerJoin(
      environment,
      and(
        eq(environment.projectId, projectEnvironment.projectId),
        eq(environment.id, projectEnvironment.environmentId),
        eq(environment.kind, projectEnvironment.kind),
      ),
    )
    .where(eq(projectEnvironment.projectId, projectId))
    .orderBy(desc(projectEnvironment.attachedAt))
    .all();
}

export function listProjectEnvironments(
  projectId: string,
  ctx: ProjectContext,
): ProjectEnvironmentView[] {
  assertProjectAccess(ctx, projectId);
  const retired = retiredEnvironmentIds(projectId);
  return listBindings(projectId)
    .filter(({ binding }) => !retired.has(binding.environmentId))
    .map(({ binding, env }) => toView(binding, env));
}

export function getProjectEnvironment(
  projectId: string,
  environmentId: string,
  ctx: ProjectContext,
): ProjectEnvironmentView {
  assertProjectAccess(ctx, projectId);
  const row = listBindings(projectId).find(
    (candidate) => candidate.binding.environmentId === environmentId,
  );
  if (!row) throw new ProjectAccessError();
  return toView(row.binding, row.env);
}

function assertPolicy(kind: EnvironmentRow["kind"], policy: EnvironmentReleasePolicy): void {
  if (kind === "remote_machine") {
    throw new EnvironmentError(
      "validation_failed",
      "远程 Machine 的资源由 Worker 管理，界面不提供释放。",
    );
  }
  if (kind === "container") return;
  // worktree 与 localmachine：keep 保留，remove 就是显式销毁（worktree 分支仍保留）。
  if (policy === "keep" || policy === "remove") return;
  throw new EnvironmentError("validation_failed", "此环境只支持 keep 或 remove。");
}

export function releaseProjectEnvironment(
  raw: unknown,
  ctx: ProjectContext,
): ReleaseEnvironmentResult {
  const input = releaseEnvironmentInputSchema.parse(raw);
  assertProjectAccess(ctx, input.projectId);
  const row = listBindings(input.projectId).find(
    (candidate) => candidate.binding.environmentId === input.environmentId,
  );
  if (!row) throw new ProjectAccessError();
  const { binding, env } = row;
  if (binding.kind !== env.kind) {
    throw new EnvironmentError("conflict", "环境绑定与运行时不匹配，拒绝释放。");
  }
  assertPolicy(env.kind, input.policy);
  const key = { projectId: input.projectId, environmentId: input.environmentId };
  const now = new Date();
  db.transaction(() => {
    const lease = db
      .select()
      .from(environmentLease)
      .where(
        and(
          eq(environmentLease.projectId, input.projectId),
          eq(environmentLease.environmentId, input.environmentId),
        ),
      )
      .get();
    if (lease && lease.state !== "free") {
      throw new EnvironmentError("lease_conflict", "环境仍持有租约，不能释放资源。");
    }
    if (env.kind === "container") {
      drainContainerTarget(key, now);
      if (input.policy === "keep") return;
      if (input.policy === "stop") releaseContainerTarget(key, now);
      else destroyContainerTarget(key, now);
    } else {
      drainLocalTarget(key, now);
      if (input.policy === "keep") releaseLocalTarget(key, now);
      else if (input.policy === "remove") destroyLocalTarget(key, now);
    }
  });
  return {
    environmentId: input.environmentId,
    policy: input.policy,
    releasedAt: now.toISOString(),
  };
}
