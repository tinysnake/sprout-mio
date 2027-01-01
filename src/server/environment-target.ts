import { and, eq } from "drizzle-orm";
import { db } from "../db";
import {
  environment,
  environmentHost,
  environmentLease,
  environmentResource,
  projectEnvironment,
} from "../db/schema";

/** A project-owned environment and the host that backs it. */
export type EnvironmentTarget = {
  projectId: string;
  environmentId: string;
  kind: typeof environment.$inferSelect.kind;
  hostId: string;
  hostScope: typeof environmentHost.$inferSelect.scope;
  /** The Machine backing a worker host; null for local hosts. Transport/inventory only. */
  machineId: string | null;
};

const targetSelection = {
  projectId: projectEnvironment.projectId,
  environmentId: projectEnvironment.environmentId,
  kind: environment.kind,
  hostId: environment.hostId,
  hostScope: environment.hostScope,
  machineId: environmentHost.machineId,
};

export function environmentTarget(
  projectId: string,
  environmentId: string,
): EnvironmentTarget | undefined {
  return db
    .select(targetSelection)
    .from(projectEnvironment)
    .innerJoin(
      environment,
      and(
        eq(environment.projectId, projectEnvironment.projectId),
        eq(environment.id, projectEnvironment.environmentId),
      ),
    )
    .leftJoin(
      environmentHost,
      and(
        eq(environmentHost.id, environment.hostId),
        eq(environmentHost.scope, environment.hostScope),
      ),
    )
    .where(
      and(
        eq(projectEnvironment.projectId, projectId),
        eq(projectEnvironment.environmentId, environmentId),
      ),
    )
    .get();
}

export type EnvironmentHostTarget = {
  environmentId: string;
  kind: typeof environment.$inferSelect.kind;
  hostId: string;
  hostScope: typeof environmentHost.$inferSelect.scope;
  machineId: string | null;
};

export function environmentTargetForEnvironmentId(
  environmentId: string,
): EnvironmentHostTarget | undefined {
  return db
    .select({
      environmentId: environment.id,
      kind: environment.kind,
      hostId: environment.hostId,
      hostScope: environment.hostScope,
      machineId: environmentHost.machineId,
    })
    .from(environment)
    .leftJoin(
      environmentHost,
      and(
        eq(environmentHost.id, environment.hostId),
        eq(environmentHost.scope, environment.hostScope),
      ),
    )
    .where(eq(environment.id, environmentId))
    .get();
}

/** Resolves the remote-machine environment a Machine was mapped to in Phase 1. */
export function environmentTargetForMachine(
  projectId: string,
  machineId: string,
): EnvironmentTarget | undefined {
  return db
    .select(targetSelection)
    .from(projectEnvironment)
    .innerJoin(
      environment,
      and(
        eq(environment.projectId, projectEnvironment.projectId),
        eq(environment.id, projectEnvironment.environmentId),
      ),
    )
    .innerJoin(
      environmentHost,
      and(
        eq(environmentHost.id, environment.hostId),
        eq(environmentHost.scope, environment.hostScope),
      ),
    )
    .where(
      and(
        eq(projectEnvironment.projectId, projectId),
        eq(environmentHost.machineId, machineId),
        eq(environment.kind, "remote_machine"),
      ),
    )
    .get();
}

/**
 * 已退役的工作空间：最新 resource 已 destroyed 且租约 free。数据和持有者都不在了，读投影
 * 不再列出这一行；行本身保留，之后用同一 handle acquire 会建出新 resource 并回到列表。
 */
export function retiredEnvironmentIds(projectId: string): Set<string> {
  const latest = new Map<string, { incarnation: number; state: string }>();
  for (const row of db
    .select({
      environmentId: environmentResource.environmentId,
      incarnation: environmentResource.incarnation,
      state: environmentResource.state,
    })
    .from(environmentResource)
    .where(eq(environmentResource.projectId, projectId))
    .all()) {
    const current = latest.get(row.environmentId);
    if (!current || row.incarnation > current.incarnation) {
      latest.set(row.environmentId, { incarnation: row.incarnation, state: row.state });
    }
  }
  const leases = new Map(
    db
      .select({ environmentId: environmentLease.environmentId, state: environmentLease.state })
      .from(environmentLease)
      .where(eq(environmentLease.projectId, projectId))
      .all()
      .map(
        (row: { environmentId: string; state: string }) => [row.environmentId, row.state] as const,
      ),
  );
  const retired = new Set<string>();
  for (const [environmentId, resource] of latest) {
    if (resource.state !== "destroyed") continue;
    const leaseState = leases.get(environmentId);
    if (leaseState === undefined || leaseState === "free") retired.add(environmentId);
  }
  return retired;
}
