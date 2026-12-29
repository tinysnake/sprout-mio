import { describe, expect, it } from "vite-plus/test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase } from "../src/db/migrate";
import { openDatabase } from "../src/db/connection";

function createOldMigrations(directory: string, maxIdx = 70): string {
  const oldFolder = join(directory, "old-drizzle");
  mkdirSync(join(oldFolder, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= maxIdx);
  for (const entry of journal.entries) {
    copyFileSync(join("drizzle", `${entry.tag}.sql`), join(oldFolder, `${entry.tag}.sql`));
  }
  writeFileSync(join(oldFolder, "meta", "_journal.json"), JSON.stringify(journal));
  return oldFolder;
}

function seedOldDatabase(file: string): void {
  const { sqlite } = openDatabase(file);
  try {
    sqlite.exec(`
      INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
        VALUES ('human','Human','environment-schema@test',0,1,1);
      INSERT INTO project(id,name,created_by)
        VALUES ('prj_00000001','Project','human');
      INSERT INTO machine(id,name,root_directory,created_by,created_at,updated_at)
        VALUES ('mch_00000001','Machine','/tmp/root','human',1,1);
      INSERT INTO project_machine(project_id,machine_id,created_by,description,revision,created_at,updated_at)
        VALUES ('prj_00000001','mch_00000001','human','',1,2,2);
      INSERT INTO project_profile(project_id,default_branch,updated_at)
        VALUES ('prj_00000001','main',2);
    `);
  } finally {
    sqlite.close();
  }
}

describe("environment target schema", () => {
  it("backfills machines and project bindings as remote_machine targets", () => {
    const directory = mkdtempSync(join(tmpdir(), "environment-schema-"));
    const file = join(directory, "upgrade.sqlite");
    try {
      const oldFolder = createOldMigrations(directory);
      migrateDatabase(file, oldFolder);
      seedOldDatabase(file);
      migrateDatabase(file);

      const { sqlite } = openDatabase(file);
      try {
        expect(sqlite.prepare("SELECT * FROM environment_host").all()).toEqual([
          {
            id: "eh_00000001",
            scope: "worker",
            machine_id: "mch_00000001",
            identity_key: "machine:mch_00000001",
            created_at: 1,
            updated_at: 1,
          },
        ]);
        expect(sqlite.prepare("SELECT * FROM environment").all()).toEqual([
          {
            project_id: "prj_00000001",
            id: "env_0000000100000001",
            kind: "remote_machine",
            host_id: "eh_00000001",
            host_scope: "worker",
            created_at: 2,
          },
        ]);
        expect(sqlite.prepare("SELECT * FROM project_environment").all()).toEqual([
          {
            project_id: "prj_00000001",
            environment_id: "env_0000000100000001",
            kind: "remote_machine",
            created_by: "human",
            description: "",
            revision: 1,
            config: "{}",
            attached_at: 2,
            updated_at: 2,
          },
        ]);
        expect(sqlite.prepare("SELECT * FROM project_profile").get()).toMatchObject({
          project_id: "prj_00000001",
          environment_kind: "remote_machine",
          environment_settings_json: '{"kind":"remote_machine"}',
          environment_revision: 1,
        });
        expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      } finally {
        sqlite.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("maps an existing active Crew resource request onto its environment lease incarnation", () => {
    const directory = mkdtempSync(join(tmpdir(), "environment-crew-migration-"));
    const file = join(directory, "upgrade.sqlite");
    try {
      const oldFolder = createOldMigrations(directory, 92);
      migrateDatabase(file, oldFolder);
      const old = openDatabase(file);
      try {
        old.sqlite.exec(`
          INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
            VALUES ('human','Human','crew-migration@test',0,1,1);
          INSERT INTO project(id,name,created_by)
            VALUES ('prj_00000001','Project','human');
          INSERT INTO project_profile(project_id,default_branch,environment_kind,environment_settings_json,environment_revision,updated_at)
            VALUES ('prj_00000001','main','remote_machine','{"kind":"remote_machine"}',1,1);
          INSERT INTO machine(id,name,root_directory,created_by,created_at,updated_at)
            VALUES ('mch_00000001','Machine','/tmp/root','human',1,1);
          INSERT INTO project_machine(project_id,machine_id,created_by,description,revision,created_at,updated_at)
            VALUES ('prj_00000001','mch_00000001','human','',1,1,1);
          INSERT INTO project_machine_membership(project_id,machine_id,epoch,state,joined_at)
            VALUES ('prj_00000001','mch_00000001',1,'active',1);
          INSERT INTO environment_host(id,scope,machine_id,identity_key,created_at,updated_at)
            VALUES ('eh_00000001','worker','mch_00000001','machine:mch_00000001',1,1);
          INSERT INTO environment(project_id,id,kind,host_id,host_scope,created_at)
            VALUES ('prj_00000001','env_0000000100000001','remote_machine','eh_00000001','worker',1);
          INSERT INTO project_environment(project_id,environment_id,kind,created_by,description,revision,config,attached_at,updated_at)
            VALUES ('prj_00000001','env_0000000100000001','remote_machine','human','',1,'{}',1,1);
          INSERT INTO agent_profile(id,name,created_by) VALUES ('apf_00000001','Lead','human');
          INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,lead_profile_id)
            VALUES ('cht_00000001','prj_00000001','crew','human','human','human','apf_00000001');
          INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id)
            VALUES ('ins_00000001','apf_00000001','cht_00000001','prj_00000001');
          INSERT INTO agent_run(id,instance_id,project_id,chat_id,request_id,status,started_at,session_id)
            VALUES ('run_00000001','ins_00000001','prj_00000001','cht_00000001','req_run','running',1,'session');
          INSERT INTO environment_lease(project_id,environment_id,incarnation,generation,state,holder_instance_id,owner_kind,holder_crew_chat_id,changed_at)
            VALUES ('prj_00000001','env_0000000100000001',3,1,'held',NULL,'crew','cht_00000001',1);
          INSERT INTO lease_authorization(project_id,environment_id,generation,holder_instance_id,owner_kind,owner_crew_chat_id,state,issued_at,reason)
            VALUES ('prj_00000001','env_0000000100000001',1,'ins_00000001','crew','cht_00000001','active',1,'grant');
          INSERT INTO lease_grant(id,project_id,environment_id,generation,crew_chat_id,crew_epoch,subject_kind,delegation_id,attempt,expires_at,grantor_instance_id,grantee_instance_id,grantee_run_id,state,request_id,issued_at)
            VALUES ('lgr_00000001','prj_00000001','env_0000000100000001',1,'cht_00000001',0,'lead_run',NULL,NULL,1000,'ins_00000001','ins_00000001','run_00000001','active','req_grant',10);
          INSERT INTO crew_resource_request(id,project_id,crew_chat_id,crew_epoch,revision,subject_kind,delegation_id,attempt,run_id,instance_id,chat_id,machine_id,membership_epoch,directory_real_path,directory_revision,operations_json,client_request_id,payload_hash,approval,approved_by_profile_id,approved_by_instance_id,state,mutation_id,grant_id,generation,created_at,updated_at,released_at,reason)
            VALUES ('crq_00000001','prj_00000001','cht_00000001',0,0,'lead_run',NULL,NULL,'run_00000001','ins_00000001','cht_00000001','mch_00000001',1,'/tmp/root',1,'["shell"]','client-1','${"a".repeat(64)}','approved','apf_00000001','ins_00000001','active',NULL,'lgr_00000001',1,1,1,NULL,NULL);
        `);
      } finally {
        old.sqlite.close();
      }
      migrateDatabase(file);
      const { sqlite } = openDatabase(file);
      try {
        expect(
          sqlite
            .prepare(
              "SELECT environment_id, incarnation, state, generation, grant_id FROM crew_resource_request WHERE id='crq_00000001'",
            )
            .get(),
        ).toEqual({
          environment_id: "env_0000000100000001",
          incarnation: 3,
          state: "active",
          generation: 1,
          grant_id: "lgr_00000001",
        });
        expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      } finally {
        sqlite.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a localmachine target on a worker host and allows several workspaces per Project", () => {
    const directory = mkdtempSync(join(tmpdir(), "environment-schema-"));
    const file = join(directory, "constraints.sqlite");
    try {
      migrateDatabase(file);
      const { sqlite } = openDatabase(file);
      try {
        sqlite.exec(`
          INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
            VALUES ('human','Human','environment-constraints@test',0,1,1);
          INSERT INTO project(id,name,created_by)
            VALUES ('prj_00000001','Project','human');
          INSERT INTO machine(id,name,root_directory,created_by,created_at,updated_at)
            VALUES ('mch_00000001','Machine','/tmp/root','human',1,1);
          INSERT INTO project_profile(project_id,default_branch,environment_kind,environment_settings_json,environment_revision,updated_at)
            VALUES ('prj_00000001','main','localmachine','{"kind":"localmachine"}',1,1);
          INSERT INTO environment_host(id,scope,machine_id,identity_key,created_at,updated_at)
            VALUES ('eh_00000001','worker','mch_00000001','machine:mch_00000001',1,1);
          INSERT INTO environment_host(id,scope,machine_id,identity_key,created_at,updated_at)
            VALUES ('eh_00000002','local',NULL,'local:test',1,1);
        `);

        expect(() =>
          sqlite
            .prepare(
              "INSERT INTO environment(project_id,id,kind,host_id,host_scope,created_at) VALUES ('prj_00000001','env_00000001','localmachine','eh_00000001','worker',1)",
            )
            .run(),
        ).toThrow(/CHECK/);

        expect(() =>
          sqlite
            .prepare(
              "INSERT INTO environment_host(id,scope,machine_id,identity_key,created_at,updated_at) VALUES ('eh_00000003','local',NULL,'local:test-2',1,1)",
            )
            .run(),
        ).toThrow(/UNIQUE/);

        sqlite
          .prepare(
            "INSERT INTO environment(project_id,id,kind,host_id,host_scope,created_at) VALUES ('prj_00000001','env_00000002','localmachine','eh_00000002','local',1)",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO environment(project_id,id,kind,host_id,host_scope,created_at) VALUES ('prj_00000001','env_00000003','container','eh_00000002','local',1)",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO project_environment(project_id,environment_id,kind,created_by,description,revision,config,attached_at,updated_at) VALUES ('prj_00000001','env_00000002','localmachine','human','',1,'{}',2,2)",
          )
          .run();

        expect(() =>
          sqlite
            .prepare(
              "INSERT INTO project_environment(project_id,environment_id,kind,created_by,description,revision,config,attached_at,updated_at) VALUES ('prj_00000001','env_00000003','container','human','',1,'{}',2,2)",
            )
            .run(),
        ).not.toThrow();
        expect(() =>
          sqlite
            .prepare(
              "INSERT INTO project_environment(project_id,environment_id,kind,created_by,description,revision,config,attached_at,updated_at) VALUES ('prj_00000001','env_00000003','localmachine','human','',1,'{}',2,2)",
            )
            .run(),
        ).toThrow(/UNIQUE|CONSTRAINT/);

        expect(() =>
          sqlite
            .prepare(
              "INSERT INTO environment(project_id,id,kind,host_id,host_scope,created_at) VALUES ('prj_missing','env_00000004','localmachine','eh_00000002','local',1)",
            )
            .run(),
        ).toThrow(/FOREIGN KEY/);
        expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      } finally {
        sqlite.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("migrates machine leases to the environment key and rejects a stale generation", () => {
    const directory = mkdtempSync(join(tmpdir(), "environment-lease-migration-"));
    const file = join(directory, "upgrade.sqlite");
    try {
      const oldFolder = createOldMigrations(directory, 71);
      migrateDatabase(file, oldFolder);
      seedOldDatabase(file);
      const old = openDatabase(file);
      try {
        old.sqlite.exec(`
          INSERT INTO environment_host(id,scope,machine_id,identity_key,created_at,updated_at)
            VALUES ('eh_00000001','worker','mch_00000001','machine:mch_00000001',1,1);
          INSERT INTO environment(id,kind,host_id,host_scope,created_at)
            VALUES ('env_0000000100000001','remote_machine','eh_00000001','worker',2);
          INSERT INTO project_environment(project_id,environment_id,kind,active_kind,slot_key,created_by,description,revision,config,attached_at,updated_at)
            VALUES ('prj_00000001','env_0000000100000001','remote_machine','remote_machine','eh_00000001','human','',1,'{}',2,2);
          INSERT INTO agent_profile(id,name,created_by) VALUES ('agp_00000001','Worker','human');
          INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by)
            VALUES ('cnv_00000001','prj_00000001','crew','human','human','human');
          INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id)
            VALUES ('ins_00000001','agp_00000001','cnv_00000001','prj_00000001');
          INSERT INTO machine_lease(project_id,machine_id,generation,state,holder_instance_id,owner_kind,holder_crew_chat_id,changed_at)
            VALUES ('prj_00000001','mch_00000001',2,'held','ins_00000001','instance',NULL,3);
          INSERT INTO lease_authorization(project_id,machine_id,generation,holder_instance_id,owner_kind,owner_crew_chat_id,state,issued_at,reason)
            VALUES ('prj_00000001','mch_00000001',2,'ins_00000001','instance',NULL,'active',3,'acquire');
        `);
      } finally {
        old.sqlite.close();
      }
      migrateDatabase(file);

      const { sqlite } = openDatabase(file);
      try {
        expect(
          sqlite
            .prepare(
              "SELECT generation,state,incarnation FROM environment_lease WHERE project_id=? AND environment_id=?",
            )
            .get("prj_00000001", "env_0000000100000001"),
        ).toEqual({ generation: 2, state: "held", incarnation: 1 });
        expect(
          sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='machine_lease'")
            .get(),
        ).toBeUndefined();
        const columns = (table: string) =>
          sqlite
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map((column) => (column as { name: string }).name);
        for (const table of [
          "environment_lease",
          "lease_authorization",
          "lease_mutation",
          "lease_grant",
          "lease_escrow",
        ]) {
          expect(columns(table)).toContain("environment_id");
          expect(columns(table)).not.toContain("machine_id");
        }
        expect(columns("remote_execution")).toContain("environment_id");
        expect(columns("remote_execution")).toContain("machine_id");
        sqlite
          .prepare(
            "INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,started_at,session_id) VALUES ('run_00000001','ins_00000001','cnv_00000001','prj_00000001','req_00000001','running',10,'ins_00000001')",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES ('boot_00000001',1,'ready',1,'test')",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO machine_connection(machine_id,generation,attempt_id,boot_id,status,opened_at,last_seen_at,seq) VALUES ('mch_00000001',1,'att_00000001','boot_00000001','open',1,1,0)",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO worker_exchange_frame(machine_id,connection_generation,seq,payload_hash,response_json,created_at) VALUES ('mch_00000001',1,1,?,?,10)",
          )
          .run("a".repeat(64), "{}");
        const insertExecution = (id: string, requestId: string, generation: number) =>
          sqlite
            .prepare(
              `INSERT INTO remote_execution(id,project_id,environment_id,incarnation,machine_id,authorization_generation,holder_instance_id,run_id,chat_id,request_id,payload_hash,operation_json,state,created_at,dispatch_deadline_at,log_state,log_sealed)
               VALUES (?, 'prj_00000001','env_0000000100000001',1,'mch_00000001',?,'ins_00000001','run_00000001','cnv_00000001',?,?,?, 'queued', 10, 20, 'none', 0)`,
            )
            .run(
              id,
              generation,
              requestId,
              "b".repeat(64),
              JSON.stringify({ kind: "shell", command: "true" }),
            );
        insertExecution("exe_00000001", "req_00000002", 2);
        expect(() => insertExecution("exe_00000002", "req_00000003", 1)).toThrow(
          /FOREIGN KEY constraint failed/,
        );
      } finally {
        sqlite.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
