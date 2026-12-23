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
const { createProject, setProjectLead } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember, removeProjectMember, forceRemoveProjectMember } =
  await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const collab = await import("../src/domain/collab");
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

const project = createProject({ name: "Lead project" }, ctx);
const otherProject = createProject({ name: "Other project" }, otherCtx);
const lead = createAgentProfile({ name: "Lead" }, ctx);
const workerA = createAgentProfile({ name: "Worker A" }, ctx);
const workerB = createAgentProfile({ name: "Worker B" }, ctx);
const helper = createAgentProfile({ name: "Helper", purpose: "assistant" }, ctx);
const outsider = createAgentProfile({ name: "Outsider" }, otherCtx);
const tempProfile = createAgentProfile({ name: "Not member" }, ctx);
for (const profile of [lead, workerA, workerB, helper])
  addProjectMember(project.id, profile.id, ctx);
addProjectMember(otherProject.id, outsider.id, otherCtx);

const dmLead = chats.createDirectChat(project.id, lead.id, ctx).chat;
const dmA = chats.createDirectChat(project.id, workerA.id, ctx).chat;
const dmB = chats.createDirectChat(project.id, workerB.id, ctx).chat;
const dmHelper = chats.createDirectChat(project.id, helper.id, ctx).chat;
const dmOut = chats.createDirectChat(otherProject.id, outsider.id, otherCtx).chat;

