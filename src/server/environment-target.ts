import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { environment, environmentHost, projectEnvironment } from "../db/schema";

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
