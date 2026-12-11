import { createHash } from "node:crypto";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import {
  LOCAL_ENVIRONMENT_HOST_ID,
  type EnvironmentKind,
  remoteEnvironmentId,
  remoteHostId,
} from "../contracts/environment";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db } from "../db";
import {
  environment,
  environmentHost,
  project,
  projectEnvironment,
  projectProfile,
} from "../db/schema";

export { remoteEnvironmentId, remoteHostId };

/** Errors a human action can act on: release conflicts and invalid target transitions. */
export class EnvironmentError extends Error {
  constructor(
    readonly code: "conflict" | "validation_failed" | "not_found" | "lease_conflict",
    message: string,
  ) {
    super(message);
    this.name = "EnvironmentError";
  }
}

/** Reuses a retired binding for the same slot so switching kinds does not orphan its resource. */
function reactivateBinding(input: {
  projectId: string;
  kind: EnvironmentKind;
  slotKey: string;
  activeKind: EnvironmentKind;
  now: Date;
  description?: string;
}): string | null {
  const retired = db
    .select({
      environmentId: projectEnvironment.environmentId,
      revision: projectEnvironment.revision,
    })
    .from(projectEnvironment)
    .innerJoin(environment, eq(environment.id, projectEnvironment.environmentId))
    .where(
      and(
        eq(projectEnvironment.projectId, input.projectId),
        eq(projectEnvironment.kind, input.kind),
        eq(environment.kind, input.kind),
        eq(projectEnvironment.slotKey, input.slotKey),
        isNotNull(projectEnvironment.retiredAt),
      ),
    )
    .orderBy(desc(projectEnvironment.retiredAt))
    .get();
  if (!retired) return null;
  db.update(projectEnvironment)
    .set({
      activeKind: input.activeKind,
      retiredAt: null,
      revision: retired.revision + 1,
      updatedAt: input.now,
      ...(input.description === undefined ? {} : { description: input.description }),
    })
    .where(
      and(
        eq(projectEnvironment.projectId, input.projectId),
        eq(projectEnvironment.environmentId, retired.environmentId),
      ),
    )
    .run();
  return retired.environmentId;
}

