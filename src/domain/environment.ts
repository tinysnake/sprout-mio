import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { environment, environmentHost, projectEnvironment, projectProfile } from "../db/schema";

/** Environment ids for a Machine binding are deterministic: migration 0071 uses the same rule. */
export function remoteHostId(machineId: string): string {
  return `eh_${machineId.slice(4)}`;
}

export function remoteEnvironmentId(projectId: string, machineId: string): string {
  return `env_${machineId.slice(4, 12)}${projectId.slice(4, 12)}`;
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
  if (!existing)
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
