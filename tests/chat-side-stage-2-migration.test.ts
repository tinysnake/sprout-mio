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
const cleanupTag = "0084_chat_side_stage_2";
const cleanupSql = readFileSync(`drizzle/${cleanupTag}.sql`, "utf8");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("chat-side Stage 2 legacy cleanup", () => {
  it("invalidates old pending proposals and intents, preserves delivered history, and suppresses out-of-project rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "sprout-chat-side-stage2-migration-"));
    directories.push(directory);
    const before = join(directory, "before");
    mkdirSync(join(before, "meta"), { recursive: true });
    const entries = journal.entries.slice(
      0,
      journal.entries.findIndex(({ tag }) => tag === cleanupTag),
    );
    for (const { tag } of entries)
      cpSync(join("drizzle", `${tag}.sql`), join(before, `${tag}.sql`));
    writeFileSync(join(before, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
    const sqlite = new Database(join(directory, "stage2.sqlite"));
    try {
      sqlite.pragma("foreign_keys = OFF");
      migrate(drizzle(sqlite), { migrationsFolder: before });
      sqlite.pragma("foreign_keys = ON");
      sqlite.exec(`
        INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
        VALUES ('human','Human','stage2@test.example',0,1,1);
        INSERT INTO project(id,name,created_by,created_at,updated_at)
        VALUES ('p1','P1','human',1,1), ('p2','P2','human',1,1);
        INSERT INTO agent_profile(id,name,created_by,created_at,updated_at)
        VALUES ('agent','Agent','human',1,1);
        INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,created_at,updated_at) VALUES
          ('assistant-dm','p1','dm','human','human','human',1,1),
          ('target-dm','p1','dm','human','human','human',1,1),
          ('other-p2','p2','dm','human','human','human',1,1);
        INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id)
        VALUES ('instance','agent','assistant-dm','p1');
        INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,session_id,settled_at)
        VALUES ('run','instance','assistant-dm','p1','req','interrupted','session',10);
        INSERT INTO assistant_proposal(id,assistant_chat_id,source_run_id,human_id,target,target_project_id,target_chat_id,agent_profile_id,instance_id,body,operation_hash,status,created_at,expires_at) VALUES
          ('prop_pending','assistant-dm','run','human','{"kind":"project_lead","projectId":"p1"}','p1','target-dm','agent','instance','old pending','hash1','pending',10,100),
          ('prop_submitted','assistant-dm','run','human','{"kind":"project_lead","projectId":"p1"}','p1','target-dm','agent','instance','old done','hash2','submitted',10,100);
        INSERT INTO assistant_watch(id,assistant_chat_id,target_project_id,target_chat_id,consented_by,interval_seconds,consented_at,revoked_at) VALUES
          ('watch-cross','assistant-dm','p2','other-p2','human',60,10,NULL),
          ('watch-valid','assistant-dm','p1','target-dm','human',60,10,NULL);
        INSERT INTO assistant_event(id,assistant_chat_id,event_key,fact,created_at,decision_resolved_at,decision_rejected_at,suppressed_at,message_id) VALUES
          ('ev_bad_target','assistant-dm','bad','{"kind":"decision","targetProjectId":"p2","targetChatId":"target-dm"}',10,NULL,NULL,NULL,NULL),
          ('ev_watch_intent','assistant-dm','intent','{"kind":"decision","targetProjectId":"p1","targetChatId":"target-dm","watchIntent":true}',10,NULL,NULL,NULL,NULL),
          ('ev_watch_revoked','assistant-dm','revoked','{"kind":"decision","targetProjectId":"p2","targetChatId":"other-p2","watchId":"watch-cross"}',10,NULL,NULL,NULL,NULL),
          ('ev_proposal','assistant-dm','proposal','{"kind":"decision","targetProjectId":"p1","targetChatId":"target-dm","proposalId":"prop_pending"}',10,NULL,NULL,NULL,NULL),
          ('ev_history','assistant-dm','history','{"kind":"decision","targetProjectId":"p1","targetChatId":"target-dm","watchIntent":true}',10,5,NULL,NULL,'msg_history'),
          ('ev_delivered_intent','assistant-dm','delivered-intent','{"kind":"decision","targetProjectId":"p1","targetChatId":"target-dm","watchIntent":true}',10,NULL,NULL,NULL,'msg_delivered');
        INSERT INTO assistant_watch_summary(event_id,status,attempts,next_attempt_at) VALUES
          ('ev_watch_intent','pending',0,1),
          ('ev_delivered_intent','pending',0,1),
          ('ev_history','completed',0,1);
      `);
      // 表重建迁移要求连接级关闭外键（与 src/db/migrate.ts 一致）。
      sqlite.pragma("foreign_keys = OFF");
      migrate(drizzle(sqlite), { migrationsFolder: "drizzle" });
      sqlite.pragma("foreign_keys = ON");
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(sqlite.prepare("SELECT id,status FROM assistant_proposal ORDER BY id").all()).toEqual([
        { id: "prop_pending", status: "revoked" },
        { id: "prop_submitted", status: "submitted" },
      ]);
      expect(
        sqlite
          .prepare("SELECT id, revoked_at IS NULL AS active FROM assistant_watch ORDER BY id")
          .all(),
      ).toEqual([
        { id: "watch-cross", active: 0 },
        { id: "watch-valid", active: 1 },
      ]);
      expect(
        sqlite
          .prepare(
            "SELECT id, suppressed_at IS NOT NULL AS suppressed, decision_rejected_at IS NOT NULL AS rejected, decision_resolved_at IS NOT NULL AS resolved, message_id FROM assistant_event ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "ev_bad_target", suppressed: 1, rejected: 0, resolved: 0, message_id: null },
        {
          id: "ev_delivered_intent",
          suppressed: 0,
          rejected: 1,
          resolved: 1,
          message_id: "msg_delivered",
        },
        { id: "ev_history", suppressed: 0, rejected: 0, resolved: 1, message_id: "msg_history" },
        { id: "ev_proposal", suppressed: 1, rejected: 0, resolved: 0, message_id: null },
        { id: "ev_watch_intent", suppressed: 1, rejected: 1, resolved: 1, message_id: null },
        { id: "ev_watch_revoked", suppressed: 1, rejected: 0, resolved: 0, message_id: null },
      ]);
      expect(
        sqlite
          .prepare("SELECT event_id,status FROM assistant_watch_summary ORDER BY event_id")
          .all(),
      ).toEqual([
        { event_id: "ev_delivered_intent", status: "suppressed" },
        { event_id: "ev_history", status: "completed" },
        { event_id: "ev_watch_intent", status: "suppressed" },
      ]);
      const eventCount = sqlite.prepare("SELECT count(*) AS n FROM assistant_event").get() as {
        n: number;
      };
      const summaryCount = sqlite
        .prepare("SELECT count(*) AS n FROM assistant_watch_summary")
        .get() as { n: number };
      const proposalCount = sqlite
        .prepare("SELECT count(*) AS n FROM assistant_proposal")
        .get() as { n: number };
      expect(eventCount.n).toBe(6);
      expect(summaryCount.n).toBe(3);
      expect(proposalCount.n).toBe(2);
      for (const statement of cleanupSql
        .split("--> statement-breakpoint")
        .map((value) => value.trim())
        .filter(Boolean)
        .filter(
          (value) =>
            !value.includes("ADD `chat_side_assistant`") &&
            !value.includes("SET `chat_side_assistant` = 1"),
        ))
        sqlite.exec(statement);
      expect(sqlite.prepare("SELECT count(*) AS n FROM assistant_event").get()).toEqual({ n: 6 });
      expect(
        sqlite
          .prepare(
            "SELECT id, decision_rejected_at IS NOT NULL AS rejected, message_id FROM assistant_event WHERE id IN ('ev_watch_intent','ev_delivered_intent') ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "ev_delivered_intent", rejected: 1, message_id: "msg_delivered" },
        { id: "ev_watch_intent", rejected: 1, message_id: null },
      ]);
      expect(
        sqlite.prepare("SELECT id FROM assistant_proposal WHERE status='pending'").all(),
      ).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
