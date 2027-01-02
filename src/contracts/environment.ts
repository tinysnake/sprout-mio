import { z } from "zod";
import {
  appIdPattern,
  ENVIRONMENT_ID_SLUG,
  environmentIdSchema,
  ID_PREFIXES,
  workspaceIdPrefix,
  type EnvironmentId,
} from "./ids";
export { ENVIRONMENT_ID_SLUG, environmentIdSchema, workspaceIdPrefix, type EnvironmentId };
import { machineIdSchema } from "./machine";

export const ENVIRONMENT_KINDS = [
  "remote_machine",
  "localmachine",
  "container",
  "worktree",
] as const;

export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];
export const environmentKindSchema = z.enum(ENVIRONMENT_KINDS);

export function isEnvironmentId(value: string): value is EnvironmentId {
  return ENVIRONMENT_ID_SLUG.test(value);
}

export type EnvironmentHostId = `${typeof ID_PREFIXES.environmentHost}_${string}`;
export const environmentHostIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.environmentHost));

/** Deterministic ids for a Machine binding; migration 0071 and runtime must agree. */
export function remoteHostId(machineId: string): string {
  return `eh_${machineId.slice(4)}`;
}

export function remoteEnvironmentId(projectId: string, machineId: string): string {
  return `env_${machineId.slice(4, 12)}${projectId.slice(4, 12)}`;
}

/**
 * 本机 supervisor 只有一行：一台机器上的所有 Project 共用它，和 Machine 无关。
 * 固定 id 让运行时与迁移 / 测试能对上号（必须保持 hex 字符）。
 */
export const LOCAL_ENVIRONMENT_HOST_ID = "eh_10ca1000";

export const environmentHostScopeSchema = z.enum(["local", "worker"]);
export type EnvironmentHostScope = z.infer<typeof environmentHostScopeSchema>;

export const environmentHostSchema = z.strictObject({
  id: environmentHostIdSchema,
  scope: environmentHostScopeSchema,
  machineId: machineIdSchema.nullable(),
  identityKey: z.string().trim().min(1).max(500),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type EnvironmentHost = z.infer<typeof environmentHostSchema>;

export const environmentSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  id: environmentIdSchema,
  kind: environmentKindSchema,
  hostId: environmentHostIdSchema,
  hostScope: environmentHostScopeSchema,
  createdAt: z.iso.datetime(),
});
export type Environment = z.infer<typeof environmentSchema>;

export const projectEnvironmentSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  environmentId: environmentIdSchema,
  kind: environmentKindSchema,
  description: z.string().max(500),
  revision: z.number().int().min(1),
  attachedAt: z.iso.datetime(),
});
export type ProjectEnvironment = z.infer<typeof projectEnvironmentSchema>;

export const environmentBoundarySchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  environmentId: environmentIdSchema,
  hostId: environmentHostIdSchema,
  boundaryKey: z.string().trim().min(1).max(4096),
  claimedAt: z.iso.datetime(),
});
export type EnvironmentBoundary = z.infer<typeof environmentBoundarySchema>;

export const ENVIRONMENT_HEALTH_STATES = [
  "ready",
  "stopped",
  "missing",
  "unreachable",
  "ambiguous",
] as const;
export const environmentHealthStateSchema = z.enum(ENVIRONMENT_HEALTH_STATES);
export type EnvironmentHealthState = z.infer<typeof environmentHealthStateSchema>;

/** `ambiguous` 不能用旧结果顶替：调用方必须把它当未知处理，不能重放副作用。 */
export const environmentHealthSchema = z.strictObject({
  environmentId: environmentIdSchema,
  state: environmentHealthStateSchema,
  detail: z.string().max(500).nullable(),
});
export type EnvironmentHealth = z.infer<typeof environmentHealthSchema>;

export const ENVIRONMENT_RESOURCE_STATES = [
  "creating",
  "ready",
  "retained",
  "lost",
  "destroyed",
] as const;
export const environmentResourceStateSchema = z.enum(ENVIRONMENT_RESOURCE_STATES);
export type EnvironmentResourceState = z.infer<typeof environmentResourceStateSchema>;

