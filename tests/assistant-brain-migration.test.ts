import Database from "better-sqlite3";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
  entries: { tag: string }[];
};
const migrations = journal.entries.map((entry) => ({
  tag: entry.tag,
  statements: readFileSync(`drizzle/${entry.tag}.sql`, "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean),
}));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("upgrades legacy Agent settings, run history, brain attempts and grants to explicit sides", () => {
  const directory = mkdtempSync(join(tmpdir(), "sprout-agent-side-migration-"));
  directories.push(directory);
  const before = join(directory, "before");
  mkdirSync(join(before, "meta"), { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex(({ tag }) => tag === "0082_agent_execution_sides"),
  );
  for (const { tag } of entries) cpSync(join("drizzle", `${tag}.sql`), join(before, `${tag}.sql`));
  writeFileSync(join(before, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
  const sqlite = new Database(join(directory, "agent.sqlite"));
  try {
    sqlite.pragma("foreign_keys = OFF");
    migrate(drizzle(sqlite), { migrationsFolder: before });
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(`
      INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
      VALUES ('human','Human','sides@test.example',0,1,1);
      INSERT INTO project(id,name,created_by,created_at,updated_at) VALUES ('p','P','human',1,1);
      INSERT INTO agent_profile(id,name,purpose,model,effort,brain_model,brain_effort,created_by,created_at,updated_at) VALUES
        ('assistant','Assistant','assistant','chat-model','low','work-model','high','human',1,1),
        ('worker','Worker','worker','worker-model','medium',NULL,NULL,'human',1,1);
      INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,created_at,updated_at) VALUES
        ('assistant-dm','p','dm','human','human','human',1,1),
        ('worker-dm','p','dm','human','human','human',1,1);
      INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES
        ('assistant-instance','assistant','assistant-dm','p'), ('worker-instance','worker','worker-dm','p');
      INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,session_id,settled_at,config_snapshot) VALUES
        ('chat-run','assistant-instance','assistant-dm','p','req','interrupted','assistant-session',10,'{"purpose":"assistant"}'),
        ('queued-chat-run','assistant-instance','assistant-dm','p','req','queued','assistant-session',NULL,NULL),
        ('worker-run','worker-instance','worker-dm','p','req','interrupted','worker-session',10,NULL);
      INSERT INTO assistant_brain(id,assistant_chat_id,project_id,agent_profile_id,created_at)
      VALUES ('abn_00000001','assistant-dm','p','assistant',1000);
      INSERT INTO assistant_brain_task(id,brain_id,sequence,status,brief,context,model,effort,attempt_count,queued_at,updated_at,started_at)
      VALUES ('abt_00000001','abn_00000001',1,'running','brief','[]','work-model','high',1,1000,1000,1000);
      INSERT INTO assistant_brain_attempt(id,task_id,attempt_number,status,model,effort,started_at)
      VALUES ('aba_00000001','abt_00000001',1,'running','work-model','high',1000);
      INSERT INTO remote_tool_grant(id,secret_hash,purpose,user_id,project_id,chat_id,instance_id,run_id,issued_at,expires_at) VALUES
        ('chat-grant',printf('%064d',1),'assistant','human','p','assistant-dm','assistant-instance','chat-run',1,2),
        ('worker-grant',printf('%064d',2),'worker','human','p','worker-dm','worker-instance','worker-run',1,2);
    `);
    migrate(drizzle(sqlite), { migrationsFolder: "drizzle" });
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    const profiles = sqlite
      .prepare(
        "SELECT id, model, effort, chat_side_enabled, chat_side_model, chat_side_effort FROM agent_profile ORDER BY id",
      )
      .all();
    expect(profiles).toEqual([
      {
        id: "assistant",
        model: "work-model",
        effort: "high",
        chat_side_enabled: 1,
        chat_side_model: "chat-model",
        chat_side_effort: "low",
      },
      {
        id: "worker",
        model: "worker-model",
        effort: "medium",
        chat_side_enabled: 0,
        chat_side_model: null,
        chat_side_effort: null,
      },
    ]);
    expect(sqlite.prepare("SELECT id, side, session_id FROM agent_run ORDER BY id").all()).toEqual([
      { id: "chat-run", side: "chat", session_id: "assistant-session" },
      { id: "queued-chat-run", side: "chat", session_id: "assistant-session" },
      { id: "worker-run", side: "working", session_id: "worker-session" },
    ]);
    expect(sqlite.prepare("SELECT side FROM assistant_brain_attempt").get()).toEqual({
      side: "working",
    });
    expect(sqlite.prepare("SELECT id, side FROM remote_tool_grant ORDER BY id").all()).toEqual([
      { id: "chat-grant", side: "chat" },
      { id: "worker-grant", side: "working" },
    ]);
    sqlite.exec(`
      INSERT INTO agent_profile(id,name,created_by,created_at,updated_at) VALUES ('new-worker','New Worker','human',1,1);
      INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,session_id)
      VALUES ('default-run','worker-instance','worker-dm','p','req','queued','worker-session');
    `);
    expect(
      sqlite.prepare("SELECT chat_side_enabled FROM agent_profile WHERE id='new-worker'").get(),
    ).toEqual({ chat_side_enabled: 0 });
    expect(sqlite.prepare("SELECT side FROM agent_run WHERE id='default-run'").get()).toEqual({
      side: "working",
    });
    for (const statement of [
      "UPDATE agent_profile SET chat_side_enabled=2",
      "UPDATE agent_run SET side='unknown'",
      "UPDATE assistant_brain_attempt SET side='chat'",
      "UPDATE remote_tool_grant SET side='unknown'",
    ])
      expect(() => sqlite.exec(statement)).toThrow(/CHECK constraint failed/);
  } finally {
    sqlite.close();
  }
});

describe("assistant brain 0081 data migration", () => {
  it("preserves legacy result delivery state and backfills task/steer Human sources", async () => {
    const directory = mkdtempSync(join(tmpdir(), "sprout-brain-migration-"));
    directories.push(directory);
    const sqlite = new Database(join(directory, "brain.sqlite"));
    try {
      sqlite.pragma("foreign_keys = OFF");
      for (const migration of migrations.filter((m) => m.tag < "0081"))
        for (const statement of migration.statements) sqlite.exec(statement);

      sqlite.exec(`
        INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
        VALUES ('usr_m','Migration','migration@test.example',0,1,1);
        INSERT INTO project(id,name,created_by,created_at,updated_at)
        VALUES ('prj_m','Migration project','usr_m',1,1);
        INSERT INTO agent_profile(id,name,purpose,created_by,created_at,updated_at)
        VALUES ('apf_m','Migration assistant','assistant','usr_m',1,1);
        INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,created_at,updated_at)
        VALUES ('cht_m','prj_m','dm','human','usr_m','usr_m',1,1);
        INSERT INTO assistant_brain(id,assistant_chat_id,project_id,agent_profile_id,created_at)
        VALUES ('abn_00000001','cht_m','prj_m','apf_m',1000000);
        INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES
          ('msg_h1','cht_m','human','usr_m','first',1000),
          ('msg_h2','cht_m','human','usr_m','second',2000),
          ('msg_h3','cht_m','human','usr_m','third',3000),
          ('msg_h4','cht_m','human','usr_m','fourth',4000);
      `);

      const insertTask = (id: string, sequence: number, queuedAt: number, status: string) =>
        sqlite
          .prepare(
            `INSERT INTO assistant_brain_task
              (id,brain_id,sequence,status,brief,context,model,effort,attempt_count,queued_at,updated_at,started_at,finished_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            "abn_00000001",
            sequence,
            status,
            "brief",
            "[]",
            "model",
            "high",
            status === "queued" ? 0 : 1,
            queuedAt,
            queuedAt,
            status === "queued" ? null : queuedAt,
            status === "completed" ? queuedAt + 1000 : null,
          );
      const insertRunningAttempt = (id: string, taskId: string) =>
        sqlite
          .prepare(
            `INSERT INTO assistant_brain_attempt
              (id,task_id,attempt_number,status,model,effort,started_at)
             VALUES (?,?,1,'running','model','high',?)`,
          )
          .run(id, taskId, 1500);
      const succeedAttemptAndCompleteTask = (id: string, taskId: string) => {
        sqlite
          .prepare(
            `UPDATE assistant_brain_attempt SET status='succeeded', finished_at=2000 WHERE id=?`,
          )
          .run(id);
        sqlite
          .prepare(
            `UPDATE assistant_brain_task SET status='completed', finished_at=2000 WHERE id=?`,
          )
          .run(taskId);
      };
      const insertResult = (
        id: string,
        taskId: string,
        attemptId: string,
        sequence: number,
        status: "pending" | "delivered" | "acknowledged" | "superseded",
      ) => {
        const deliveredAt = status === "pending" || status === "superseded" ? null : 2000;
        const acknowledgedAt = status === "acknowledged" ? 2500 : null;
        const supersededAt = status === "superseded" ? 2000 : null;
        const supersededReason = status === "superseded" ? "old" : null;
        sqlite
          .prepare(
            `INSERT INTO assistant_brain_result
              (id,brain_id,task_id,attempt_id,sequence,kind,content,delivery_status,
               created_at,delivered_at,acknowledged_at,superseded_at,superseded_reason)
             VALUES (?,?,?,?,?,'message',?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            "abn_00000001",
            taskId,
            attemptId,
            sequence,
            JSON.stringify({ kind: "message", text: "done" }),
            status,
            2000,
            deliveredAt,
            acknowledgedAt,
            supersededAt,
            supersededReason,
          );
      };

      const resultStatuses: Array<"pending" | "delivered" | "acknowledged" | "superseded"> = [
        "pending",
        "delivered",
        "acknowledged",
        "superseded",
      ];
      resultStatuses.forEach((status, index) => {
        const suffix = String(index + 1);
        const taskId = `abt_0000000${suffix}`;
        insertTask(taskId, index + 1, 1000000, "running");
        insertRunningAttempt(`aba_0000000${suffix}`, taskId);
        succeedAttemptAndCompleteTask(`aba_0000000${suffix}`, taskId);
        insertResult(`abr_0000000${suffix}`, taskId, `aba_0000000${suffix}`, index + 1, status);
      });

      insertTask("abt_00000010", 10, 2000000, "running");
      insertRunningAttempt("aba_00000010", "abt_00000010");
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_steer(id,task_id,sequence,body,created_at)
           VALUES ('abs_00000001','abt_00000010',1,'more context',3000000)`,
        )
        .run();
      insertTask("abt_00000011", 11, 4000000, "queued");

      const migration = migrations.find((m) => m.tag.startsWith("0081_"));
      expect(migration).toBeTruthy();
      for (const statement of migration!.statements) sqlite.exec(statement);
      sqlite.pragma("foreign_keys = ON");

      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      const result = (id: string) =>
        sqlite
          .prepare(
            `SELECT delivery_status, delivered_at, acknowledged_at, delivered_message_id, legacy_delivery
             FROM assistant_brain_result WHERE id=?`,
          )
          .get(id) as {
          delivery_status: string;
          delivered_at: number | null;
          acknowledged_at: number | null;
          delivered_message_id: string | null;
          legacy_delivery: number;
        };
      expect(result("abr_00000001")).toEqual({
        delivery_status: "pending",
        delivered_at: null,
        acknowledged_at: null,
        delivered_message_id: null,
        legacy_delivery: 0,
      });
      expect(result("abr_00000002")).toEqual({
        delivery_status: "delivered",
        delivered_at: 2000,
        acknowledged_at: null,
        delivered_message_id: null,
        legacy_delivery: 1,
      });
      expect(result("abr_00000003")).toEqual({
        delivery_status: "acknowledged",
        delivered_at: 2000,
        acknowledged_at: 2500,
        delivered_message_id: null,
        legacy_delivery: 1,
      });
      expect(result("abr_00000004")).toMatchObject({
        delivery_status: "superseded",
        delivered_at: null,
        legacy_delivery: 0,
      });

      const task = (id: string) =>
        sqlite
          .prepare(
            "SELECT source_message_id, source_message_rowid FROM assistant_brain_task WHERE id=?",
          )
          .get(id) as { source_message_id: string | null; source_message_rowid: number };
      expect(task("abt_00000001")).toEqual({ source_message_id: null, source_message_rowid: 1 });
      expect(task("abt_00000010")).toEqual({ source_message_id: null, source_message_rowid: 2 });
      expect(task("abt_00000011").source_message_rowid).toBe(4);
      expect(
        sqlite
          .prepare("SELECT source_message_id FROM assistant_brain_steer WHERE id='abs_00000001'")
          .get(),
      ).toEqual({ source_message_id: "msg_h3" });

      for (const later of migrations.filter((m) => m.tag > migration!.tag))
        for (const statement of later.statements) sqlite.exec(statement);

      process.env.DATABASE_URL = join(directory, "brain.sqlite");
      process.env.BETTER_AUTH_SECRET = "m".repeat(64);
      process.env.SPROUT_PI_ENABLED = "false";
      const brainDomain = await import("../src/domain/assistant-brain");
      expect(brainDomain.getAssistantBrainResult("abr_00000002").deliveryStatus).toBe("delivered");
      expect(brainDomain.getAssistantBrainResult("abr_00000003").deliveryStatus).toBe(
        "acknowledged",
      );
      expect(
        brainDomain.listAssistantBrainResults("cht_m").map((item) => item.deliveryStatus),
      ).toEqual(["pending", "delivered", "acknowledged", "superseded"]);
      expect(brainDomain.listPendingAssistantBrainResults("cht_m").map((item) => item.id)).toEqual([
        "abr_00000001",
      ]);
    } finally {
      sqlite.close();
    }
  });
});
