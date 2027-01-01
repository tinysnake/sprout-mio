import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";

process.env.DATABASE_URL = join(mkdtempSync(join(tmpdir(), "multi-crew-")), "multi.sqlite");
const { migrateDatabase } = await import("../src/db/migrate");
const { db, sqlite } = await import("../src/db");
const {
  agentInstance,
  agentRun,
  agentRunInput,
  chat,
  delegation,
  delegationDelivery,
  delegationEvent,
} = await import("../src/db/schema");
const { createMachine, saveProjectMachineBinding } = await import("../src/domain/machine");
const { remoteEnvironmentId } = await import("../src/contracts/environment");
const { newId, ID_PREFIXES } = await import("../src/contracts/ids");
const { requestCrewResource, approveCrewResource, releaseCrewResource } =
  await import("../src/domain/crew-resource");
const {
  completeDelegation,
  deliverPendingDelegations,
  dispatchDelegation,
  enqueueDelegationDelivery,
} = await import("../src/domain/delegation");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const { createCrewChat } = await import("./fixtures/crew-chat");
const {
  CrewArchiveBlockedError,
  archiveCrew,
  createCrew,
  ensureInstance,
  getChat,
  listChatMembers,
  listChats,
  readCrewLeadId,
  sendMessage,
  setCrewLead,
} = await import("../src/domain/chat");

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
const crewsAfterProjectCreate = db
  .select()
  .from(chat)
  .where(and(eq(chat.projectId, project.id), eq(chat.kind, "crew")))
  .all().length;
const leadA = createAgentProfile({ name: "Lead A", persona: "", harness: "pi" }, ctx);
const leadB = createAgentProfile({ name: "Lead B", persona: "", harness: "pi" }, ctx);
const leadC1 = createAgentProfile({ name: "Lead C1", persona: "", harness: "pi" }, ctx);
const leadC2 = createAgentProfile({ name: "Lead C2", persona: "", harness: "pi" }, ctx);
const outsider = createAgentProfile({ name: "Outsider", persona: "", harness: "pi" }, ctx);
for (const agent of [leadA, leadB, leadC1, leadC2, outsider])
  addProjectMember(project.id, agent.id, ctx);
function newAgent(name: string) {
  const profile = createAgentProfile({ name, persona: "", harness: "pi" }, ctx);
  addProjectMember(project.id, profile.id, ctx);
  return profile;
}
const leadH1 = newAgent("Lead H1");
const leadH2 = newAgent("Lead H2");
const leadI1 = newAgent("Lead I1");
const leadI2 = newAgent("Lead I2");
const leadJ1 = newAgent("Lead J1");
const leadJ2 = newAgent("Lead J2");
const leadK1 = newAgent("Lead K1");
const leadK2 = newAgent("Lead K2");
const workerK = newAgent("Worker K");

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
const leadlessCrew = createCrewChat(
  project.id,
  { projectId: project.id, title: "Leadless Crew", members: [{ kind: "human", id: uid }] },
  actor,
);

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

// Crew 资源流程需要 Machine 绑定、活连接与可访问的目录 observation（与 crew-resource 用例同构）。
const bootId = newId(ID_PREFIXES.boot);
sqlite
  .prepare(
    "INSERT INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES (?,1,'ready',1,'test')",
  )
  .run(bootId);
const machineCtx = { userId: uid, bootId, now: new Date(), requestId: "req_multi_crew_machine" };
const machineId = createMachine({ name: "Multi crew machine" }, machineCtx).detail.machine.id;
saveProjectMachineBinding(
  { projectId: project.id, machineId, description: "", expectedRevision: null },
  machineCtx,
);
sqlite
  .prepare(
    "INSERT OR IGNORE INTO project_machine_membership(project_id,machine_id,epoch,state,joined_at) VALUES (?,?,1,'active',1)",
  )
  .run(project.id, machineId);
