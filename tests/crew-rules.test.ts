import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATABASE_URL = join(mkdtempSync(join(tmpdir(), "crew-rules-")), "rules.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomUUID();

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const chats = await import("../src/domain/chat");
const { createProject } = await import("../src/domain/project");
const { addProjectMember, createAgentProfile } = await import("../src/domain/agent");
const { createTestAccount } = await import("./fixtures/accounts");
type ChatActor = import("../src/domain/chat-actor").ChatActor;

const owner = await createTestAccount("crew-rules-owner", { bootstrapDefaultProject: false });
const ctx = { userId: owner.userId, requestId: randomUUID() };
const actor: ChatActor = { kind: "human", userId: owner.userId, ctx };
const project = createProject({ name: "Crew Rules" }, ctx);
const lead = createAgentProfile({ name: "Lead", persona: "", harness: "pi" }, ctx);
const worker = createAgentProfile({ name: "Worker", persona: "", harness: "pi" }, ctx);
for (const agent of [lead, worker]) addProjectMember(project.id, agent.id, ctx);
const crew = chats.createCrew(
  { projectId: project.id, title: "规则小队", leadProfileId: lead.id },
  ctx,
);
const added = chats.addCrewMember(
  crew.id,
  { kind: "agent", id: worker.id },
  crew.governanceRevision,
  actor,
);
const dm = chats.createDirectChat(project.id, lead.id, ctx).chat;

describe("Crew 规则", () => {
  it("Human owner 写入、无变化不升版、清除与换 lead 保留规则", () => {
    const before = chats.getChat(crew.id, actor.ctx)!;
    const updated = chats.setCrewRules(
      crew.id,
      "  先读 AGENTS.md。\n确认后再改。  ",
      before.governanceRevision,
      actor,
    );
    expect(updated.crewRules).toBe("先读 AGENTS.md。\n确认后再改。");
    expect(updated.governanceRevision).toBe(before.governanceRevision + 1);
    expect(updated.crewEpoch).toBe(before.crewEpoch);
    expect(chats.getChat(crew.id, ctx)?.crewRules).toBe("先读 AGENTS.md。\n确认后再改。");
    expect(
      sqlite
        .prepare(
          "SELECT count(*) AS n FROM diagnostic_event WHERE event = 'chat.crew_rules_changed' AND chat_id = ?",
        )
        .get(crew.id),
    ).toMatchObject({ n: 1 });

    const same = chats.setCrewRules(
      crew.id,
      "  先读 AGENTS.md。\n确认后再改。  ",
      updated.governanceRevision,
      actor,
    );
    expect(same.governanceRevision).toBe(updated.governanceRevision);

    const handedOver = chats.setCrewLead(crew.id, worker.id, same.governanceRevision, actor);
    expect(handedOver.leadProfileId).toBe(worker.id);
    expect(handedOver.crewRules).toBe("先读 AGENTS.md。\n确认后再改。");
    expect(handedOver.crewEpoch).toBe(before.crewEpoch + 1);

    const cleared = chats.setCrewRules(crew.id, "   \n ", handedOver.governanceRevision, actor);
    expect(cleared.crewRules).toBeUndefined();
    expect(cleared.governanceRevision).toBe(handedOver.governanceRevision + 1);
    expect(sqlite.prepare("SELECT crew_rules FROM chat WHERE id = ?").get(crew.id)).toEqual({
      crew_rules: null,
    });
    expect(added.governanceRevision).toBe(crew.governanceRevision + 1);
  });

  it("拒绝非 owner、Agent、DM 与过期版本，且不写入", () => {
    const before = chats.getChat(crew.id, ctx)!;
    expect(() =>
      chats.setCrewRules(crew.id, "越权", before.governanceRevision, {
        kind: "human",
        userId: "usr_other",
        ctx,
      }),
    ).toThrow(/Human 所有者/);
    expect(() =>
      chats.setCrewRules(crew.id, "越权", before.governanceRevision, {
        kind: "agent",
        agentProfileId: lead.id,
        instanceId: "ins_1",
        runId: "run_1",
        ctx,
      }),
    ).toThrow(/当前身份/);
    expect(() => chats.setCrewRules(crew.id, "越权", before.governanceRevision - 1, actor)).toThrow(
      /并发修改/,
    );
    expect(() => chats.setCrewRules(dm.id, "越权", dm.governanceRevision, actor)).toThrow(
      /只有 Crew/,
    );
    expect(chats.getChat(crew.id, ctx)).toEqual(before);
  });

  it("数据库约束拒绝超长、空白与非 Crew 规则", () => {
    expect(() =>
      sqlite.prepare("UPDATE chat SET crew_rules = ? WHERE id = ?").run("规".repeat(8001), crew.id),
    ).toThrow();
    expect(() =>
      sqlite.prepare("UPDATE chat SET crew_rules = ? WHERE id = ?").run("   ", crew.id),
    ).toThrow();
    expect(() =>
      sqlite.prepare("UPDATE chat SET crew_rules = ? WHERE id = ?").run("跨类型", dm.id),
    ).toThrow();
  });

  it("经过鉴权服务器边界校验 8000 字上限、CAS 与清除", async () => {
    const { setCrewRulesBoundary } = await import("../src/server/functions/chat");
    const boundaryCrew = chats.createCrew(
      { projectId: project.id, title: "边界小队", leadProfileId: lead.id },
      ctx,
    );
    const base = {
      chatId: boundaryCrew.id,
      rules: "规".repeat(8000),
      expectedRevision: boundaryCrew.governanceRevision,
    };
    expect(await setCrewRulesBoundary(base, new Headers(), randomUUID())).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
    const tooLong = await setCrewRulesBoundary(
      { ...base, rules: "规".repeat(8001) },
      owner.headers,
      randomUUID(),
    );
    expect(tooLong).toMatchObject({ ok: false, error: { code: "validation_failed" } });
    if (!tooLong.ok) expect(tooLong.fieldErrors?.rules).toBeTruthy();
    expect(chats.getChat(boundaryCrew.id, ctx)?.governanceRevision).toBe(
      boundaryCrew.governanceRevision,
    );
    const saved = await setCrewRulesBoundary(base, owner.headers, randomUUID());
    expect(saved).toMatchObject({
      ok: true,
      data: { crewRules: base.rules, governanceRevision: boundaryCrew.governanceRevision + 1 },
    });
    const stale = await setCrewRulesBoundary(
      { ...base, rules: "新规则" },
      owner.headers,
      randomUUID(),
    );
    expect(stale).toMatchObject({ ok: false, error: { code: "conflict" } });
    const currentRevision = saved.ok
      ? saved.data.governanceRevision
      : boundaryCrew.governanceRevision + 1;
    const cleared = await setCrewRulesBoundary(
      { chatId: boundaryCrew.id, rules: "   ", expectedRevision: currentRevision },
      owner.headers,
      randomUUID(),
    );
    expect(cleared).toMatchObject({
      ok: true,
      data: { governanceRevision: currentRevision + 1 },
    });
    if (cleared.ok) expect(cleared.data.crewRules).toBeUndefined();
    const row = sqlite
      .prepare("SELECT crew_rules, governance_revision FROM chat WHERE id = ?")
      .get(boundaryCrew.id);
    expect(row).toEqual({ crew_rules: null, governance_revision: currentRevision + 1 });
  });
});
