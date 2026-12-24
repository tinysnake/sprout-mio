import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

const directory = mkdtempSync(join(tmpdir(), "project-lead-migration-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("Project Lead 迁移回填", () => {
  it("保留已有显式任命，否则按最早加入的普通 worker 回填，assistant 不参与", () => {
    const migrations = join(directory, "drizzle");
    mkdirSync(join(migrations, "meta"), { recursive: true });
    for (const file of readdirSync("drizzle")) {
      if (file.endsWith(".sql")) cpSync(join("drizzle", file), join(migrations, file));
    }
    const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
      entries: { tag: string }[];
    };
    const before = {
      ...journal,
      entries: journal.entries.slice(
        0,
        journal.entries.findIndex((entry) => entry.tag === "0077_grey_plazm"),
      ),
    };
    writeFileSync(join(migrations, "meta", "_journal.json"), JSON.stringify(before));

    const sqlite = new Database(join(directory, "migration.sqlite"));
    sqlite.pragma("foreign_keys = OFF");
    migrate(drizzle(sqlite), { migrationsFolder: migrations });

    sqlite
      .prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u','u','u@e.test',0,1,1)",
      )
      .run();
    for (const id of ["p1", "p2", "p3"])
      sqlite
        .prepare(
          "INSERT INTO project(id,name,kind,created_by,created_at,updated_at) VALUES (?,?,'coding','u',1,1)",
        )
        .run(id, id);
    const profiles: [string, string, string][] = [
      ["a1", "assistant", "a1"],
      ["w1", "worker", "w1"],
      ["w2", "worker", "w2"],
      ["w3", "worker", "w3"],
    ];
    for (const [id, purpose, name] of profiles)
      sqlite
        .prepare(
          "INSERT INTO agent_profile(id,name,purpose,persona,harness,created_by,created_at,updated_at) VALUES (?,?,?,'','pi','u',1,1)",
        )
        .run(id, name, purpose);
    const add = (projectId: string, agentId: string, addedAt: number) =>
      sqlite
        .prepare(
          "INSERT INTO project_member(project_id,agent_profile_id,added_by,added_at) VALUES (?,?,'u',?)",
        )
        .run(projectId, agentId, addedAt);
    add("p1", "a1", 1);
    add("p1", "w3", 30);
    add("p1", "w2", 20);
    add("p1", "w1", 20);
    add("p2", "a1", 1);
    add("p3", "w3", 30);
    add("p3", "w1", 20);

    const sql = readFileSync("drizzle/0077_grey_plazm.sql", "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement);
    }
    const lead = (id: string) =>
      (
        sqlite.prepare("SELECT lead_profile_id FROM project WHERE id=?").get(id) as {
          lead_profile_id: string | null;
        }
      ).lead_profile_id;
    expect(lead("p1")).toBe("w1"); // addedAt 20 并列，按 agentProfileId
    expect(lead("p2")).toBeNull(); // 只有 assistant，保持等待首位合格 Agent
    expect(lead("p3")).toBe("w1"); // 按 membership addedAt 而非创建顺序
    sqlite.close();
  });
});