sqlite
  .prepare(
    "INSERT INTO machine_connection(machine_id,generation,attempt_id,boot_id,status,opened_at,last_seen_at) VALUES (?,1,?,?,'open',1,1)",
  )
  .run(machineId, newId(ID_PREFIXES.request), bootId);
sqlite
  .prepare(
    "INSERT INTO directory_observation(machine_id,generation,project_id,revision,seq,checked_at,kind,real_path) VALUES (?,1,?,1,1,1,'accessible','/workspace')",
  )
  .run(machineId, project.id);
const machineEnvironmentId = remoteEnvironmentId(project.id, machineId);

function runningLeadRun(chatId: string, agent: { id: string }, runId: string) {
  const instance = ensureInstance(chatId, agent.id, ctx);
  db.insert(agentRun)
    .values({
      id: runId,
      projectId: project.id,
      chatId,
      instanceId: instance.id,
      requestId: `req_${runId}`,
      sessionId: `sess_${runId}`,
      status: "running",
      startedAt: new Date(),
    })
    .run();
  return { instance, runId };
}

function leadResourceInput(
  chatId: string,
  crewEpoch: number,
  runId: string,
  clientRequestId: string,
) {
  return {
    crewChatId: chatId,
    crewEpoch,
    subjectKind: "lead_run" as const,
    runId,
    environmentId: machineEnvironmentId,
    operations: ["file_read" as const],
    clientRequestId,
  };
}