/** New enrollments need an Environment host before any Project can bind them. */
export function ensureRemoteHost(machineId: string, now: Date): void {
  db.insert(environmentHost)
    .values({
      id: remoteHostId(machineId),
      scope: "worker",
      machineId,
      identityKey: `machine:${machineId}`,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
}

/**
 * Creates the remote_machine Environment and its Project binding for a Machine.
 * Existing Phase 1 rows are left untouched.
 */
export function ensureRemoteEnvironment(input: {
  projectId: string;
  machineId: string;
  createdBy: string;
  description: string;
  now: Date;
}): string {
  const hostId = remoteHostId(input.machineId);
  const environmentId = remoteEnvironmentId(input.projectId, input.machineId);
  ensureRemoteHost(input.machineId, input.now);
  db.insert(projectProfile)
    .values({ projectId: input.projectId, updatedAt: input.now })
    .onConflictDoNothing()
    .run();
  db.insert(environment)
    .values({
      id: environmentId,
      kind: "remote_machine",
      hostId,
      hostScope: "worker",
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .run();
  const existing = db
    .select()
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, input.projectId),
        eq(projectEnvironment.environmentId, environmentId),
      ),
    )
    .get();
  if (existing) {
    if (existing.retiredAt) {
      reactivateBinding({
        projectId: input.projectId,
        kind: "remote_machine",
        slotKey: hostId,
        activeKind: "remote_machine",
        now: input.now,
        description: input.description,
      });
    }
    return environmentId;
  }
  db.insert(projectEnvironment)
    .values({
      projectId: input.projectId,
      environmentId,
      kind: "remote_machine",
      activeKind: "remote_machine",
      slotKey: hostId,
      createdBy: input.createdBy,
      description: input.description,
      revision: 1,
      config: {},
      attachedAt: input.now,
      updatedAt: input.now,
    })
    .run();
  return environmentId;
}

/**
 * 本机 target 的 environment id 由 Project id 决定：同一 Project 只有一个本机环境，
 * 并且 acquire 前就能算出 id、不用先向服务端要一遍。
 */
export function localEnvironmentId(projectId: string): string {
  return `env_${createHash("sha256").update(projectId).digest("hex").slice(0, 8)}`;
}

/** 本机 supervisor host 行；一台机器只有一条，和 Machine 无关。 */
export function ensureLocalHost(now: Date): string {
  const existing = db
    .select({ id: environmentHost.id })
    .from(environmentHost)
    .where(eq(environmentHost.scope, "local"))
    .get();
  if (existing) return existing.id;
  db.insert(environmentHost)
    .values({
      id: LOCAL_ENVIRONMENT_HOST_ID,
      scope: "local",
      machineId: null,
      identityKey: "local:supervisor",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  const created = db
    .select({ id: environmentHost.id })
    .from(environmentHost)
    .where(eq(environmentHost.scope, "local"))
    .get();
  if (!created) throw new Error("本机 host 行创建失败");
  return created.id;
}

/**
 * Project 切换到 localmachine 时创建它的本机 Environment 与绑定。幂等：已有 live
 * 绑定时原样返回；这是一个 Project 唯一一个本机 target。
 */
export function ensureLocalEnvironment(input: {
  projectId: string;
  now: Date;
  description?: string;
}): string {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, input.projectId))
    .get();
  if (!profile || profile.environmentKind !== "localmachine") {
    throw new Error("Project 当前环境类型不是 localmachine");
  }
  const existing = db
    .select({ id: projectEnvironment.environmentId })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, input.projectId),
        eq(projectEnvironment.kind, "localmachine"),
        isNull(projectEnvironment.retiredAt),
      ),
    )
    .get();
  if (existing) return existing.id;
  const projectRow = db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (!projectRow) throw new Error("Project 不存在");
  const hostId = ensureLocalHost(input.now);
  const reused = reactivateBinding({
    projectId: input.projectId,
    kind: "localmachine",
    slotKey: hostId,
    activeKind: "localmachine",
    now: input.now,
    description: input.description ?? "本机环境",
  });
  if (reused) return reused;
  const environmentId = localEnvironmentId(input.projectId);
  db.insert(environment)
    .values({
      id: environmentId,
      kind: "localmachine",
      hostId,
      hostScope: "local",
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .run();
  db.insert(projectEnvironment)
    .values({
      projectId: input.projectId,
      environmentId,
      kind: "localmachine",
      activeKind: "localmachine",
      slotKey: hostId,
      createdBy: projectRow.createdBy,
      description: input.description ?? "本机环境",
      revision: 1,
      config: {},
      attachedAt: input.now,
      retiredAt: null,
      updatedAt: input.now,
    })
    .onConflictDoNothing()
    .run();
  return environmentId;
}

/**
 * A container Project can own several independent targets. Without `slotKey` this is the
 * Project's first container target (idempotent); callers that want another one pass their
 * own slot key. The Docker container and volume are provisioned later by acquire.
 */
export function ensureContainerEnvironment(input: {
  projectId: string;
  now: Date;
  slotKey?: string;
  description?: string;
}): string {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, input.projectId))
    .get();
  if (!profile || profile.environmentKind !== "container") {
    throw new Error("Project 当前环境类型不是 container");
  }
  const slotKey = input.slotKey ?? "container";
  const existing = db
    .select({ id: projectEnvironment.environmentId })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, input.projectId),
        eq(projectEnvironment.kind, "container"),
        eq(projectEnvironment.slotKey, slotKey),
        isNull(projectEnvironment.retiredAt),
      ),
    )
    .get();
  if (existing) return existing.id;
  const projectRow = db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (!projectRow) throw new Error("Project 不存在");
  const hostId = ensureLocalHost(input.now);
  const reused = reactivateBinding({
    projectId: input.projectId,
    kind: profile.environmentKind,
    slotKey,
    activeKind: profile.environmentKind,
    now: input.now,
    description: input.description,
  });
  if (reused) return reused;
  const environmentId = newId(ID_PREFIXES.environment);
  db.insert(environment)
    .values({
      id: environmentId,
      kind: "container",
      hostId,
      hostScope: "local",
      createdAt: input.now,
    })
    .run();
  db.insert(projectEnvironment)
    .values({
      projectId: input.projectId,
      environmentId,
      kind: "container",
      activeKind: "container",
      slotKey,
      createdBy: projectRow.createdBy,
      description: input.description ?? "Container 环境",
      revision: 1,
      config: {},
      attachedAt: input.now,
      retiredAt: null,
      updatedAt: input.now,
    })
    .run();
  return environmentId;
}

/**
 * A worktree Project can own several independent targets. Without `slotKey` this is the
 * Project's first worktree target (idempotent); a caller that wants another one passes its
 * own slot key, which keeps earlier targets alive and independent.
 */
export function ensureWorktreeEnvironment(input: {
  projectId: string;
  now: Date;
  slotKey?: string;
  description?: string;
}): string {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, input.projectId))
    .get();
  if (!profile || profile.environmentKind !== "worktree") {
    throw new Error("Project 当前环境类型不是 worktree");
  }
  const slotKey = input.slotKey ?? "worktree";
  const existing = db
    .select({ id: projectEnvironment.environmentId })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, input.projectId),
        eq(projectEnvironment.kind, "worktree"),
        eq(projectEnvironment.slotKey, slotKey),
        isNull(projectEnvironment.retiredAt),
      ),
    )
    .get();
  if (existing) return existing.id;
  const projectRow = db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (!projectRow) throw new Error("Project 不存在");
  const hostId = ensureLocalHost(input.now);
  const reused = reactivateBinding({
    projectId: input.projectId,
    kind: profile.environmentKind,
    slotKey,
    activeKind: profile.environmentKind,
    now: input.now,
    description: input.description,
  });
  if (reused) return reused;
  const environmentId = newId(ID_PREFIXES.environment);
  db.insert(environment)
    .values({
      id: environmentId,
      kind: "worktree",
      hostId,
      hostScope: "local",
      createdAt: input.now,
    })
    .run();
  db.insert(projectEnvironment)
    .values({
      projectId: input.projectId,
      environmentId,
      kind: "worktree",
      activeKind: "worktree",
      slotKey,
      createdBy: projectRow.createdBy,
      description: input.description ?? "Worktree 环境",
      revision: 1,
      config: {},
      attachedAt: input.now,
      retiredAt: null,
      updatedAt: input.now,
    })
    .run();
  return environmentId;
}
