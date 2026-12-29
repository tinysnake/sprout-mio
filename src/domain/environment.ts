import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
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

/** 新工作空间的句柄：Project 内唯一的 slug。 */
export function newWorkspaceId(): string {
  return `ws_${newId(ID_PREFIXES.workspace).slice(3)}`;
}

/** `env_<machine8><project8>` 是 Machine 绑定的确定性句柄，普通工作空间不得占用。 */
const REMOTE_ENVIRONMENT_ID = /^env_[0-9a-f]{8}[0-9a-f]{8}$/;

const DEFAULT_DESCRIPTION: Record<EnvironmentKind, string> = {
  remote_machine: "",
  localmachine: "本机环境",
  container: "容器工作空间",
  worktree: "Worktree 工作空间",
};

export function defaultWorkspaceDescription(kind: EnvironmentKind): string {
  return DEFAULT_DESCRIPTION[kind];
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
  const existing = db
    .select()
    .from(environment)
    .where(and(eq(environment.projectId, input.projectId), eq(environment.id, environmentId)))
    .get();
  if (existing && (existing.kind !== "remote_machine" || existing.hostId !== hostId)) {
    throw new EnvironmentError("conflict", "Machine 环境句柄已被其他工作空间占用");
  }
  ensureRemoteHost(input.machineId, input.now);
  db.insert(projectProfile)
    .values({ projectId: input.projectId, updatedAt: input.now })
    .onConflictDoNothing()
    .run();
  db.insert(environment)
    .values({
      projectId: input.projectId,
      id: environmentId,
      kind: "remote_machine",
      hostId,
      hostScope: "worker",
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .run();
  db.insert(projectEnvironment)
    .values({
      projectId: input.projectId,
      environmentId,
      kind: "remote_machine",
      createdBy: input.createdBy,
      description: input.description,
      revision: 1,
      config: {},
      attachedAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoNothing()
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

export function localBinding(
  projectId: string,
  environmentId: string,
): typeof projectEnvironment.$inferSelect | undefined {
  return db
    .select()
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, projectId),
        eq(projectEnvironment.environmentId, environmentId),
      ),
    )
    .get();
}

/**
 * 新建一个工作空间身份（不含 provider 资源）：kind 固定为创建时的 Project 环境类型，
 * 之后切换 Project 环境类型不影响已有工作空间。
 */
export function createWorkspaceEnvironment(input: {
  projectId: string;
  kind: EnvironmentKind;
  environmentId?: string;
  description?: string;
  now: Date;
}): string {
  const projectRow = db.select().from(project).where(eq(project.id, input.projectId)).get();
  if (!projectRow) throw new Error("Project 不存在");
  if (input.kind === "remote_machine") {
    throw new EnvironmentError("validation_failed", "远程 Machine 工作空间由 Machine 绑定创建");
  }
  if (input.kind === "localmachine") {
    return ensureLocalEnvironment(
      input.projectId,
      input.now,
      input.environmentId,
      input.description,
    );
  }
  const environmentId = input.environmentId ?? newWorkspaceId();
  if (
    input.environmentId !== undefined &&
    (REMOTE_ENVIRONMENT_ID.test(environmentId) ||
      environmentId === localEnvironmentId(input.projectId))
  ) {
    throw new EnvironmentError("conflict", "该工作空间名被系统保留");
  }
  const existing = localBinding(input.projectId, environmentId);
  if (existing) {
    if (existing.kind !== input.kind) {
      throw new EnvironmentError("conflict", "同名工作空间已存在且类型不同");
    }
    return existing.environmentId;
  }
  const orphan = db
    .select()
    .from(environment)
    .where(and(eq(environment.projectId, input.projectId), eq(environment.id, environmentId)))
    .get();
  if (orphan) throw new EnvironmentError("conflict", "该工作空间名已被占用");
  const hostId = ensureLocalHost(input.now);
  db.insert(environment)
    .values({
      projectId: input.projectId,
      id: environmentId,
      kind: input.kind,
      hostId,
      hostScope: "local",
      createdAt: input.now,
    })
    .run();
  db.insert(projectEnvironment)
    .values({
      projectId: input.projectId,
      environmentId,
      kind: input.kind,
      createdBy: projectRow.createdBy,
      description: input.description ?? defaultWorkspaceDescription(input.kind),
      revision: 1,
      config: {},
      attachedAt: input.now,
      updatedAt: input.now,
    })
    .run();
  return environmentId;
}

/**
 * 一个 Project 只有一个本机环境：句柄由 Project id 决定，重复调用返回同一行。
 * 创建时若 Profile 不是 localmachine，只有带显式句柄（本机确定性 id）才允许，供 acquire 入口创建。
 */
export function ensureLocalEnvironment(
  projectId: string,
  now: Date,
  explicitId?: string,
  description?: string,
): string {
  const environmentId = localEnvironmentId(projectId);
  if (explicitId !== undefined && explicitId !== environmentId) {
    throw new EnvironmentError("conflict", "本机工作空间句柄由 Project id 决定");
  }
  const existing = localBinding(projectId, environmentId);
  if (existing) return existing.environmentId;
  const projectRow = db.select().from(project).where(eq(project.id, projectId)).get();
  if (!projectRow) throw new Error("Project 不存在");
  const hostId = ensureLocalHost(now);
  db.insert(environment)
    .values({
      projectId,
      id: environmentId,
      kind: "localmachine",
      hostId,
      hostScope: "local",
      createdAt: now,
    })
    .run();
  db.insert(projectEnvironment)
    .values({
      projectId,
      environmentId,
      kind: "localmachine",
      createdBy: projectRow.createdBy,
      description: description ?? defaultWorkspaceDescription("localmachine"),
      revision: 1,
      config: {},
      attachedAt: now,
      updatedAt: now,
    })
    .run();
  return environmentId;
}
