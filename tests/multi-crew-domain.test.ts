import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";

process.env.DATABASE_URL = join(mkdtempSync(join(tmpdir(), "multi-crew-")), "multi.sqlite");
const { migrateDatabase } = await import("../src/db/migrate");
const { db, sqlite } = await import("../src/db");
const { agentInstance, agentRun, chat } = await import("../src/db/schema");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const { createCrewChat } = await import("./fixtures/crew-chat");
const { ensureInstance, getChat, readCrewLeadId, sendMessage, setCrewLead } =
  await import("../src/domain/chat");

migrateDatabase();
const uid = "usr_multi_crew_owner";
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(uid, "Owner", "multi-crew@example.test");
const ctx = { userId: uid, requestId: "req_multi_crew" };
const actor = { kind: "human" as const, userId: uid, ctx };
const project = createProject({ name: "Multi Crew" }, ctx);
const leadA = createAgentProfile({ name: "Lead A", persona: "", harness: "pi" }, ctx);
const leadB = createAgentProfile({ name: "Lead B", persona: "", harness: "pi" }, ctx);
const leadC1 = createAgentProfile({ name: "Lead C1", persona: "", harness: "pi" }, ctx);
const leadC2 = createAgentProfile({ name: "Lead C2", persona: "", harness: "pi" }, ctx);
const outsider = createAgentProfile({ name: "Outsider", persona: "", harness: "pi" }, ctx);
for (const agent of [leadA, leadB, leadC1, leadC2, outsider])
  addProjectMember(project.id, agent.id, ctx);

function crew(title: string, agents: readonly { id: string }[]) {
  return createCrewChat(
    project.id,
    {
      projectId: project.id,
      title,
      members: [
        { kind: "human", id: uid },
        ...agents.map((agent) => ({ kind: "agent" as const, id: agent.id })),
      ],
      initialOwner: { kind: "agent", id: agents[0]!.id },
    },
    actor,
  );
}

const crewA = crew("Crew A", [leadA]);
const crewB = crew("Crew B", [leadB]);
const crewC = crew("Crew C", [leadC1, leadC2]);
const projectCrew = db
  .select()
  .from(chat)
  .where(and(eq(chat.projectId, project.id), eq(chat.kind, "crew")))
  .all()
  .find((row: { id: string }) => ![crewA.id, crewB.id, crewC.id].includes(row.id))!;

function runsIn(chatId: string) {
  return db.select().from(agentRun).where(eq(agentRun.chatId, chatId)).all();
}

function instanceOf(chatId: string, agentProfileId: string) {
  return db
    .select()
    .from(agentInstance)
    .where(and(eq(agentInstance.chatId, chatId), eq(agentInstance.agentProfileId, agentProfileId)))
    .get();
}

describe("同一 Project 的多条 Crew", () => {
  it("a) 建第二条 Crew 成功，lead 各自独立且不回落成项目小助理", () => {
    expect(crewA.id).not.toBe(crewB.id);
    expect(projectCrew.leadProfileId).toBeNull();
    expect(projectCrew.crewEpoch).toBe(0);
    expect(readCrewLeadId(crewA.id)).toBe(leadA.id);
    expect(readCrewLeadId(crewB.id)).toBe(leadB.id);
    expect(getChat(crewA.id, ctx).leadProfileId).toBe(leadA.id);
    expect(getChat(crewB.id, ctx).leadProfileId).toBe(leadB.id);
    expect(getChat(crewA.id, ctx).crewEpoch).toBe(1);
  });

  it("b) Human 消息只启动本 Crew 的 lead run", () => {
    sendMessage(crewA.id, { senderKind: "human", senderId: uid, body: "只喊 A 的 lead" }, ctx);
    const leadAInstance = instanceOf(crewA.id, leadA.id)!;
    expect(runsIn(crewA.id).map((run: { instanceId: string }) => run.instanceId)).toEqual([
      leadAInstance.id,
    ]);
    expect(runsIn(crewB.id)).toEqual([]);
    expect(instanceOf(crewB.id, leadB.id)).toBeUndefined();
  });

  it("c) 无 lead 的 Crew 拒绝启动且给出明确原因", () => {
    expect(readCrewLeadId(projectCrew.id)).toBeUndefined();
    expect(() =>
      sendMessage(projectCrew.id, { senderKind: "human", senderId: uid, body: "谁来接" }, ctx),
    ).toThrowError(/Crew 还没有 lead/);
    expect(runsIn(projectCrew.id)).toEqual([]);
  });

  it("d) setCrewLead 真实改任并推进 epoch；有活动 run 时返回结构化 blocker", () => {
    const before = getChat(crewC.id, ctx);
    expect(before.leadProfileId).toBe(leadC1.id);
    const reassigned = setCrewLead(crewC.id, leadC2.id, before.governanceRevision, actor);
    expect(reassigned.leadProfileId).toBe(leadC2.id);
    expect(reassigned.crewEpoch).toBe(before.crewEpoch + 1);
    expect(reassigned.governanceRevision).toBe(before.governanceRevision + 1);
    expect(readCrewLeadId(crewC.id)).toBe(leadC2.id);

    const notMember = getChat(crewC.id, ctx);
    expect(() =>
      setCrewLead(crewC.id, outsider.id, notMember.governanceRevision, actor),
    ).toThrowError(expect.objectContaining({ code: "not_found" }));
    expect(getChat(crewC.id, ctx)).toEqual(notMember);

    const leadC2Instance = ensureInstance(crewC.id, leadC2.id, ctx);
    db.insert(agentRun)
      .values({
        id: "run_0123456789ab",
        projectId: project.id,
        chatId: crewC.id,
        instanceId: leadC2Instance.id,
        requestId: "req_blocked_reassign",
        sessionId: "sess_blocked_reassign",
        status: "running",
        startedAt: new Date(),
      })
      .run();
    expect(() =>
      setCrewLead(crewC.id, leadC1.id, notMember.governanceRevision, actor),
    ).toThrowError(expect.objectContaining({ code: "project_member_removal_blocked" }));
    expect(getChat(crewC.id, ctx)).toEqual(notMember);
  });
});