describe("同一 Project 的多条 Crew", () => {
  it("a) 建第二条 Crew 成功，lead 各自独立且 Project 创建不再自动建 Crew", () => {
    expect(crewA.id).not.toBe(crewB.id);
    expect(crewsAfterProjectCreate).toBe(0);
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
    expect(readCrewLeadId(leadlessCrew.id)).toBeUndefined();
    expect(() =>
      sendMessage(leadlessCrew.id, { senderKind: "human", senderId: uid, body: "谁来接" }, ctx),
    ).toThrowError(/Crew 还没有 lead/);
    expect(runsIn(leadlessCrew.id)).toEqual([]);
  });

  it("d) setCrewLead 真实改任并推进 epoch；活动 run 不阻断改任", () => {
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
    // 活动 run 不再阻塞改任（策略见第 2 条与 h）：旧 run 继续跑，但不再是 lead。
    const backToLeadC1 = setCrewLead(crewC.id, leadC1.id, notMember.governanceRevision, actor);
    expect(backToLeadC1.leadProfileId).toBe(leadC1.id);
    expect(backToLeadC1.crewEpoch).toBe(notMember.crewEpoch + 1);
    expect(backToLeadC1.governanceRevision).toBe(notMember.governanceRevision + 1);
  });

  it("e) 创建者建 Crew 成功，lead/epoch/revision 与成员正确", () => {
    const created = createCrew(
      { projectId: project.id, title: "  Squad E  ", leadProfileId: leadA.id },
      ctx,
    );
    expect(created.kind).toBe("crew");
    expect(created.title).toBe("Squad E");
    expect(created.owner).toEqual({ kind: "human", id: uid });
    expect(created.leadProfileId).toBe(leadA.id);
    expect(created.crewEpoch).toBe(1);
    expect(created.governanceRevision).toBe(1);
    expect(created.control).toBe("active");
    expect(
      listChatMembers(created.id, ctx)
        .map(
          (member: { memberKind: string; memberId: string }) =>
            `${member.memberKind}:${member.memberId}`,
        )
        .sort(),
    ).toEqual([`agent:${leadA.id}`, `human:${uid}`].sort());
  });

  it("f) 非创建者建 Crew 被拒（forbidden），不落任何行", () => {
    const outsiderCtx = {
      userId: "usr_multi_crew_not_creator",
      requestId: "req_multi_crew_denied",
    };
    expect(() =>
      createCrew({ projectId: project.id, title: "Nope", leadProfileId: leadB.id }, outsiderCtx),
    ).toThrowError(expect.objectContaining({ code: "forbidden" }));
    expect(
      db
        .select()
        .from(chat)
        .where(and(eq(chat.projectId, project.id), eq(chat.title, "Nope")))
        .all(),
    ).toEqual([]);
  });

  it("g) 有活动 run 时归档返回结构化 blocker；结束后归档成功且不再可启动", () => {
    const target = createCrew(
      { projectId: project.id, title: "Crew G", leadProfileId: leadB.id },
      ctx,
    );
    const instance = ensureInstance(target.id, leadB.id, ctx);
    db.insert(agentRun)
      .values({
        id: "run_0123456789ac",
        projectId: project.id,
        chatId: target.id,
        instanceId: instance.id,
        requestId: "req_archive_blocked",
        sessionId: "sess_archive_blocked",
        status: "running",
        startedAt: new Date(),
      })
      .run();
    let blocked: unknown;
    try {
      archiveCrew(target.id, ctx);
    } catch (error) {
      blocked = error;
    }
    expect(blocked).toBeInstanceOf(CrewArchiveBlockedError);
    expect((blocked as { blockers: { activeRunIds: string[] } }).blockers.activeRunIds).toEqual([
      "run_0123456789ac",
    ]);
    expect(getChat(target.id, ctx).archivedAt).toBeUndefined();

    db.update(agentRun)
      .set({ status: "aborted", settledAt: new Date() })
      .where(eq(agentRun.id, "run_0123456789ac"))
      .run();
    const archived = archiveCrew(target.id, ctx);
    expect(archived.archivedAt).toBeTruthy();
    expect(listChats(project.id, ctx).some((row: { id: string }) => row.id === target.id)).toBe(
      false,
    );
    expect(() =>
      sendMessage(target.id, { senderKind: "human", senderId: uid, body: "还能启动吗" }, ctx),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
  });

  it("h) 旧 lead 有活动 run 时改任成功，epoch/revision 递增，旧 run 不再拥有 lead 能力", () => {
    const target = crew("Crew H", [leadH1, leadH2]);
    const { instance, runId } = runningLeadRun(target.id, leadH1, "run_0a0a0a0a");
    const leadActor = { projectId: project.id, instanceId: instance.id, runId };
    const resource = requestCrewResource(
      leadResourceInput(target.id, target.crewEpoch, runId, "h-lead-run"),
      leadActor,
    );
    releaseCrewResource(resource.id, leadActor);

    const before = getChat(target.id, ctx);
    const changed = setCrewLead(target.id, leadH2.id, before.governanceRevision, actor);
    expect(changed.leadProfileId).toBe(leadH2.id);
    expect(changed.crewEpoch).toBe(before.crewEpoch + 1);
    expect(changed.governanceRevision).toBe(before.governanceRevision + 1);
    expect(readCrewLeadId(target.id)).toBe(leadH2.id);
    expect(runsIn(target.id).some((run: { id: string }) => run.id === runId)).toBe(true);

    // 旧 lead 的 run 还在跑，但它不再是 lead：lead 专属能力按 epoch/lead 复核被拒。
    expect(() =>
      approveCrewResource(
        {
          resourceRequestId: resource.id,
          crewEpoch: changed.crewEpoch,
          expectedRevision: resource.revision,
        },
        leadActor,
      ),
    ).toThrowError(/需要当前 epoch 的 lead run/);
  });

  it("i) 非 Project 负责人的 lead 能正常走 Crew 资源流程", () => {
    const target = crew("Crew I", [leadI1, leadI2]);
    const { instance, runId } = runningLeadRun(target.id, leadI1, "run_0b0b0b0b");
    const leadActor = { projectId: project.id, instanceId: instance.id, runId };
    // 回归前提：Crew lead 不是 Project 负责人（Project 负责人是建 Project 时的小助理）。
    expect(project.leadProfileId).not.toBe(leadI1.id);
    expect(getChat(target.id, ctx).leadProfileId).toBe(leadI1.id);

    const resource = requestCrewResource(
      leadResourceInput(target.id, target.crewEpoch, runId, "i-lead-run"),
      leadActor,
    );
    const approved = approveCrewResource(
      {
        resourceRequestId: resource.id,
        crewEpoch: target.crewEpoch,
        expectedRevision: resource.revision,
      },
      leadActor,
    );
    expect(approved.approval).toBe("approved");
    expect(approved.approvedByProfileId).toBe(leadI1.id);
  });

  it("j) 资源责任未结时改任仍被阻塞", () => {
    const target = crew("Crew J", [leadJ1, leadJ2]);
    const { instance, runId } = runningLeadRun(target.id, leadJ1, "run_0c0c0c0c");
    requestCrewResource(leadResourceInput(target.id, target.crewEpoch, runId, "j-lead-run"), {
      projectId: project.id,
      instanceId: instance.id,
      runId,
    });

    const before = getChat(target.id, ctx);
    expect(() => setCrewLead(target.id, leadJ2.id, before.governanceRevision, actor)).toThrowError(
      expect.objectContaining({ code: "conflict" }),
    );
    expect(getChat(target.id, ctx)).toEqual(before);
    expect(readCrewLeadId(target.id)).toBe(leadJ1.id);
  });

  it("k) 改任前产出的委派完成结果改投新 lead，旧 lead 不再收到", () => {
    const target = crew("Crew K", [leadK1, leadK2, workerK]);
    const { instance: oldInstance, runId: oldRunId } = runningLeadRun(
      target.id,
      leadK1,
      "run_0d0d0d0d",
    );

    // 改任前已经产出的委派结果：子对话 + 终态委派 + completed 事件 + pending 投递。
    const childChatId = newId(ID_PREFIXES.chat);
    db.insert(chat)
      .values({
        id: childChatId,
        projectId: project.id,
        kind: "delegation",
        title: "K 的子对话",
        ownerKind: "human",
        ownerId: uid,
        createdBy: uid,
        parentCrewChatId: target.id,
      })
      .run();
    const delegationId = newId(ID_PREFIXES.delegation);
    db.insert(delegation)
      .values({
        id: delegationId,
        projectId: project.id,
        parentCrewChatId: target.id,
        childChatId,
        dispatchLeadProfileId: leadK1.id,
        crewEpoch: target.crewEpoch,
        workerProfileId: workerK.id,
        requestSummary: "K 的委派",
        status: "completed",
        clientRequestId: "k-delegation",
        terminalSummary: "改任前就做完了",
        terminalReason: "completed",
        settledAt: new Date(),
      })
      .run();
    const eventId = newId(ID_PREFIXES.delegationEvent);
    db.insert(delegationEvent)
      .values({
        id: eventId,
        delegationId,
        kind: "completed",
        revision: 1,
        summary: "改任前就做完了",
      })
      .run();
    const deliveryId = enqueueDelegationDelivery(delegationId, eventId);
    const current = () =>
      db.select().from(delegationDelivery).where(eq(delegationDelivery.id, deliveryId)).get()!;
    expect(current().state).toBe("pending");
    expect(current().leadProfileId).toBe(leadK1.id);

    const before = getChat(target.id, ctx);
    const changed = setCrewLead(target.id, leadK2.id, before.governanceRevision, actor);
    expect(current().state).toBe("pending");
    expect(current().leadProfileId).toBe(leadK2.id);
    expect(current().crewEpoch).toBe(changed.crewEpoch);

    deliverPendingDelegations();
    const delivered = current();
    expect(delivered.state).toBe("bound");
    expect(delivered.attentionReason).toBeNull();

    const newLeadInstance = instanceOf(target.id, leadK2.id)!;
    const newLeadRunIds = runsIn(target.id)
      .filter((run: { instanceId: string }) => run.instanceId === newLeadInstance.id)
      .map((run: { id: string }) => run.id);
    expect(newLeadRunIds).toContain(delivered.runId);
    expect(
      db
        .select()
        .from(agentRunInput)
        .where(inArray(agentRunInput.runId, newLeadRunIds))
        .all()
        .map((row: { messageId: string }) => row.messageId),
    ).toEqual([delivered.messageId]);

    const oldRunIds = runsIn(target.id)
      .filter((run: { instanceId: string }) => run.instanceId === oldInstance.id)
      .map((run: { id: string }) => run.id);
    expect(oldRunIds).toContain(oldRunId);
    expect(
      db.select().from(agentRunInput).where(inArray(agentRunInput.runId, oldRunIds)).all(),
    ).toEqual([]);
  });

  it("l) 改任前派出、改任后结算的委派改投新 lead，旧 lead 不再收到", () => {
    const leadL1 = newAgent("Lead L1");
    const leadL2 = newAgent("Lead L2");
    const workerL = newAgent("Worker L");
    const target = crew("Crew L", [leadL1, leadL2, workerL]);
    const { instance: oldInstance, runId: oldRunId } = runningLeadRun(
      target.id,
      leadL1,
      "run_0e0e0e0e",
    );

    // 改任前用旧 lead 派出，委派停在 running：此刻还没有任何待投递行。
    const dispatched = dispatchDelegation(
      {
        chatId: target.id,
        workerProfileId: workerL.id,
        request: "L 的委派",
        clientRequestId: "l-delegation",
      },
      {
        userId: uid,
        requestId: "req_l_dispatch",
        agent: { agentProfileId: leadL1.id, instanceId: oldInstance.id, runId: oldRunId },
      },
    );
    expect(dispatched.status).toBe("running");
    expect(
      db
        .select()
        .from(delegationDelivery)
        .where(eq(delegationDelivery.delegationId, dispatched.delegationId))
        .all(),
    ).toEqual([]);

    const before = getChat(target.id, ctx);
    const changed = setCrewLead(target.id, leadL2.id, before.governanceRevision, actor);
    expect(changed.crewEpoch).toBe(before.crewEpoch + 1);

    // 改任之后 worker 才结算：入队快照必须是新 lead + 新 epoch，否则会被判 lead_changed。
    const workerInstance = instanceOf(dispatched.childChatId, workerL.id)!;
    completeDelegation(
      dispatched.delegationId,
      { summary: "改任后才做完" },
      {
        userId: uid,
        requestId: "req_l_complete",
        agent: {
          agentProfileId: workerL.id,
          instanceId: workerInstance.id,
          runId: "run_0f0f0f0f",
        },
      },
    );

    const delivered = db
      .select()
      .from(delegationDelivery)
      .where(eq(delegationDelivery.delegationId, dispatched.delegationId))
      .get()!;
    expect(delivered.leadProfileId).toBe(leadL2.id);
    expect(delivered.crewEpoch).toBe(changed.crewEpoch);
    expect(delivered.state).toBe("bound");
    expect(delivered.attentionReason).toBeNull();

    const newLeadInstance = instanceOf(target.id, leadL2.id)!;
    const newLeadRunIds = runsIn(target.id)
      .filter((run: { instanceId: string }) => run.instanceId === newLeadInstance.id)
      .map((run: { id: string }) => run.id);
    expect(newLeadRunIds).toContain(delivered.runId);
    expect(
      db
        .select()
        .from(agentRunInput)
        .where(inArray(agentRunInput.runId, newLeadRunIds))
        .all()
        .map((row: { messageId: string }) => row.messageId),
    ).toEqual([delivered.messageId]);

    const oldRunIds = runsIn(target.id)
      .filter((run: { instanceId: string }) => run.instanceId === oldInstance.id)
      .map((run: { id: string }) => run.id);
    expect(oldRunIds).toEqual([oldRunId]);
    expect(
      db.select().from(agentRunInput).where(inArray(agentRunInput.runId, oldRunIds)).all(),
    ).toEqual([]);
  });
});
