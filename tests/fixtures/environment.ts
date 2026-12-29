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
  const environmentHasProject =
    (
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM pragma_table_info('environment') WHERE name='project_id'",
        )
        .get() as { n: number }
    ).n > 0;
  if (environmentHasProject) {
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO environment(project_id,id,kind,host_id,host_scope,created_at) VALUES (?,?,'remote_machine',?,'worker',?)",
      )
      .run(input.projectId, environmentId, hostId, now);
  } else {
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO environment(id,kind,host_id,host_scope,created_at) VALUES (?,'remote_machine',?,'worker',?)",
      )
      .run(environmentId, hostId, now);
  }
  const oldProjectEnvironment =
    (
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM pragma_table_info('project_environment') WHERE name='active_kind'",
        )
        .get() as { n: number }
    ).n > 0;
  if (oldProjectEnvironment) {
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO project_environment(project_id,environment_id,kind,active_kind,slot_key,created_by,description,revision,config,attached_at,retired_at,updated_at) VALUES (?,?,'remote_machine','remote_machine',?,?,'',1,'{}',?,NULL,?)",
      )
      .run(input.projectId, environmentId, input.machineId, input.createdBy, now, now);
  } else {
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO project_environment(project_id,environment_id,kind,created_by,description,revision,config,attached_at,updated_at) VALUES (?,?,'remote_machine',?,'',1,'{}',?,?)",
      )
      .run(input.projectId, environmentId, input.createdBy, now, now);
  }
  return environmentId;
}
