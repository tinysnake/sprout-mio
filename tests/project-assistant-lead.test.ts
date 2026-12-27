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
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

const directory = mkdtempSync(join(tmpdir(), "project-assistant-lead-"));
process.env.DATABASE_URL = join(directory, "domain.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject, getProject } = await import("../src/domain/project");
const {
  AgentError,
  ProjectMemberRemovalBlockedError,
  addProjectMember,
  createAgentProfile,
  forceRemoveProjectMember,
  removeProjectMember,
} = await import("../src/domain/agent");

const owner = { userId: "pa-owner", requestId: "req_pa_owner" };
const otherOwner = { userId: "pa-other", requestId: "req_pa_other" };
for (const user of [owner.userId, otherOwner.userId])
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(user, user, `${user}@example.test`);

const count = (sql: string, ...params: unknown[]) =>
  (sqlite.prepare(sql).get(...params) as { n: number }).n;
const projectRow = (id: string) =>
  sqlite.prepare("select lead_profile_id, updated_at from project where id=?").get(id) as {
    lead_profile_id: string | null;
    updated_at: number;
  };
const profileRow = (id: string) =>
  sqlite.prepare("select * from agent_profile where id=?").get(id) as
    | {
        id: string;
        name: string;
        purpose: string;
        job_title: string | null;
        chat_side_enabled: number;
        chat_side_assistant: number;
        created_by: string;
      }
    | undefined;
const memberIds = (projectId: string) =>
  (
    sqlite
      .prepare(
        "select agent_profile_id from project_member where project_id=? order by added_at, agent_profile_id",
      )
      .all(projectId) as { agent_profile_id: string }[]
  ).map((row) => row.agent_profile_id);

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Project 小助理 Lead 领域约束", () => {
  it("创建 Project 时在同一事务取得账号唯一助理并设为成员，所有 Project 复用同一 Profile", () => {
    const project = createProject({ name: "Assistant project" }, owner);

    expect(project.leadProfileId).not.toBeNull();
    const profile = profileRow(project.leadProfileId!);
    expect(profile).toMatchObject({
      id: project.leadProfileId,
      purpose: "assistant",
      job_title: null,
      chat_side_enabled: 1,
      chat_side_assistant: 1,
      created_by: owner.userId,
    });
    expect(profile?.name).toBe("Lulu");
    expect(memberIds(project.id)).toEqual([project.leadProfileId]);
    expect(getProject(project.id, owner).leadProfileId).toBe(project.leadProfileId);

    // 同一 owner 的第二个 Project 复用同一账号唯一助理，各 Project 仍独立维护成员关系。
    const second = createProject({ name: "Second assistant project" }, owner);
    expect(second.leadProfileId).toBe(project.leadProfileId);
    expect(profileRow(second.leadProfileId!)?.purpose).toBe("assistant");
    expect(memberIds(second.id)).toEqual([second.leadProfileId]);
  });

  it("账号 bootstrap 默认 Project 时默认 Agent 即固定小助理，并同时成为初始 Crew lead", async () => {
    const bootstrap = await import("../src/domain/bootstrap");
    sqlite
      .prepare(
        "insert into user(id,name,email,email_verified,created_at,updated_at) values ('pa-boot','pa-boot','pa-boot@e.test',0,1,1)",
      )
      .run();
    const boot = bootstrap.createDefaultProjectForHuman("pa-boot", "req_pa_boot", new Date(100000));
    const row = projectRow(boot.projectId);
    expect(row.lead_profile_id).toBe(boot.agentProfileId);
    expect(profileRow(boot.agentProfileId)).toMatchObject({
      purpose: "assistant",
      job_title: null,
      chat_side_enabled: 1,
      chat_side_assistant: 1,
      created_by: "pa-boot",
    });
    expect(profileRow(boot.agentProfileId)?.name).toBe(bootstrap.defaultProjectSeed.agentName);
    expect(memberIds(boot.projectId)).toEqual([boot.agentProfileId]);
    const crew = sqlite
      .prepare("select lead_profile_id from chat where project_id=? and kind='crew'")
      .get(boot.projectId) as { lead_profile_id: string | null };
    expect(crew.lead_profile_id).toBe(boot.agentProfileId);
  });

  it("创建中途失败时 Project、小助理 Profile 与成员关系一起回滚", () => {
    const beforeProfiles = count(
      "select count(*) n from agent_profile where created_by=?",
      owner.userId,
    );
    const beforeProjects = count("select count(*) n from project where created_by=?", owner.userId);
    expect(() =>
      createProject({ name: "Rollback project" }, owner, {
        afterProjectInsert: () => {
          throw new Error("stop after project insert");
        },
      }),
    ).toThrow("stop after project insert");
    expect(count("select count(*) n from agent_profile where created_by=?", owner.userId)).toBe(
      beforeProfiles,
    );
    expect(count("select count(*) n from project where created_by=?", owner.userId)).toBe(
      beforeProjects,
    );
    expect(
      count(
        "select count(*) n from project_member pm join project p on p.id=pm.project_id where p.name=?",
        "Rollback project",
      ),
    ).toBe(0);
  });

  it("阻止手动换任：任何 负责人 UPDATE都被拒绝且不改写 Project 或诊断", () => {
    const project = createProject({ name: "No reassign" }, owner);
    const worker = createAgentProfile({ name: "Reassign worker" }, owner);
    addProjectMember(project.id, worker.id, owner);
    const before = projectRow(project.id);
    const beforeDiag = count(
      "select count(*) n from diagnostic_event where project_id=? and event='project.lead_changed'",
      project.id,
    );

    for (const target of [worker.id, project.leadProfileId!]) {
      if (target !== project.leadProfileId) {
        expect(() =>
          sqlite.prepare("update project set lead_profile_id=? where id=?").run(target, project.id),
        ).toThrow();
      }
    }
    expect(() =>
      sqlite.prepare("update project set lead_profile_id=NULL where id=?").run(project.id),
    ).toThrow();
    expect(projectRow(project.id)).toEqual(before);
    expect(
      count(
        "select count(*) n from diagnostic_event where project_id=? and event='project.lead_changed'",
        project.id,
      ),
    ).toBe(beforeDiag);
  });

  it("加入普通成员不改变小助理 Lead，且旧 worker 仍可普通移除或强制移除", () => {
    const project = createProject({ name: "Member changes" }, owner);
    const lead = project.leadProfileId!;
    const firstWorker = createAgentProfile({ name: "First worker" }, owner);
    const secondWorker = createAgentProfile({ name: "Second worker" }, owner);
    addProjectMember(project.id, firstWorker.id, owner);
    addProjectMember(project.id, secondWorker.id, owner);

    expect(projectRow(project.id).lead_profile_id).toBe(lead);
    expect(
      count(
        "select count(*) n from diagnostic_event where project_id=? and event='project.lead_changed'",
        project.id,
      ),
    ).toBe(0);
    // 初始 Crew 由项目小助理负责。
    const crew = sqlite
      .prepare("select lead_profile_id from chat where project_id=? and kind='crew'")
      .get(project.id) as { lead_profile_id: string | null };
    expect(crew.lead_profile_id).toBe(lead);

    // 普通移除旧 worker 不受 Lead 换任限制影响。
    removeProjectMember(project.id, secondWorker.id, owner);
    expect(memberIds(project.id)).not.toContain(secondWorker.id);

    // 强制移除旧 worker 也不要求先换任；小助理 Lead 保持不变。
    const outcome = forceRemoveProjectMember(project.id, firstWorker.id, {
      ...owner,
      bootId: "boot-pa",
      now: new Date(),
    });
    expect(outcome.removed).toBe(true);
    expect(memberIds(project.id)).not.toContain(firstWorker.id);
    expect(projectRow(project.id).lead_profile_id).toBe(lead);
  });

  it("小助理 Lead 不可普通移除、不可强制移除，也不能被直接删成员行", () => {
    const project = createProject({ name: "Protected assistant" }, owner);
    const lead = project.leadProfileId!;

    let blocked: unknown;
    try {
      removeProjectMember(project.id, lead, owner);
    } catch (error) {
      blocked = error;
    }
    expect(blocked).toBeInstanceOf(ProjectMemberRemovalBlockedError);
    expect(
      (blocked as InstanceType<typeof ProjectMemberRemovalBlockedError>).details.blockers,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "project_lead" })]));

    let forceBlocked: unknown;
    try {
      forceRemoveProjectMember(project.id, lead, {
        ...owner,
        bootId: "boot-pa-force",
        now: new Date(),
      });
    } catch (error) {
      forceBlocked = error;
    }
    expect(forceBlocked).toBeInstanceOf(AgentError);

    expect(memberIds(project.id)).toContain(lead);
    expect(profileRow(lead)?.purpose).toBe("assistant");
    expect(projectRow(project.id).lead_profile_id).toBe(lead);
    expect(() =>
      sqlite
        .prepare("delete from project_member where project_id=? and agent_profile_id=?")
        .run(project.id, lead),
    ).toThrow(/project_assistant_cannot_be_removed/);
  });

  it("自动创建缺失的小助理也覆盖直接写入的空 Lead Project", () => {
    sqlite
      .prepare(
        "insert into project(id,name,kind,created_by,created_at,updated_at) values ('pa-raw-project','Raw','coding',?,10,10)",
      )
      .run(owner.userId);
    const raw = projectRow("pa-raw-project");
    expect(raw.lead_profile_id).not.toBeNull();
    expect(profileRow(raw.lead_profile_id!)?.purpose).toBe("assistant");
    expect(profileRow(raw.lead_profile_id!)?.chat_side_enabled).toBe(1);
    expect(profileRow(raw.lead_profile_id!)?.chat_side_assistant).toBe(1);
    expect(memberIds("pa-raw-project")).toContain(raw.lead_profile_id);
  });

  it("直接写入指向账号 assistant 的 Lead 时数据库自动补齐成员行，且账号已有小助理", () => {
    const assistantId = profileRow(
      (
        sqlite
          .prepare("select lead_profile_id from project where created_by=? limit 1")
          .get(owner.userId) as { lead_profile_id: string }
      ).lead_profile_id,
    )!.id;
    sqlite
      .prepare(
        "insert into project(id,name,kind,lead_profile_id,created_by,created_at,updated_at) values ('pa-raw-explicit','Raw explicit','coding',?,?,11,11)",
      )
      .run(assistantId, owner.userId);
    expect(projectRow("pa-raw-explicit").lead_profile_id).toBe(assistantId);
    expect(memberIds("pa-raw-explicit")).toEqual([assistantId]);
  });

  it("数据库拒绝把 Lead 指向非 assistant、清空 Lead、变更小助理 purpose", () => {
    const project = createProject({ name: "Db invariants" }, owner);
    const worker = createAgentProfile({ name: "Db invariant worker" }, owner);
    addProjectMember(project.id, worker.id, owner);
    const lead = project.leadProfileId!;

    expect(() =>
      sqlite.prepare("update project set lead_profile_id=? where id=?").run(worker.id, project.id),
    ).toThrow();
    expect(() =>
      sqlite.prepare("update project set lead_profile_id=NULL where id=?").run(project.id),
    ).toThrow();
    expect(() =>
      sqlite.prepare("update agent_profile set purpose='worker' where id=?").run(lead),
    ).toThrow(/immutable/);
  });
});