/**
 * 保留工作空间的可判定性：clean 可安全复用/清理，dirty 保留，unknown 表示无法判定
 * （fail-closed：既不自动销毁也不复用）。reason 是机器可读的判定原因，展示层负责翻译。
 */
export const workspaceCleanlinessViewSchema = z.strictObject({
  state: z.enum(["clean", "dirty", "unknown"]),
  reason: z.string().nullable(),
});
export type WorkspaceCleanlinessView = z.infer<typeof workspaceCleanlinessViewSchema>;

export const environmentResourceSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  environmentId: environmentIdSchema,
  incarnation: z.number().int().min(1),
  state: environmentResourceStateSchema,
  providerRef: z.record(z.string(), z.unknown()).nullable(),
  settingsSnapshot: z.record(z.string(), z.unknown()).nullable(),
  profileRevision: z.number().int().min(1),
  createdAt: z.iso.datetime(),
  changedAt: z.iso.datetime(),
});
export type EnvironmentResource = z.infer<typeof environmentResourceSchema>;

/** The host scope each kind may use. Container may run on either a local or a worker host. */
export function environmentKindHostScopes(kind: EnvironmentKind): readonly EnvironmentHostScope[] {
  switch (kind) {
    case "remote_machine":
      return ["worker"];
    case "localmachine":
    case "worktree":
      return ["local"];
    case "container":
      return ["local", "worker"];
  }
}

/* Phase 6: read model for the Project environment settings page and detail page. */

export const environmentLeaseSummarySchema = z.strictObject({
  state: z.enum(["free", "held", "fencing"]),
  generation: z.number().int().min(0),
  holderInstanceId: z.string().nullable(),
  ownerKind: z.enum(["instance", "crew"]).nullable(),
  changedAt: z.iso.datetime(),
});
export type EnvironmentLeaseSummary = z.infer<typeof environmentLeaseSummarySchema>;

export const environmentProviderRefSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);
export type EnvironmentProviderRef = z.infer<typeof environmentProviderRefSchema>;

export const environmentResourceSummarySchema = z.strictObject({
  incarnation: z.number().int().min(1),
  state: environmentResourceStateSchema,
  providerRef: environmentProviderRefSchema.nullable(),
  changedAt: z.iso.datetime(),
});
export type EnvironmentResourceSummary = z.infer<typeof environmentResourceSummarySchema>;

export const projectEnvironmentViewSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  environmentId: environmentIdSchema,
  kind: environmentKindSchema,
  description: z.string(),
  revision: z.number().int().min(1),
  attachedAt: z.iso.datetime(),
  hostId: environmentHostIdSchema,
  hostScope: environmentHostScopeSchema,
  lease: environmentLeaseSummarySchema.nullable(),
  resource: environmentResourceSummarySchema.nullable(),
  /** 仅对 retained 的 worktree/container 计算；其他情况为 null。 */
  cleanliness: workspaceCleanlinessViewSchema.nullable(),
});
export type ProjectEnvironmentView = z.infer<typeof projectEnvironmentViewSchema>;

/** 人类显式销毁工作空间资源时的动作：`keep` 保留，`stop` 停止容器保留下次启动，`remove` 删除数据。 */
export const ENVIRONMENT_RELEASE_POLICIES = ["keep", "stop", "remove"] as const;
export const environmentReleasePolicySchema = z.enum(ENVIRONMENT_RELEASE_POLICIES);
export type EnvironmentReleasePolicy = z.infer<typeof environmentReleasePolicySchema>;

export const releaseEnvironmentInputSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  environmentId: environmentIdSchema,
  policy: environmentReleasePolicySchema,
});
export type ReleaseEnvironmentInput = z.infer<typeof releaseEnvironmentInputSchema>;

export const releaseEnvironmentResultSchema = z.strictObject({
  environmentId: environmentIdSchema,
  policy: environmentReleasePolicySchema,
  releasedAt: z.iso.datetime(),
});
export type ReleaseEnvironmentResult = z.infer<typeof releaseEnvironmentResultSchema>;
