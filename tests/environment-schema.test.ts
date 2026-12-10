import { describe, expect, it } from "vite-plus/test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase } from "../src/db/migrate";
import { openDatabase } from "../src/db/connection";

function createOldMigrations(directory: string): string {
  const oldFolder = join(directory, "old-drizzle");
  mkdirSync(join(oldFolder, "meta"), { recursive: true });
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 70);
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
            active_kind: "remote_machine",
            slot_key: "eh_00000001",
            created_by: "human",
            description: "",
            revision: 1,
            config: "{}",
            attached_at: 2,
            retired_at: null,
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

  it("rejects a localmachine target on a worker host and a second kind for the same Project", () => {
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
              "INSERT INTO environment(id,kind,host_id,host_scope,created_at) VALUES ('env_00000001','localmachine','eh_00000001','worker',1)",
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
            "INSERT INTO environment(id,kind,host_id,host_scope,created_at) VALUES ('env_00000002','localmachine','eh_00000002','local',1)",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO environment(id,kind,host_id,host_scope,created_at) VALUES ('env_00000003','container','eh_00000002','local',1)",
          )
          .run();
        sqlite
          .prepare(
            "INSERT INTO project_environment(project_id,environment_id,kind,active_kind,slot_key,created_by,description,revision,config,attached_at,retired_at,updated_at) VALUES ('prj_00000001','env_00000002','localmachine','localmachine','eh_00000002','human','',1,'{}',2,NULL,2)",
          )
          .run();

        expect(() =>
          sqlite
            .prepare(
              "INSERT INTO project_environment(project_id,environment_id,kind,active_kind,slot_key,created_by,description,revision,config,attached_at,retired_at,updated_at) VALUES ('prj_00000001','env_00000003','container','container','container-slot','human','',1,'{}',2,NULL,2)",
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
});