describe("存量 Project 小助理迁移", () => {
  it("保留旧 worker 与其他资料历史，缺失小助理自动创建，多位按最早加入稳定选择", () => {
    const migrationDir = mkdtempSync(join(tmpdir(), "project-assistant-migration-"));
    const migrations = join(migrationDir, "drizzle");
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
        journal.entries.findIndex((entry) => entry.tag === "0087_project_assistant_lead"),
      ),
    };
    writeFileSync(join(migrations, "meta", "_journal.json"), JSON.stringify(before));
    const databaseFile = join(migrationDir, "legacy.sqlite");
    const legacy = new Database(databaseFile);
    legacy.pragma("foreign_keys = OFF");
    migrate(drizzle(legacy), { migrationsFolder: migrations });

    legacy
      .prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('u','u','u@e.test',0,1,1)",
      )
      .run();
    const insertProject = legacy.prepare(
      "INSERT INTO project(id,name,kind,lead_profile_id,created_by,created_at,updated_at) VALUES (?,?,?,?, 'u', ?, ?)",
    );
    insertProject.run("p1", "Legacy worker", "coding", "w1", 100, 100);
    insertProject.run("p2", "Legacy assistants", "coding", "w1", 100, 100);
    insertProject.run("p3", "Legacy assistant only", "coding", null, 100, 100);
    insertProject.run("p4", "Missing assistant", "work", null, 120, 120);
    insertProject.run("p5", "Missing assistant two", "work", null, 130, 130);

    const insertProfile = legacy.prepare(
      "INSERT INTO agent_profile(id,name,purpose,job_title,persona,harness,created_by,created_at,updated_at) VALUES (?,?,?,?,?, 'pi','u',1,1)",
    );
    insertProfile.run("w1", "w1", "worker", "old lead", "");
    insertProfile.run("w2", "w2", "worker", "worker two", "");
    insertProfile.run("a1", "a1", "assistant", "assistant one", "");
    insertProfile.run("a2", "a2", "assistant", "assistant two", "");
    insertProfile.run("a3", "a3", "assistant", "assistant three", "");
    legacy.exec(
      "UPDATE agent_profile SET chat_side_enabled=1, chat_side_assistant=1 WHERE purpose='assistant'",
    );
    const addMember = legacy.prepare(
      "INSERT INTO project_member(project_id,agent_profile_id,added_by,added_at) VALUES (?,?,'u',?)",
    );
    // p1: 只有旧 worker 成员，没有小助理，旧 lead 指向最早 worker。
    addMember.run("p1", "w2", 30);
    addMember.run("p1", "w1", 20);
    // p2: 多位小助理，a1/a2 同 addedAt 时按 id 稳定选最早；旧 worker 仍在。
    addMember.run("p2", "a2", 20);
    addMember.run("p2", "a1", 20);
    addMember.run("p2", "w1", 10);
    // p3: 已有唯一小助理但旧 Lead 为空。
    addMember.run("p3", "a3", 5);
    // p4/p5: 同 owner 多个缺失小助理的项目，各自创建且名称唯一。
    addMember.run("p4", "w2", 1);
    // 历史消息/聊天也必须在重建 project 表时保留。
    legacy
      .prepare(
        "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,created_at,updated_at) VALUES ('hist-chat','p1','dm','human','u','u',1,1)",
      )
      .run();

    writeFileSync(join(migrations, "meta", "_journal.json"), JSON.stringify(journal));
    legacy.pragma("foreign_keys = OFF");
    migrate(drizzle(legacy), { migrationsFolder: migrations });
    const violations = legacy.pragma("foreign_key_check") as unknown[];
    expect(violations).toEqual([]);
    legacy.pragma("foreign_keys = ON");

    const leadOf = (id: string) =>
      (
        legacy.prepare("SELECT lead_profile_id FROM project WHERE id=?").get(id) as {
          lead_profile_id: string;
        }
      ).lead_profile_id;
    const profileOf = (id: string) =>
      legacy.prepare("SELECT * FROM agent_profile WHERE id=?").get(id) as {
        purpose: string;
        name: string;
        job_title: string | null;
        chat_side_enabled: number;
        chat_side_assistant: number;
      };
    const membersOf = (id: string) =>
      legacy
        .prepare(
          "SELECT agent_profile_id FROM project_member WHERE project_id=? ORDER BY added_at, agent_profile_id",
        )
        .all(id) as { agent_profile_id: string }[];

    // p1: 旧 worker 全部保留，新小助理被创建且成为 Lead，旧创建的 project 时间保留。
    const p1Lead = leadOf("p1");
    expect(profileOf(p1Lead)).toMatchObject({
      purpose: "assistant",
      job_title: null,
      chat_side_enabled: 1,
      chat_side_assistant: 1,
    });
    expect(profileOf(p1Lead).name).toBe("Lulu");
    expect(membersOf("p1").map((row) => row.agent_profile_id)).toEqual(
      expect.arrayContaining([p1Lead, "w1", "w2"]),
    );
    expect(profileOf("w1")).toMatchObject({ purpose: "worker", job_title: "old lead" });
    expect(profileOf("w2")).toMatchObject({ purpose: "worker", job_title: "worker two" });
    expect(
      (
        legacy.prepare("select created_at from project where id='p1'").get() as {
          created_at: number;
        }
      ).created_at,
    ).toBe(100);
    expect(
      (
        legacy
          .prepare("select count(*) n from chat where id='hist-chat' and project_id='p1'")
          .get() as {
          n: number;
        }
      ).n,
    ).toBe(1);

    // p2: 账号唯一助理按 created_at/id 稳定选择 a1；额外旧 assistant 转为普通 worker，资料与历史保留。
    expect(leadOf("p2")).toBe("a1");
    expect(membersOf("p2").map((row) => row.agent_profile_id)).toEqual(
      expect.arrayContaining(["a1", "w1"]),
    );
    expect(membersOf("p2").map((row) => row.agent_profile_id)).not.toContain("a2");
    expect(profileOf("a2")).toMatchObject({ purpose: "worker", job_title: "assistant two" });

    // p3: 同一账号的 Project 统一回填为账号唯一小助理 a1。
    expect(leadOf("p3")).toBe("a1");
    expect(membersOf("p3")).toEqual([{ agent_profile_id: "a1" }]);

    // p4/p5: 同账号缺失小助理的项目共享同一个账号助理，旧 worker 保留。
    const p4Lead = leadOf("p4");
    const p5Lead = leadOf("p5");
    expect(p4Lead).toBe("a1");
    expect(p5Lead).toBe("a1");
    expect(profileOf(p4Lead)).toMatchObject({ purpose: "assistant", name: "Lulu" });
    expect(membersOf("p4").map((row) => row.agent_profile_id)).toEqual(
      expect.arrayContaining([p4Lead, "w2"]),
    );
    expect(membersOf("p5").map((row) => row.agent_profile_id)).toContain("a1");

    // 迁移后的小助理同样受数据库触发器保护。
    expect(() =>
      legacy
        .prepare("DELETE FROM project_member WHERE project_id='p2' AND agent_profile_id='a1'")
        .run(),
    ).toThrow(/project_assistant_cannot_be_removed/);
    expect(() =>
      legacy.prepare("UPDATE project SET lead_profile_id='w1' WHERE id='p2'").run(),
    ).toThrow();
    legacy.close();
    rmSync(migrationDir, { recursive: true, force: true });
  });
  it("旧账号默认 worker Amenda 在没有小助理时转为账号唯一小助理 Lulu，原资料与其他成员保留", () => {
    const migrationDir = mkdtempSync(join(tmpdir(), "project-assistant-amenda-"));
    const migrations = join(migrationDir, "drizzle");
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
        journal.entries.findIndex((entry) => entry.tag === "0087_project_assistant_lead"),
      ),
    };
    writeFileSync(join(migrations, "meta", "_journal.json"), JSON.stringify(before));
    const databaseFile = join(migrationDir, "legacy.sqlite");
    const legacy = new Database(databaseFile);
    legacy.pragma("foreign_keys = OFF");
    migrate(drizzle(legacy), { migrationsFolder: migrations });
    legacy.exec(`INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('old','Old','old@e.test',0,1,1);
      INSERT INTO project(id,name,kind,lead_profile_id,created_by,created_at,updated_at) VALUES ('op','我的项目','coding','amanda','old',10,10);
      INSERT INTO agent_profile(id,name,purpose,job_title,description,persona,harness,model,effort,chat_side_enabled,chat_side_assistant,chat_side_model,chat_side_effort,created_by,created_at,updated_at)
        VALUES ('amanda','Amenda','worker','全能秘书','旧默认助手','旧人设','pi',NULL,NULL,0,0,NULL,NULL,'old',10,10);
      INSERT INTO project_member(project_id,agent_profile_id,added_by,added_at) VALUES ('op','amanda','old',10);
      INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,created_at,updated_at) VALUES ('oc','op','dm','human','old','old',10,10);
      INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES ('oc','human','old'),('oc','agent','amanda');
      INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES ('oi','amanda','oc','op');
      INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES ('om','oc','human','old','hello',11),('oma','oc','agent','amanda','hi',12);
      INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,session_id,started_at,settled_at,stop_reason,config_snapshot,assistant_message_id) VALUES ('orun','oi','oc','op','req_legacy','completed','legacy-session',11,12,'stop','{}','oma');`);
    writeFileSync(join(migrations, "meta", "_journal.json"), JSON.stringify(journal));
    legacy.pragma("foreign_keys = OFF");
    migrate(drizzle(legacy), { migrationsFolder: migrations });
    expect(legacy.pragma("foreign_key_check")).toEqual([]);
    legacy.pragma("foreign_keys = ON");
    const lead = (
      legacy.prepare("SELECT lead_profile_id FROM project WHERE id='op'").get() as {
        lead_profile_id: string;
      }
    ).lead_profile_id;
    expect(lead).toBe("amanda");
    const profile = legacy.prepare("SELECT * FROM agent_profile WHERE id='amanda'").get() as {
      name: string;
      purpose: string;
      job_title: string | null;
      description: string | null;
      persona: string;
      created_by: string;
      chat_side_enabled: number;
      chat_side_assistant: number;
      chat_side_model: string | null;
      chat_side_effort: string | null;
    };
    expect(profile).toMatchObject({
      name: "Lulu",
      purpose: "assistant",
      job_title: null,
      description: null,
      created_by: "old",
      chat_side_enabled: 1,
      chat_side_assistant: 1,
      chat_side_model: null,
      chat_side_effort: null,
    });
    expect(profile.persona).toContain("随和明快");
    expect(
      (
        legacy
          .prepare(
            "SELECT count(*) n FROM project_member WHERE project_id='op' AND agent_profile_id='amanda'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(1);
    expect(
      (legacy.prepare("SELECT count(*) n FROM message WHERE id='om'").get() as { n: number }).n,
    ).toBe(1);
    expect(
      (
        legacy.prepare("SELECT session_id FROM agent_run WHERE id='orun'").get() as {
          session_id: string;
        }
      ).session_id,
    ).toBe("legacy-session");
    expect(
      (
        legacy
          .prepare(
            "SELECT count(*) n FROM agent_profile WHERE created_by='old' AND purpose='assistant'",
          )
          .get() as { n: number }
      ).n,
    ).toBe(1);
    legacy.close();
    rmSync(migrationDir, { recursive: true, force: true });
  });
});
