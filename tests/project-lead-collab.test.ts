import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "project-lead-collab-"));
process.env.DATABASE_URL = join(directory, "collab.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember, getAgentProfile } =
  await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const collab = await import("../src/domain/collab");
const delegation = await import("../src/domain/delegation");
const fault = await import("../src/domain/fault-store");
const assistant = await import("../src/domain/assistant");
const approvals = await import("../src/domain/approval-card");
const { createCrewChat } = await import("./fixtures/crew-chat");

const ctx = { userId: "pl-owner", requestId: "req_pl_test" };
const otherCtx = { userId: "pl-other", requestId: "req_pl_other" };
for (const user of [ctx.userId, otherCtx.userId])
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(user, user, `${user}@example.test`);

function ensureAssistantLead(
  projectId: string,
  base: { userId: string; requestId: string } = ctx,
): string {
  const before = sqlite
    .prepare("select lead_profile_id from project where id=?")
    .get(projectId) as { lead_profile_id: string | null };
  if (!before.lead_profile_id) {
    const created = createAgentProfile({ name: `助理-${projectId}`, purpose: "assistant" }, base);
    addProjectMember(projectId, created.id, base);
  }
  const row = sqlite.prepare("select lead_profile_id from project where id=?").get(projectId) as {
    lead_profile_id: string | null;
  };
  if (!row.lead_profile_id) throw new Error("project assistant missing");
  // Crew 不再自动绑定 lead：显式把小助理写成成员并初始化为 lead。
  const crewId = chats.ensureProjectCrew(projectId);
  sqlite
    .prepare("insert or ignore into chat_member(chat_id,member_kind,member_id) values(?,?,?)")
    .run(crewId, "agent", row.lead_profile_id);
  chats.initializeCrewLead(crewId, row.lead_profile_id);
  return row.lead_profile_id;
}

const project = createProject({ name: "Lead project" }, ctx);
const lead = ensureAssistantLead(project.id);
const otherProject = createProject({ name: "Other project" }, otherCtx);
const workerA = createAgentProfile({ name: "Worker A" }, ctx);
const workerB = createAgentProfile({ name: "Worker B" }, ctx);
const helper = getAgentProfile(lead, ctx);
const outsider = createAgentProfile({ name: "Outsider" }, otherCtx);
const tempProfile = createAgentProfile({ name: "Not member" }, ctx);
for (const profile of [workerA, workerB]) addProjectMember(project.id, profile.id, ctx);
addProjectMember(otherProject.id, outsider.id, otherCtx);

const dmLead = chats.createDirectChat(project.id, lead, ctx).chat;
const dmA = chats.createDirectChat(project.id, workerA.id, ctx).chat;
const dmB = chats.createDirectChat(project.id, workerB.id, ctx).chat;
const dmHelper = dmLead;
const dmOut = chats.createDirectChat(otherProject.id, outsider.id, otherCtx).chat;

function startRun(chatId: string, body = "start", base = ctx) {
  chats.sendMessage(chatId, { senderKind: "human", senderId: base.userId, body }, base);
  const all = runs.listAgentRuns(chatId, base);
  const run = all.find((row) => row.status === "queued" || row.status === "running") ?? all[0]!;
  return run;
}
const runLead = startRun(dmLead.id);
const runA = startRun(dmA.id);
const runOut = startRun(dmOut.id, "start", otherCtx);
const agentCtx = (
  profileId: string,
  run: { id: string; instanceId: string },
  base: { userId: string; requestId: string } = ctx,
) => ({
  ...base,
  agent: { agentProfileId: profileId, instanceId: run.instanceId, runId: run.id },
});
const ctxLead = agentCtx(lead, runLead);
const ctxA = agentCtx(workerA.id, runA);
const ctxOut = agentCtx(outsider.id, runOut, otherCtx);
const humanActor = { kind: "human" as const, userId: ctx.userId, ctx };
const now = new Date();
const later = (ms: number) => new Date(Date.now() + ms);
const count = (sql: string, ...params: unknown[]) =>
  (sqlite.prepare(sql).get(...params) as { n: number }).n;
const collabRuns = (chatId: string, profileId?: string) =>
  sqlite
    .prepare(
      `select r.id as id, r.instance_id as instanceId, r.session_id as sessionId, r.side as side, i.agent_profile_id as profileId
       from agent_run r join agent_instance i on i.id=r.instance_id
       where r.chat_id=? ${profileId ? "and i.agent_profile_id=?" : ""} order by r.queued_at, r.id`,
    )
    .all(chatId, ...(profileId ? [profileId] : [])) as {
    id: string;
    instanceId: string;
    sessionId: string;
    side: string;
    profileId: string;
  }[];

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

// Simulate a damaged pre-migration database for delivery recovery tests.
function simulateLegacyLead(projectId: string, profileId: string) {
  const trigger = sqlite
    .prepare("select sql from sqlite_master where name='project_lead_assistant_update'")
    .get() as { sql: string };
  sqlite.transaction(() => {
    sqlite.exec("DROP TRIGGER project_lead_assistant_update");
    sqlite.prepare("update project set lead_profile_id=? where id=?").run(profileId, projectId);
    sqlite.exec(trigger.sql);
  })();
}

/** Crew 的 lead 事实来源是 chat.lead_profile_id；置空模拟「负责人缺失」。 */
function clearCrewLead(chatId: string) {
  sqlite.prepare("update chat set lead_profile_id=null where id=?").run(chatId);
}

describe("项目小助理负责人与协作", () => {
  it("Crew lead 写入 chat.lead_profile_id；可改任但不能直接移出当前负责人", () => {
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(project.id)!
        .lead_profile_id,
    ).toBe(lead);
    expect(chats.readCrewLeadId(chats.ensureProjectCrew(project.id))).toBe(lead);
    expect(() =>
      sqlite.prepare("update project set lead_profile_id=? where id=?").run(workerA.id, project.id),
    ).toThrow();

    const crew = createCrewChat(
      project.id,
      {
        projectId: project.id,
        title: "Fixed lead crew",
        members: [
          { kind: "human", id: ctx.userId },
          { kind: "agent", id: workerB.id },
        ],
        initialOwner: { kind: "agent", id: workerB.id },
      },
      humanActor,
    );
    expect(crew.leadProfileId).toBe(workerB.id);
    expect(chats.readCrewLeadId(crew.id)).toBe(workerB.id);
    expect(
      count(
        "select count(*) n from chat_member where chat_id=? and member_kind='agent' and member_id=?",
        crew.id,
        workerB.id,
      ),
    ).toBe(1);
    expect(() =>
      chats.removeCrewMember(
        crew.id,
        { kind: "agent", id: workerB.id },
        crew.governanceRevision,
        humanActor,
      ),
    ).toThrow(/负责人/);
    const withHelper = chats.addCrewMember(
      crew.id,
      { kind: "agent", id: lead },
      crew.governanceRevision,
      humanActor,
    );
    const reassigned = chats.setCrewLead(
      crew.id,
      lead,
      withHelper.governanceRevision,
      humanActor,
    );
    expect(reassigned).toMatchObject({ leadProfileId: lead, crewEpoch: crew.crewEpoch + 1 });
    const removed = chats.removeCrewMember(
      crew.id,
      { kind: "agent", id: workerB.id },
      reassigned.governanceRevision,
      humanActor,
    );
    expect(removed.leadProfileId).toBe(lead);

    const toAssistant = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "agent", agentProfileId: lead },
        body: "给固定小助理",
        wake: false,
      },
      ctxA,
      "req-fixed-assistant",
      now,
    );
    expect(
      collab
        .getCollabSummary(project.id, toAssistant.collabChatId, ctxA)
        .deliveries.find((row) => row.messageId === toAssistant.messageId)?.targetProfileId,
    ).toBe(lead);
    expect(() =>
      collab.createCollab(
        {
          projectId: project.id,
          target: { kind: "agent", agentProfileId: tempProfile.id },
          body: "非成员不能作为协作目标",
          wake: false,
        },
        ctxA,
        "req-extra-assistant",
        now,
      ),
    ).toThrow();
    expect(() =>
      collab.createCollab(
        {
          projectId: project.id,
          target: { kind: "agent", agentProfileId: lead },
          body: "小助理不能自己协作自己",
          wake: false,
        },
        ctxLead,
        "req-self-assistant",
        now,
      ),
    ).toThrow(/自己/);
  });

  it("普通 worker 加入与协作；未加入 Crew 的小助理不能被委派", () => {
    const flow = createProject({ name: "Worker flow" }, ctx);
    const flowLead = ensureAssistantLead(flow.id);
    const one = createAgentProfile({ name: "Flow One" }, ctx);
    const two = createAgentProfile({ name: "Flow Two" }, ctx);
    addProjectMember(flow.id, one.id, ctx);
    addProjectMember(flow.id, two.id, ctx);
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(flow.id)!
        .lead_profile_id,
    ).toBe(flowLead);

    const crew = createCrewChat(
      flow.id,
      {
        projectId: flow.id,
        title: "Delegation crew",
        members: [
          { kind: "human", id: ctx.userId },
          { kind: "agent", id: one.id },
          { kind: "agent", id: two.id },
        ],
      },
      humanActor,
    );
    expect(() =>
      delegation.dispatchDelegation(
        { chatId: crew.id, workerProfileId: flowLead, request: "小助理不能作为执行者" },
        ctx,
      ),
    ).toThrow(/不是 Crew 成员/);
    const dispatched = delegation.dispatchDelegation(
      { chatId: crew.id, workerProfileId: two.id, request: "普通 worker 执行" },
      ctx,
    );
    expect(dispatched.status).toBe("running");
    expect(dispatched.created).toBe(true);
  });

  it("Agent 协作支持静默记录、显式唤醒、反向追加、幂等与两端读取", () => {
    const collabsBefore = count(
      "select count(*) n from chat where project_id=? and kind='collab' and collab_kind='agent'",
      project.id,
    );
    const created = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "agent", agentProfileId: workerB.id },
        body: "请评估这条路径",
        wake: false,
      },
      ctxA,
      "req-create-1",
      now,
    );
    expect(created.deliveryStatus).toBe("recorded");
    const collabChat = collab.getCollabSummary(project.id, created.collabChatId, ctxA);
    expect(collabChat.kind).toBe("agent");
    expect(collabChat.participants).toHaveLength(2);
    expect(
      count("select count(*) n from collab_delivery where message_id=?", created.messageId),
    ).toBe(0);
    expect(collabChat.deliveries.find((row) => row.messageId === created.messageId)).toMatchObject({
      status: "recorded",
      targetProfileId: workerB.id,
    });
    expect(
      collab
        .listCollabEntries(project.id, dmA.id, ctx)
        .find((entry) => entry.chatId === created.collabChatId)?.lastDeliveryStatus,
    ).toBe("recorded");

    const replay = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "agent", agentProfileId: workerB.id },
        body: "请评估这条路径",
        wake: false,
      },
      ctxA,
      "req-create-1",
      now,
    );
    expect(replay.collabChatId).toBe(created.collabChatId);
    expect(replay.messageId).toBe(created.messageId);
    expect(
      count(
        "select count(*) n from chat where project_id=? and kind='collab' and collab_kind='agent'",
        project.id,
      ),
    ).toBe(collabsBefore + 1);

    const sent = collab.sendCollab(
      { projectId: project.id, collabChatId: created.collabChatId, body: "先唤醒你", wake: true },
      ctxA,
      "req-send-1",
      now,
    );
    expect(sent.deliveryStatus).toBe("delivered");
    expect(sent.targetProfileId).toBe(workerB.id);
    const runBInCollab = collabRuns(created.collabChatId, workerB.id)[0]!;
    expect(runBInCollab).toBeTruthy();
    expect(count("select count(*) n from agent_run_input where message_id=?", sent.messageId)).toBe(
      1,
    );
    const sendReplay = collab.sendCollab(
      { projectId: project.id, collabChatId: created.collabChatId, body: "先唤醒你", wake: true },
      ctxA,
      "req-send-1",
      now,
    );
    expect(sendReplay.messageId).toBe(sent.messageId);
    expect(sendReplay.deliveryStatus).toBe("delivered");
    expect(count("select count(*) n from message where chat_id=?", created.collabChatId)).toBe(2);

    const ctxBInCollab = agentCtx(workerB.id, runBInCollab);
    const reply = collab.sendCollab(
      {
        projectId: project.id,
        collabChatId: created.collabChatId,
        body: "收到，我来处理",
        wake: true,
      },
      ctxBInCollab,
      "req-send-2",
      now,
    );
    expect(reply.deliveryStatus).toBe("delivered");
    expect(reply.targetProfileId).toBe(workerA.id);
    expect(collabRuns(created.collabChatId, workerA.id)).toHaveLength(1);

    const quietReply = collab.sendCollab(
      {
        projectId: project.id,
        collabChatId: created.collabChatId,
        body: "结论写在这里",
        wake: false,
      },
      ctxBInCollab,
      "req-send-3",
      now,
    );
    expect(quietReply.deliveryStatus).toBe("recorded");
    expect(
      count("select count(*) n from collab_delivery where message_id=?", quietReply.messageId),
    ).toBe(0);

    const entries = collab.listCollabEntries(project.id, dmA.id, ctxA);
    expect(entries.map((entry) => entry.chatId)).toContain(created.collabChatId);
    expect(entries.find((entry) => entry.chatId === created.collabChatId)).toMatchObject({
      kind: "agent",
      participantSide: "initiator",
    });
    expect(() => collab.listCollabEntries(project.id, dmB.id, ctxA)).toThrow(/当前入口/);
    expect(() => collab.listCollabEntries(project.id, dmA.id, ctxOut)).toThrow();
    expect(() => collab.getCollabSummary(project.id, created.collabChatId, ctxLead)).toThrow(
      /不是此协作的参与方/,
    );
    expect(() => collab.getCollabSummary(project.id, created.collabChatId, ctxOut)).toThrow();
    expect(() =>
      collab.createCollab(
        {
          projectId: project.id,
          target: { kind: "agent", agentProfileId: tempProfile.id },
          body: "越权",
          wake: true,
        },
        ctxA,
        "req-cross-target",
        now,
      ),
    ).toThrow();
    expect(() =>
      collab.createCollab(
        {
          projectId: otherProject.id,
          target: { kind: "agent", agentProfileId: outsider.id },
          body: "跨项目",
          wake: true,
        },
        ctxA,
        "req-cross-project",
        now,
      ),
    ).toThrow();
  });

  it("Crew 入口交给当前 lead；负责人缺失时等待，恢复后接手", () => {
    const crewId = chats.ensureProjectCrew(project.id);
    expect(chats.readCrewLeadId(crewId)).toBe(lead);
    const delivered = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "crew", chatId: crewId },
        body: "给 Crew",
        wake: true,
      },
      ctxA,
      "req-crew-1",
      now,
    );
    expect(delivered.deliveryStatus).toBe("delivered");
    expect(delivered.targetProfileId).toBe(lead);
    const crewRun = collabRuns(delivered.collabChatId, lead)[0]!;
    expect(crewRun).toBeTruthy();
    expect(crewRun.side).toBe("working");

    clearCrewLead(crewId);
    try {
      const waiting = collab.createCollab(
        {
          projectId: project.id,
          target: { kind: "crew", chatId: crewId },
          body: "负责人无效时等待",
          wake: true,
        },
        ctxA,
        "req-crew-2",
        now,
      );
      expect(waiting.deliveryStatus).toBe("waiting_lead");
      expect(
        collab
          .getCollabSummary(project.id, waiting.collabChatId, ctxA)
          .deliveries.find((d) => d.messageId === waiting.messageId)?.status,
      ).toBe("waiting_lead");
    } finally {
      chats.initializeCrewLead(crewId, lead);
    }
    collab.deliverPendingCollab(project.id, later(10 * 60_000));
    expect(
      collab.getCollabSummary(project.id, delivered.collabChatId, ctxA).deliveries.length,
    ).toBeGreaterThan(0);
    const pending = sqlite
      .prepare(
        "select status from collab_delivery where project_id=? and target_entry_chat_id=? and status='waiting_lead'",
      )
      .get(project.id, crewId) as { status: string } | undefined;
    expect(pending).toBeUndefined();
    expect(collabRuns(delivered.collabChatId, lead).length).toBeGreaterThanOrEqual(1);
  });

  it("系统事件共用唯一系统协作，合并重复信号、固定投递小助理并保留重试", () => {
    const leaseReport = {
      projectId: project.id,
      category: "lease_contention" as const,
      scopeKey: "machine-1",
      impact: "Machine machine-1 的租约被其他 Crew 持有",
      summary: "租约等待超时",
      detail: { observed: true, holder: "other" },
      refs: { machineId: "machine-1" },
    };
    const opened = fault.recordSystemEvent(leaseReport, { now });
    expect(opened.created).toBe(true);
    expect(opened.event.collabChatId).toBeTruthy();
    const systemChatId = opened.event.collabChatId;
    const factMessage = sqlite
      .prepare(
        "select id, sender_kind, system_event_id, body from message where chat_id=? and system_event_id=? order by created_at, id",
      )
      .get(systemChatId, opened.event.id) as {
      id: string;
      sender_kind: string;
      system_event_id: string;
      body: string;
    };
    expect(factMessage.sender_kind).toBe("system_event");
    expect(factMessage.system_event_id).toBe(opened.event.id);
    expect(count("select count(*) n from agent_run_input where message_id=?", factMessage.id)).toBe(
      1,
    );
    const leadRunInSystem = collabRuns(systemChatId, lead)[0]!;
    expect(leadRunInSystem).toBeTruthy();
    expect(leadRunInSystem.side).toBe("working");

    const network = fault.reportWorkerNetwork({
      projectId: project.id,
      machineId: "machine-2",
      now,
      detail: { observed: true },
    });
    expect(network?.event.collabChatId).toBe(systemChatId);
    expect(
      count(
        "select count(*) n from chat where project_id=? and kind='collab' and collab_kind='system'",
        project.id,
      ),
    ).toBe(1);

    const repeated = fault.recordSystemEvent(leaseReport, { now });
    expect(repeated.created).toBe(false);
    expect(repeated.wakeScheduled).toBe(false);
    expect(
      count(
        "select count(*) n from message where chat_id=? and system_event_id=?",
        systemChatId,
        opened.event.id,
      ),
    ).toBe(1);

    const expanded = fault.recordSystemEvent(
      {
        ...leaseReport,
        impact: "Machine machine-1 与 machine-3 租约争用",
        detail: { observed: true, holders: 2 },
      },
      { now: later(1000) },
    );
    expect(expanded.expanded).toBe(true);
    expect(expanded.wakeScheduled).toBe(true);
    expect(
      count(
        "select count(*) n from message where chat_id=? and system_event_id=?",
        systemChatId,
        opened.event.id,
      ),
    ).toBe(2);

    const resolved = fault.resolveSystemEvent({
      projectId: project.id,
      category: "lease_contention",
      scopeKey: "machine-1",
      now: later(2000),
      summary: "租约已释放",
      detail: { recovery: "lease_released" },
    });
    expect(resolved?.status).toBe("resolved");

    const initProject = createProject({ name: "System init project" }, ctx);
    const initLead = ensureAssistantLead(initProject.id);
    const placeholderWorker = createAgentProfile({ name: "Invalid lead worker" }, ctx);
    addProjectMember(initProject.id, placeholderWorker.id, ctx);
    simulateLegacyLead(initProject.id, placeholderWorker.id);
    const stored = fault.recordSystemEvent(
      {
        projectId: initProject.id,
        category: "model_upstream",
        scopeKey: "configured-upstream",
        impact: "多个 run 同时报告上游不可用",
        summary: "疑似共同上游故障",
        detail: { observed: true },
        refs: { upstream: "configured-upstream" },
      },
      { now: later(3000) },
    );
    expect(stored.created).toBe(true);
    const initSystemChatId = stored.event.collabChatId;
    const wakeWhileInvalid = sqlite
      .prepare("select state, last_error from system_collab_wake where event_id=?")
      .get(stored.event.id) as { state: string; last_error: string | null };
    expect(wakeWhileInvalid.state).toBe("waiting_lead");
    expect(collabRuns(initSystemChatId)).toHaveLength(0);
    expect(
      count(
        "select count(*) n from message where chat_id=? and system_event_id=?",
        initSystemChatId,
        stored.event.id,
      ),
    ).toBe(1);

    simulateLegacyLead(initProject.id, initLead);
    collab.deliverPendingCollab(initProject.id, later(10 * 60_000));
    const activated = sqlite
      .prepare("select state, message_id from system_collab_wake where event_id=?")
      .get(stored.event.id) as { state: string; message_id: string };
    expect(activated.state).toBe("delivered");
    const leadRuns = collabRuns(initSystemChatId, initLead);
    expect(leadRuns).toHaveLength(1);
    expect(leadRuns[0]!.side).toBe("working");
    expect(
      count("select count(*) n from agent_run_input where message_id=?", activated.message_id),
    ).toBe(1);

    const leadFailureRun = leadRuns.at(-1)!;
    sqlite
      .prepare(
        "UPDATE agent_run SET status='failed', settled_at=?, error_code='conflict', error_message='lead failed' WHERE id=?",
      )
      .run(Math.floor(Date.now() / 1000), leadFailureRun.id);
    fault.handleRunOutcome(leadFailureRun.id, "failed", later(61000));
    const failedWake = sqlite
      .prepare("select state, last_error, message_id from system_collab_wake where event_id=?")
      .get(stored.event.id) as { state: string; last_error: string | null; message_id: string };
    expect(failedWake.state).toBe("pending");
    expect(failedWake.last_error).toBe("lead_run_failed");
    collab.deliverPendingCollab(initProject.id, later(10 * 60_000));
    const retried = sqlite
      .prepare("select state, message_id, attempts from system_collab_wake where event_id=?")
      .get(stored.event.id) as { state: string; message_id: string; attempts: number };
    expect(retried.state).toBe("delivered");
    expect(retried.message_id).not.toBe(failedWake.message_id);
    expect(
      count(
        "select count(*) n from message where id=? and sender_kind='system_event'",
        retried.message_id,
      ),
    ).toBe(1);
    expect(collabRuns(initSystemChatId, initLead).length).toBeGreaterThanOrEqual(2);
    const history = collab.listSystemEvents(project.id, ctx, { limit: 50 });
    expect(history.some((event) => event.id === opened.event.id)).toBe(true);
    expect(history.find((event) => event.id === opened.event.id)?.status).toBe("resolved");
    const initHistory = collab.listSystemEvents(initProject.id, ctx, { limit: 50 });
    expect(initHistory.some((event) => event.id === stored.event.id)).toBe(true);
  });

  it("系统事件中的小助理工作侧生成真实审批请求，Inbox 决定保留来源并可回到具体授权事件", () => {
    const lane = createProject({ name: "System approval project" }, ctx);
    const leadProfile = ensureAssistantLead(lane.id);
    const event = fault.recordSystemEvent(
      {
        projectId: lane.id,
        category: "lease_contention",
        scopeKey: "approval-machine",
        impact: "Machine approval-machine 的租约被其他 Crew 持有",
        summary: "需要 Human 决定是否继续等待",
        detail: { observed: true, holder: "other" },
        refs: { machineId: "approval-machine" },
      },
      { now },
    );
    const systemChatId = event.event.collabChatId;
    const leadRun = collabRuns(systemChatId, leadProfile)[0]!;
    runs.transitionAgentRun(
      leadRun.id,
      "running",
      {
        configSnapshot: {
          provider: "test",
          model: "test/model",
          thinking: "off",
          tools: ["read"],
          extensions: ["sprout-extension"],
          sessionId: leadRun.sessionId,
          sessionFile: `/tmp/${leadRun.sessionId}.jsonl`,
          cwd: "/tmp",
          sdkVersion: "protocol-stub",
          profile: {
            id: leadProfile,
            name: "助理",
            persona: "",
            harness: "pi",
            model: "test/model",
            effort: "off",
            updatedAt: now.toISOString(),
          },
        },
      },
      ctx,
    );
    const agent = agentCtx(leadProfile, leadRun, ctx);
    const created = approvals.createApprovalCard(
      lane.id,
      {
        kind: "blocking",
        title: "是否继续等待租约",
        description: "系统事件需要 Human 决定",
        systemEventId: event.event.id,
        questions: [
          {
            id: "decision",
            type: "single_choice",
            html: "<p>继续等待还是终止占用</p>",
            options: [
              { id: "wait", label: "继续等待" },
              { id: "stop", label: "终止占用" },
            ],
          },
        ],
      },
      agent,
      now,
    );
    expect(created).toMatchObject({
      projectId: lane.id,
      chatId: systemChatId,
      kind: "blocking",
      status: "waiting",
    });
    const dashboard = approvals.getApprovalDashboard({ projectId: lane.id }, ctx, now);
    expect(dashboard.blocking.map((card) => card.id)).toContain(created.cardId);
    const before = approvals.getApprovalCardDetail({ cardId: created.cardId }, ctx);
    expect(before).toMatchObject({
      id: created.cardId,
      chatId: systemChatId,
      systemEventId: event.event.id,
      status: "waiting",
    });
    const submitted = approvals.submitApprovalAnswer(
      {
        cardId: created.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "decision", value: "wait" }],
      },
      ctx,
      later(1000),
    );
    expect(submitted).toMatchObject({
      id: created.cardId,
      systemEventId: event.event.id,
      status: "answered",
    });
    expect(submitted.revisions[0]?.answers[0]).toMatchObject({
      questionId: "decision",
      value: "wait",
    });
    expect(
      sqlite.prepare("select system_event_id from approval_card where id=?").get(created.cardId),
    ).toEqual({ system_event_id: event.event.id });
    expect(approvals.getApprovalCardDetail({ cardId: created.cardId }, ctx).systemEventId).toBe(
      event.event.id,
    );
    const source = approvals.readApprovalSourceWindow({ cardId: created.cardId }, ctx);
    expect(source.window.messages.some((row) => row.id === created.anchorMessageId)).toBe(true);
    expect(
      collab
        .listSystemEvents(lane.id, ctx, { limit: 20 })
        .some((item) => item.id === event.event.id),
    ).toBe(true);
  });

  it("多个不同 run 同项目同上游失败才归并为疑似共同故障，成功 run 作为恢复依据", () => {
    const workerC = createAgentProfile({ name: "Worker C" }, ctx);
    addProjectMember(project.id, workerC.id, ctx);
    const failing = [workerA, workerB, workerC];
    const snapshotFor = (run: { sessionId: string }, profile: typeof workerA) => ({
      provider: "test",
      model: "test/model",
      thinking: "off",
      tools: ["read"],
      extensions: ["sprout-extension"],
      sessionId: run.sessionId,
      sessionFile: `/tmp/${run.sessionId}.jsonl`,
      cwd: "/tmp",
      sdkVersion: "protocol-stub",
      profile: {
        id: profile.id,
        name: profile.name,
        persona: profile.persona ?? "",
        harness: "pi" as const,
        model: profile.model ?? "test/model",
        effort: profile.effort ?? "off",
        updatedAt: profile.updatedAt,
      },
    });
    const failedRunIds: string[] = [];
    for (const profile of failing) {
      const dm = chats.createDirectChat(project.id, profile.id, ctx).chat;
      const run = startRun(dm.id, "fail please");
      runs.transitionAgentRun(
        run.id,
        "running",
        { configSnapshot: snapshotFor(run, profile) },
        ctx,
      );
      runs.transitionAgentRun(
        run.id,
        "failed",
        { errorCode: "upstream_error", errorMessage: "fetch failed" },
        ctx,
      );
      failedRunIds.push(run.id);
    }
    const events = collab.listSystemEvents(project.id, ctx, { status: "open" });
    const upstream = events.find((event) => event.category === "model_upstream");
    expect(upstream).toBeTruthy();
    expect(upstream?.scopeKey).toBeTruthy();
    expect(upstream?.detail.observed).toBe(true);

    const recoveryDm = chats.createDirectChat(project.id, helper.id, ctx).chat;
    chats.sendMessage(
      recoveryDm.id,
      { senderKind: "human", senderId: ctx.userId, body: "recover" },
      ctx,
    );
    const recoveryRun = runs.listAgentRuns(recoveryDm.id, ctx)[0]!;
    runs.transitionAgentRun(
      recoveryRun.id,
      "running",
      { configSnapshot: snapshotFor(recoveryRun, helper) },
      ctx,
    );
    runs.completeAgentRun(recoveryRun.id, "done", "stop", ctx);
    const after = collab.listSystemEvents(project.id, ctx, { limit: 50 });
    expect(after.find((event) => event.id === upstream?.id)?.status).toBe("resolved");
    expect(failedRunIds.every((id) => !!id)).toBe(true);
  });

  it("账号 bootstrap 直接插入默认小助理成员并设为固定 Project Lead，不预建 Crew", async () => {
    const { createDefaultProjectForHuman } = await import("../src/domain/bootstrap");
    sqlite
      .prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('pl-boot','boot','boot@example.test',0,1,1)",
      )
      .run();
    const boot = createDefaultProjectForHuman("pl-boot", "req_boot", now);
    const projectRow = sqlite
      .prepare("SELECT lead_profile_id FROM project WHERE id=?")
      .get(boot.projectId) as { lead_profile_id: string | null };
    expect(projectRow.lead_profile_id).toBe(boot.agentProfileId);
    const profile = sqlite
      .prepare("SELECT purpose FROM agent_profile WHERE id=?")
      .get(boot.agentProfileId) as { purpose: string };
    expect(profile.purpose).toBe("assistant");
    // bootstrap 不再预建 Crew 或自动绑定 lead。
    expect(chats.readCrewLeadId(chats.ensureProjectCrew(boot.projectId))).toBeUndefined();
  });

  it("小助理向固定负责人提案，确认后进入工作侧；目标不是有效负责人时拒绝", () => {
    chats.sendMessage(
      dmHelper.id,
      { senderKind: "human", senderId: ctx.userId, body: "请提案" },
      ctx,
    );
    const activeHelperRun = runs
      .listAgentRuns(dmHelper.id, ctx)
      .find((run) => run.status === "queued")!;
    runs.transitionAgentRun(
      activeHelperRun.id,
      "running",
      {
        configSnapshot: {
          provider: "test",
          model: "test/model",
          thinking: "off",
          tools: ["read"],
          extensions: ["sprout-extension"],
          sessionId: activeHelperRun.sessionId,
          sessionFile: `/tmp/${activeHelperRun.sessionId}.jsonl`,
          cwd: "/tmp",
          sdkVersion: "protocol-stub",
          purpose: "assistant",
          profile: {
            id: helper.id,
            name: helper.name,
            persona: helper.persona ?? "",
            harness: "pi",
            model: helper.model ?? "test/model",
            effort: helper.effort ?? "off",
            updatedAt: helper.updatedAt,
          },
        },
      },
      ctx,
    );
    const source = assistant.assistantPrincipal(activeHelperRun.id, ctx.userId, ctx.requestId);
    const proposed = assistant.createAssistantProposal(
      source,
      { kind: "project_lead", projectId: project.id },
      "请与 Human 核对当前故障并决定下一步",
      later(70000),
    );
    expect(
      sqlite.prepare("select kind,collab_kind from chat where id=?").get(proposed.target.chatId),
    ).toEqual({ kind: "collab", collab_kind: "agent" });
    expect(proposed.target.chatId).not.toBe(
      sqlite
        .prepare(
          "select id from chat where project_id=? and kind='collab' and collab_kind='system'",
        )
        .get(project.id)!.id,
    );
    const result = assistant.confirmAssistantProposal(
      proposed.proposalId,
      dmHelper.id,
      ctx,
      later(70000),
    );
    expect(result.status).toBe("submitted");
    const summary = collab.getCollabSummary(project.id, proposed.target.chatId, ctx);
    expect(
      summary.deliveries.find((row) => row.messageId === result.messageId)?.targetProfileId,
    ).toBe(lead);
    expect(collabRuns(proposed.target.chatId, lead).some((run) => run.side === "working")).toBe(
      true,
    );
    const rejected = createAgentProfile({ name: "Rejected lead", purpose: "worker" }, ctx);
    addProjectMember(project.id, rejected.id, ctx);
    const helperRunAgain = runs
      .listAgentRuns(dmHelper.id, ctx)
      .find((run) => run.status === "running")!;
    const sourceAgain = assistant.assistantPrincipal(helperRunAgain.id, ctx.userId, ctx.requestId);
    const draft = assistant.createAssistantProposal(
      sourceAgain,
      { kind: "project_lead", projectId: project.id },
      "目标无效时不能确认",
      later(70000),
    );
    simulateLegacyLead(project.id, rejected.id);
    try {
      expect(() =>
        assistant.confirmAssistantProposal(draft.proposalId, dmHelper.id, ctx, later(70000)),
      ).toThrow();
    } finally {
      simulateLegacyLead(project.id, lead);
    }
    expect(() =>
      collab.createAssistantOperationCollab({
        projectId: project.id,
        assistantProfileId: helper.id,
        assistantChatId: dmHelper.id,
        leadProfileId: rejected.id,
        ctx,
        now: later(70000),
        requestId: "req-bad-collab",
      }),
    ).toThrow();
  });

  it("Human 只能只读协作，Crew 内 Human 可发言且代理资格不受影响", () => {
    const activeRun = startRun(dmA.id, "readonly sender");
    const ctxRole = agentCtx(workerA.id, activeRun);
    const collabCreated = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "agent", agentProfileId: workerB.id },
        body: "只读协作",
        wake: false,
      },
      ctxRole,
      "req-human-readonly",
      now,
    );
    expect(() =>
      chats.sendMessage(
        collabCreated.collabChatId,
        { senderKind: "human", senderId: ctx.userId, body: "Human 不能写入协作" },
        ctx,
      ),
    ).toThrow(/只读/);
    expect(
      count("select count(*) n from message where chat_id=?", collabCreated.collabChatId),
    ).toBe(1);

    const crew = createCrewChat(
      project.id,
      {
        projectId: project.id,
        title: "Human speaks crew",
        members: [
          { kind: "human", id: ctx.userId },
          { kind: "agent", id: workerB.id },
        ],
      },
      humanActor,
    );
    const saved = chats.sendMessage(
      crew.id,
      { senderKind: "human", senderId: ctx.userId, body: "Crew 里 Human 可发言" },
      ctx,
      {},
      [],
      { wake: false },
    );
    expect(saved.body).toBe("Crew 里 Human 可发言");
    // 建群时首个 Agent 成员即初始 lead，不再回落到 Project 小助理。
    expect(chats.readCrewLeadId(crew.id)).toBe(workerB.id);
  });
});
