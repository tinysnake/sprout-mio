import { remoteEnvironmentId, remoteHostId } from "../../src/contracts/environment";

type Sqlite = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
  };
};

/** Seeds the Phase 1 environment rows for a directly-inserted remote Machine binding. */
export function ensureTestEnvironment(
  sqlite: Sqlite,
  input: { projectId: string; machineId: string; createdBy: string; now?: number },
) {
  const now = input.now ?? 1;
  const baseEnvironmentId = remoteEnvironmentId(input.projectId, input.machineId);
  const existing = sqlite
    .prepare("SELECT project_id FROM project_environment WHERE environment_id=?")
    .get(baseEnvironmentId) as { project_id: string } | undefined;
  const environmentId =
    existing && existing.project_id !== input.projectId
      ? `${baseEnvironmentId}_${input.projectId}`
      : baseEnvironmentId;
  const hostId = remoteHostId(input.machineId);
  sqlite
    .prepare("INSERT OR IGNORE INTO project_profile(project_id,updated_at) VALUES (?,?)")
    .run(input.projectId, now);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO environment_host(id,scope,machine_id,identity_key,created_at,updated_at) VALUES (?,'worker',?,?,?,?)",
    )
    .run(hostId, input.machineId, `machine:${input.machineId}`, now, now);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO environment(id,kind,host_id,host_scope,created_at) VALUES (?,'remote_machine',?,'worker',?)",
    )
    .run(environmentId, hostId, now);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO project_environment(project_id,environment_id,kind,active_kind,slot_key,created_by,description,revision,config,attached_at,updated_at) VALUES (?,?,'remote_machine','remote_machine',?,?,'',1,'{}',?,?)",
    )
    .run(input.projectId, environmentId, hostId, input.createdBy, now, now);
  return environmentId;
}