function startRun(chatId: string, body = "start") {
  chats.sendMessage(chatId, { senderKind: "human", senderId: ctx.userId, body }, ctx);
  const run = runs.listAgentRuns(chatId, ctx)[0]!;
  return run;
}
const runLead = startRun(dmLead.id);
const runA = startRun(dmA.id);
const runOut = (() => {
  chats.sendMessage(
    dmOut.id,
    { senderKind: "human", senderId: otherCtx.userId, body: "start" },
    otherCtx,
  );
  return runs.listAgentRuns(dmOut.id, otherCtx)[0]!;
})();
const agentCtx = (
  profileId: string,
  run: { id: string; instanceId: string },
  base: { userId: string; requestId: string } = ctx,
) => ({
  ...base,
  agent: { agentProfileId: profileId, instanceId: run.instanceId, runId: run.id },
});
const ctxLead = agentCtx(lead.id, runLead);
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
      `select r.id as id, r.instance_id as instanceId, r.session_id as sessionId, i.agent_profile_id as profileId
       from agent_run r join agent_instance i on i.id=r.instance_id
       where r.chat_id=? ${profileId ? "and i.agent_profile_id=?" : ""} order by r.queued_at, r.id`,
    )
    .all(chatId, ...(profileId ? [profileId] : [])) as {
    id: string;
    instanceId: string;
    sessionId: string;
    profileId: string;
  }[];

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Project Lead 任命与协作", () => {
  it("首位普通 worker 自动任 Lead，Human 只能改任、不能清空或选非法目标", () => {
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(project.id)!
        .lead_profile_id,
    ).toBe(lead.id);
    expect(setProjectLead(project.id, lead.id, ctx, now).leadProfileId).toBe(lead.id);
    expect(setProjectLead(project.id, lead.id, ctx, now).leadProfileId).toBe(lead.id);
    expect(() => setProjectLead(project.id, lead.id, otherCtx)).toThrow();
    expect(() => setProjectLead(project.id, lead.id, ctxLead)).toThrow(/Agent/);
    expect(() => setProjectLead(project.id, null as unknown as string, ctx)).toThrow(/不能清空/);
    expect(() => setProjectLead(project.id, helper.id, ctx)).toThrow();
    expect(() => setProjectLead(project.id, tempProfile.id, ctx)).toThrow();
  });

  it("并发加入保持首位 Lead；换任后移除/强制移除现任必须先换任", async () => {
    const flow = createProject({ name: "Lead flow" }, ctx);
    const assistantProfile = createAgentProfile(
      { name: "Flow assistant", purpose: "assistant" },
      ctx,
    );
    const first = createAgentProfile({ name: "Flow first" }, ctx);
    const second = createAgentProfile({ name: "Flow second" }, ctx);
    addProjectMember(flow.id, assistantProfile.id, ctx);
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(flow.id)!
        .lead_profile_id,
    ).toBeNull();
    await Promise.all([
      Promise.resolve().then(() => addProjectMember(flow.id, first.id, ctx)),
      Promise.resolve().then(() => addProjectMember(flow.id, second.id, ctx)),
    ]);
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(flow.id)!
        .lead_profile_id,
    ).toBe(first.id);
    expect(setProjectLead(flow.id, second.id, ctx).leadProfileId).toBe(second.id);
    expect(() => removeProjectMember(flow.id, second.id, ctx)).toThrow(/阻塞/);
    expect(() =>
      forceRemoveProjectMember(flow.id, second.id, { ...ctx, bootId: "boot-test", now }),
    ).toThrow(/先换任/);
    expect(() => setProjectLead(flow.id, null as unknown as string, ctx)).toThrow(/不能清空/);
    // 唯一合格成员时保留现任，不进入可移除分支。
    setProjectLead(flow.id, first.id, ctx);
    expect(() => removeProjectMember(flow.id, first.id, ctx)).toThrow(/阻塞/);
    expect(() =>
      forceRemoveProjectMember(flow.id, first.id, { ...ctx, bootId: "boot-test", now }),
    ).toThrow(/先换任/);
    removeProjectMember(flow.id, second.id, ctx);
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(flow.id)!
        .lead_profile_id,
    ).toBe(first.id);
  });

  it("Agent 协作支持静默记录、显式唤醒、反向追加、幂等与两端读取", () => {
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
    ).toBe(1);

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
      /参与方/,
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

  it("Crew 入口交给当前 Lead，Lead 缺席时保留等待投递，加入 Lead 后接手", () => {
    const crew = createCrewChat(
      project.id,
      {
        projectId: project.id,
        title: "Crew target",
        members: [
          { kind: "human", id: ctx.userId },
          { kind: "agent", id: workerB.id },
        ],
        initialOwner: { kind: "agent", id: workerB.id },
      },
      humanActor,
    );
    const toCrew = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "crew", chatId: crew.id },
        body: "给 Crew",
        wake: true,
      },
      ctxA,
      "req-crew-1",
      now,
    );
    expect(toCrew.deliveryStatus).toBe("delivered");
    expect(toCrew.targetProfileId).toBe(workerB.id);

    const emptyCrew = createCrewChat(
      project.id,
      {
        projectId: project.id,
        title: "Empty crew",
        members: [{ kind: "human", id: ctx.userId }],
        initialOwner: { kind: "human", id: ctx.userId },
      },
      humanActor,
    );
    const waiting = collab.createCollab(
      {
        projectId: project.id,
        target: { kind: "crew", chatId: emptyCrew.id },
        body: "等待 lead",
        wake: true,
      },
      ctxA,
      "req-crew-2",
      now,
    );
    expect(waiting.deliveryStatus).toBe("waiting_lead");
    const readyCrew = chats.addCrewMember(
      emptyCrew.id,
      { kind: "agent", id: workerA.id },
      emptyCrew.governanceRevision,
      humanActor,
    );
    expect(readyCrew.leadProfileId).toBe(workerA.id);
    const summary = collab.getCollabSummary(project.id, waiting.collabChatId, ctxA);
    expect(summary.deliveries.find((d) => d.messageId === waiting.messageId)?.status).toBe(
      "delivered",
    );
    expect(collabRuns(waiting.collabChatId, workerA.id)).toHaveLength(1);
  });

  it("系统事件共用唯一系统协作，合并重复信号、保存事实并按 Lead 换任与恢复投递", () => {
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
    const leadRunInSystem = collabRuns(systemChatId, lead.id)[0]!;
    expect(leadRunInSystem).toBeTruthy();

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
    ).toBe(1); // 重复信号只更新活跃事件，不追加事实消息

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
    const wakeWhileMissing = sqlite
      .prepare("select state, last_error from system_collab_wake where event_id=?")
      .get(stored.event.id) as { state: string; last_error: string | null };
    expect(wakeWhileMissing.state).toBe("waiting_lead");
    expect(
      count(
        "select count(*) n from message where chat_id=? and system_event_id=?",
        initSystemChatId,
        stored.event.id,
      ),
    ).toBe(1);
    expect(collabRuns(initSystemChatId)).toHaveLength(0);

    // 首位普通 worker 加入即自动任命，待处理系统唤醒接着投递。
    addProjectMember(initProject.id, workerB.id, ctx);
    expect(
      sqlite.prepare("select lead_profile_id from project where id=?").get(initProject.id)!
        .lead_profile_id,
    ).toBe(workerB.id);
    const activated = sqlite
      .prepare("select state, message_id from system_collab_wake where event_id=?")
      .get(stored.event.id) as { state: string; message_id: string };
    expect(activated.state).toBe("delivered");
    expect(collabRuns(initSystemChatId, workerB.id)).toHaveLength(1);
    expect(
      count("select count(*) n from agent_run_input where message_id=?", activated.message_id),
    ).toBe(1);

    const leadFailureRun = collabRuns(initSystemChatId, workerB.id).at(-1)!;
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
    expect(collabRuns(initSystemChatId, workerB.id).length).toBeGreaterThanOrEqual(2);
    // 历史事件与系统协作会话在换任后保留
    const history = collab.listSystemEvents(project.id, ctx, { limit: 50 });
    expect(history.some((event) => event.id === opened.event.id)).toBe(true);
    expect(history.find((event) => event.id === opened.event.id)?.status).toBe("resolved");
    const initHistory = collab.listSystemEvents(initProject.id, ctx, { limit: 50 });
    expect(initHistory.some((event) => event.id === stored.event.id)).toBe(true);
  });

  it("系统事件中的 Lead 生成真实审批请求，Inbox 决定保留来源并可回到具体授权事件", () => {
    const lane = createProject({ name: "System approval project" }, ctx);
    const leadProfile = createAgentProfile({ name: "Approval lead" }, ctx);
    addProjectMember(lane.id, leadProfile.id, ctx);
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
    const leadRun = collabRuns(systemChatId, leadProfile.id)[0]!;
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
            id: leadProfile.id,
            name: leadProfile.name,
            persona: leadProfile.persona ?? "",
            harness: "pi",
            model: leadProfile.model ?? "test/model",
            effort: leadProfile.effort ?? "off",
            updatedAt: leadProfile.updatedAt,
          },
        },
      },
      ctx,
    );
    const agent = agentCtx(leadProfile.id, leadRun, ctx);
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
    const failing = [workerA, workerB, lead];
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

  it("注册 bootstrap 直接插入默认成员时同时设为首位 Project Lead", async () => {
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
    expect(profile.purpose).toBe("worker");
  });

  it("小助手向当前 Project Lead 提案，确认后投递到普通协作；换任后旧提案不可确认", () => {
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

    setProjectLead(project.id, lead.id, ctx, later(70000));
    const proposedAgain = assistant.createAssistantProposal(
      source,
      { kind: "project_lead", projectId: project.id },
      "新 Lead 接手",
      later(70000),
    );
    setProjectLead(project.id, workerB.id, ctx, later(70000));
    expect(() =>
      assistant.confirmAssistantProposal(proposedAgain.proposalId, dmHelper.id, ctx, later(70000)),
    ).toThrow();
    const initProject = createProject({ name: "No lead assistant target" }, ctx);
    expect(() =>
      assistant.createAssistantProposal(
        source,
        { kind: "project_lead", projectId: initProject.id },
        "等待首位成员",
        later(70000),
      ),
    ).toThrow(/还没有合格/);
  });
});
