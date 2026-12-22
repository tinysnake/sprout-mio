import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import type { ProjectContext } from "../src/domain/access";

const directory = mkdtempSync(join(tmpdir(), "approval-card-domain-"));
process.env.DATABASE_URL = join(directory, "domain.sqlite");
const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { db, sqlite } = await import("../src/db");
const schema = await import("../src/db/schema");
const { agentRun, agentInstance, agentRunInput, approvalDelivery, chat, message } = schema;
const { newId, ID_PREFIXES } = await import("../src/contracts/ids");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const { createDirectChat, ensureInstance, listMessages, sendMessage, ensureProjectCrew } =
  await import("../src/domain/chat");
const {
  abortAgentRun,
  transitionAgentRun,
  completeAgentRun,
  pendingRunInputs,
  firstPendingRunInput,
  queuedRunWork,
} = await import("../src/domain/agent-run");
const { createThread } = await import("../src/domain/thread");
const domain = await import("../src/domain/approval-card");

const ids = {
  creator: "usr_approval_creator",
  other: "usr_approval_other",
};
for (const id of Object.values(ids))
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(id, id, `${id}@approval.test`);
const ctx: ProjectContext = { userId: ids.creator, requestId: newId(ID_PREFIXES.request) };
const otherHuman: ProjectContext = { userId: ids.other, requestId: newId(ID_PREFIXES.request) };
const project = createProject({ name: "Approval" }, ctx);
const foreign = createProject({ name: "Foreign" }, ctx);
const alpha = createAgentProfile({ name: "Alpha", persona: "", harness: "pi" }, ctx);
const beta = createAgentProfile({ name: "Beta", persona: "", harness: "pi" }, ctx);
for (const profile of [alpha, beta]) addProjectMember(project.id, profile.id, ctx);
addProjectMember(foreign.id, alpha.id, ctx);
addProjectMember(foreign.id, beta.id, ctx);
const dm = createDirectChat(project.id, alpha.id, ctx).chat;

function agentCtx(chatId = dm.id, profileId = alpha.id): ProjectContext {
  const instance = ensureInstance(chatId, profileId, ctx);
  let run = db
    .select()
    .from(agentRun)
    .where(
      and(eq(agentRun.instanceId, instance.id), inArray(agentRun.status, ["queued", "running"])),
    )
    .get();
  run ??= db
    .insert(agentRun)
    .values({
      id: newId(ID_PREFIXES.run),
      instanceId: instance.id,
      chatId,
      projectId: instance.projectId,
      requestId: ctx.requestId,
      sessionId: instance.id,
      status: "running",
      startedAt: new Date(),
    })
    .returning()
    .get();
  return {
    ...ctx,
    agent: { runId: run.id, instanceId: instance.id, agentProfileId: profileId },
  };
}

const questions = [
  {
    id: "q_choice",
    type: "single_choice" as const,
    html: "<p>选择方案</p>",
    required: true,
    options: [
      { id: "opt_a", label: "方案 A" },
      { id: "opt_b", html: "<strong>方案 B</strong>" },
    ],
  },
  { id: "q_note", type: "short_text" as const, html: "<p>备注</p>", required: false },
];
const answers = [
  { questionId: "q_choice", value: "opt_a" },
  { questionId: "q_note", value: "初步意见" },
];
function codeOf(run: () => unknown): string {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof Error && "code" in error ? String(error.code) : "unknown";
  }
}

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("approval card data, authorization and lifecycle", () => {
  it("creates card and anchor atomically, enforces creator-only Human and delegation bans", () => {
    const agent = agentCtx();
    const created = domain.createApprovalCard(
      project.id,
      { kind: "blocking", title: "选择方案", questions },
      agent,
    );
    const anchor = db.select().from(message).where(eq(message.id, created.anchorMessageId)).get()!;
    expect(anchor.chatId).toBe(dm.id);
    expect(anchor.senderKind).toBe("agent");
    expect(anchor.body).toContain("选择方案");
    const listed = listMessages(dm.id, ctx);
    const anchorView = listed.find((item) => item.id === created.anchorMessageId)!;
    expect(anchorView.approvalCard).toMatchObject({
      id: created.cardId,
      kind: "blocking",
      status: "waiting",
    });

    expect(codeOf(() => domain.getApprovalDashboard({ projectId: project.id }, otherHuman))).toBe(
      "forbidden",
    );
    expect(
      codeOf(() => domain.createApprovalCard(foreign.id, { kind: "report", title: "越权" }, agent)),
    ).toBe("forbidden");

    // delegation child chat is forbidden
    const crewId = ensureProjectCrew(project.id);
    const del = db
      .insert(chat)
      .values({
        id: newId(ID_PREFIXES.chat),
        projectId: project.id,
        kind: "delegation",
        title: "委派子对话",
        parentCrewChatId: crewId,
        ownerKind: "human",
        ownerId: ids.creator,
        createdBy: ids.creator,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning()
      .get();
    const delInstance = db
      .insert(agentInstance)
      .values({
        id: newId(ID_PREFIXES.instance),
        agentProfileId: beta.id,
        chatId: del.id,
        projectId: project.id,
      })
      .returning()
      .get();
    const delRun = db
      .insert(agentRun)
      .values({
        id: newId(ID_PREFIXES.run),
        instanceId: delInstance.id,
        chatId: del.id,
        projectId: project.id,
        requestId: ctx.requestId,
        sessionId: delInstance.id,
        status: "running",
        startedAt: new Date(),
      })
      .returning()
      .get();
    const delAgent: ProjectContext = {
      ...ctx,
      agent: { runId: delRun.id, instanceId: delInstance.id, agentProfileId: beta.id },
    };
    expect(
      codeOf(() =>
        domain.createApprovalCard(project.id, { kind: "report", title: "子对话禁发" }, delAgent),
      ),
    ).toBe("forbidden");

    const thread = createThread({ parentChatId: dm.id, body: "话题" }, ctx);
    const threadAgent = agentCtx(thread.chat.id, alpha.id);
    const threadCard = domain.createApprovalCard(
      project.id,
      { kind: "report", title: "线程报告" },
      threadAgent,
    );
    expect(threadCard.chatId).toBe(thread.chat.id);
    expect(
      codeOf(() =>
        domain.cancelApprovalCardByAgent(project.id, { cardId: threadCard.cardId }, agent),
      ),
    ).toBe("not_found");

    const dashboard = domain.getApprovalDashboard({ projectId: project.id }, ctx);
    expect(dashboard.blocking.map((c) => c.id)).toContain(created.cardId);
    expect(dashboard.nonBlocking.map((c) => c.id)).toContain(threadCard.cardId);
    const capsule = domain.getApprovalCapsule({ projectId: project.id }, ctx);
    expect(capsule.pendingCount).toBe(1);
    expect(capsule.unreadCount).toBe(1);
  });

  it("delivers first answer immediately to a healthy waiting run and archives after correction window", async () => {
    const agent = agentCtx();
    const created = domain.createApprovalCard(
      project.id,
      { kind: "blocking", title: "等待首答", questions },
      agent,
    );
    const pending = domain.awaitApprovalCard(
      project.id,
      { cardId: created.cardId, waitMs: 2000 },
      agent,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const detail = domain.submitApprovalAnswer(
      { cardId: created.cardId, expectedRevision: 0, answers },
      ctx,
    );
    expect(detail.status).toBe("answered");
    expect(detail.revisions).toHaveLength(1);
    expect(detail.revisions[0]!.revision).toBe(1);
    const outcome = await pending;
    expect(outcome.waiting).toBe(false);
    expect(outcome.outcome).toMatchObject({
      resolution: "answered",
      answerRevision: 1,
      deliveredVia: "tool_result",
      deduplicated: false,
    });
    const repeated = await domain.awaitApprovalCard(
      project.id,
      { cardId: created.cardId, waitMs: 0 },
      agent,
    );
    expect(repeated.outcome?.deduplicated).toBe(true);
    // answer message appears in source chat
    expect(listMessages(dm.id, ctx).some((m) => m.body.includes("第 1 版"))).toBe(true);
    expect(() =>
      domain.submitApprovalAnswer({ cardId: created.cardId, expectedRevision: 1, answers }, ctx),
    ).toThrow();
  });

  it("supports correction revisions, edit session pacing, ordered delivery and archive", () => {
    const agent = agentCtx();
    const now = new Date("2026-12-22T10:00:00.000Z");
    const created = domain.createApprovalCard(
      project.id,
      { kind: "answer_needed", title: "需要意见", questions },
      agent,
      now,
    );
    let detail = domain.submitApprovalAnswer(
      { cardId: created.cardId, expectedRevision: 0, answers },
      ctx,
      new Date(now.getTime() + 1000),
    );
    expect(detail.status).toBe("answered");
    const answerDeliveries = () =>
      db.select().from(approvalDelivery).where(eq(approvalDelivery.cardId, created.cardId)).all();
    expect(
      answerDeliveries().map((d: { kind: string; revision: number; state: string }) => [
        d.kind,
        d.revision,
        d.state,
      ]),
    ).toEqual([["answer_result", 1, "bound"]]);
    // starting edit clears archive, expired edit reclaims to read-only and schedules archive
    detail = domain.startApprovalEdit(
      { cardId: created.cardId, expectedRevision: 1 },
      ctx,
      new Date(now.getTime() + 2000),
    );
    expect(detail.editSession?.id).toBeTruthy();
    expect(detail.archiveAt).toBeNull();
    const edit = detail.editSession!;
    detail = domain.touchApprovalEdit(
      { cardId: created.cardId, editSessionId: edit.id },
      ctx,
      new Date(now.getTime() + 60_000),
    );
    expect(Date.parse(detail.editSession!.expiresAt)).toBe(now.getTime() + 360_000);
    domain.sweepApprovalCards(new Date(now.getTime() + 360_001));
    // after expiry: read-only and archiveAt = expiry + 5 min
    detail = domain.getApprovalCardDetail({ cardId: created.cardId }, ctx);
    expect(detail.editSession).toBeNull();
    expect(detail.archiveAt).toBe(new Date(now.getTime() + 660_000).toISOString());
    // correction requires active session
    detail = domain.startApprovalEdit(
      { cardId: created.cardId, expectedRevision: 1 },
      ctx,
      new Date(now.getTime() + 370_000),
    );
    const edit2 = detail.editSession!;
    detail = domain.submitApprovalAnswer(
      {
        cardId: created.cardId,
        expectedRevision: 1,
        editSessionId: edit2.id,
        answers: [
          { questionId: "q_choice", value: "opt_b" },
          { questionId: "q_note", value: "修正意见" },
        ],
      },
      ctx,
      new Date(now.getTime() + 380_000),
    );
    expect(detail.latestAnswerRevision).toBe(2);
    expect(detail.revisions.map((r) => r.revision)).toEqual([1, 2]);
    const rows = answerDeliveries().filter((d: { kind: string }) => d.kind === "answer_result");
    expect(rows.map((d: { revision: number; state: string }) => [d.revision, d.state])).toEqual([
      [1, "bound"],
      [2, "bound"],
    ]);
    // sweep far future archives, history keeps all revisions accessible
    domain.sweepApprovalCards(new Date(now.getTime() + 1_000_000));
    const archived = domain.getApprovalCardDetail({ cardId: created.cardId }, ctx);
    expect(archived.status).toBe("archived");
    expect(archived.revisions).toHaveLength(2);
    const history = domain.listApprovalHistory({ projectId: project.id }, ctx);
    expect(history.items.some((c) => c.id === created.cardId)).toBe(true);
  });

  it("handles timeout, human cancel, agent cancel while editing and unread sync", async () => {
    const agent = agentCtx();
    const now = new Date("2026-12-22T12:00:00.000Z");
    const created = domain.createApprovalCard(
      project.id,
      {
        kind: "blocking",
        title: "即将超时",
        questions: [questions[0]!],
        deadlineAt: new Date(now.getTime() + 5000).toISOString(),
        timeoutMessage: "到点未答",
      },
      agent,
      now,
    );
    domain.sweepApprovalCards(new Date(now.getTime() + 5001));
    const timed = domain.getApprovalCardDetail({ cardId: created.cardId }, ctx);
    expect(timed.status).toBe("timed_out");
    const outcome = await domain.awaitApprovalCard(
      project.id,
      { cardId: created.cardId, waitMs: 0 },
      agent,
    );
    expect(outcome).toMatchObject({
      waiting: false,
      outcome: { resolution: "timed_out", timeoutMessage: "到点未答" },
    });

    const cancellable = domain.createApprovalCard(
      project.id,
      { kind: "blocking", title: "可取消", questions: [questions[0]!] },
      agent,
      new Date(now.getTime() + 10_000),
    );
    domain.markApprovalCardRead({ cardId: cancellable.cardId }, ctx);
    const canceled = domain.cancelApprovalCardByHuman(
      { cardId: cancellable.cardId, reason: "不需要了" },
      ctx,
      new Date(now.getTime() + 15_000),
    );
    expect(canceled.status).toBe("canceled");
    expect(canceled.canceledByKind).toBe("human");
    expect(
      codeOf(() =>
        domain.submitApprovalAnswer(
          {
            cardId: cancellable.cardId,
            expectedRevision: 0,
            answers: [{ questionId: "q_choice", value: "opt_a" }],
          },
          ctx,
          new Date(now.getTime() + 16_000),
        ),
      ),
    ).toBe("conflict");

    const report = domain.createApprovalCard(
      project.id,
      { kind: "report", title: "报告" },
      agent,
      new Date(now.getTime() + 20_000),
    );
    let dash = domain.getApprovalDashboard({ projectId: project.id }, ctx);
    expect(dash.counts.nonBlockingUnread).toBeGreaterThanOrEqual(1);
    domain.markApprovalCardRead({ cardId: report.cardId }, ctx);
    dash = domain.getApprovalDashboard({ projectId: project.id }, ctx);
    expect(dash.recent.some((c) => c.id === report.cardId)).toBe(false);
    const reportHistory = domain.listApprovalHistory({ projectId: project.id }, ctx);
    expect(reportHistory.items.find((c) => c.id === report.cardId)?.status).toBe("archived");

    const answersNeeded = domain.createApprovalCard(
      project.id,
      { kind: "answer_needed", title: "待修改", questions: [questions[0]!] },
      agent,
      new Date(now.getTime() + 30_000),
    );
    domain.submitApprovalAnswer(
      {
        cardId: answersNeeded.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "q_choice", value: "opt_a" }],
      },
      ctx,
      new Date(now.getTime() + 31_000),
    );
    // agent cancel while editing hides unread card from dashboard, preserves submitted answer, chat keeps records
    const editing = domain.startApprovalEdit(
      { cardId: answersNeeded.cardId, expectedRevision: 1 },
      ctx,
      new Date(now.getTime() + 32_000),
    );
    expect(editing.editSession).toBeTruthy();
    const cancelResp = domain.cancelApprovalCardByAgent(
      project.id,
      { cardId: answersNeeded.cardId, reason: "改主意" },
      agent,
      new Date(now.getTime() + 33_000),
    );
    expect(cancelResp.status).toBe("canceled");
    expect(cancelResp.hiddenFromDashboard).toBe(true);
    dash = domain.getApprovalDashboard({ projectId: project.id }, ctx);
    expect(dash.nonBlocking.some((c) => c.id === answersNeeded.cardId)).toBe(false);
    const detail = domain.getApprovalCardDetail({ cardId: answersNeeded.cardId }, ctx);
    expect(detail.revisions).toHaveLength(1);
    expect(detail.editSession).toBeNull();
  });

  it("interrupts waiting blocking card only for a new human message to the same waiting run", async () => {
    const agent = agentCtx();
    const created = domain.createApprovalCard(
      project.id,
      { kind: "blocking", title: "等待会被打断", questions: [questions[0]!] },
      agent,
    );
    // delivery claimed by waiting run
    const waiting = domain.awaitApprovalCard(
      project.id,
      { cardId: created.cardId, waitMs: 1000 },
      agent,
    );
    // unrelated project-level message in foreign DM must not interrupt
    sendMessage(
      dm.id,
      { senderKind: "human", senderId: ids.creator, body: "同一 run 新消息" },
      ctx,
    );
    // Note: sendMessage routes to active run in DM, which should interrupt the waiting card.
    const outcome = await waiting;
    expect(outcome.waiting).toBe(false);
    expect(outcome.outcome?.resolution).toBe("interrupted");
    expect(outcome.outcome?.interruptedReason).toBeTruthy();
    const dash = domain.getApprovalDashboard({ projectId: project.id }, ctx);
    expect(dash.blocking.some((c) => c.id === created.cardId)).toBe(false);
  });
});

describe("approval delivery recovery, ordering, retry and stop respect", () => {
  it("carries a nonblocking answer submitted during work to the next run", () => {
    const thread = createThread({ parentChatId: dm.id, body: "下一轮审批" }, ctx);
    const agent = agentCtx(thread.chat.id, alpha.id);
    const runId = agent.agent!.runId;
    const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get()!;
    if (run.status === "queued") {
      transitionAgentRun(
        runId,
        "running",
        {
          configSnapshot: {
            provider: "test",
            model: "model",
            thinking: "off",
            tools: ["read"],
            extensions: [],
            sessionId: run.sessionId,
            sessionFile: "/tmp/approval-test.jsonl",
            cwd: "/tmp",
            sdkVersion: "test",
            profile: {
              id: alpha.id,
              name: alpha.name,
              persona: alpha.persona,
              harness: "pi",
              updatedAt: alpha.updatedAt,
            },
          },
        },
        ctx,
      );
    }
    const card = domain.createApprovalCard(
      project.id,
      {
        kind: "answer_needed",
        title: "下一轮答复",
        questions: [questions[0]!],
      },
      agent,
    );
    const detail = domain.submitApprovalAnswer(
      {
        cardId: card.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "q_choice", value: "opt_a" }],
      },
      ctx,
    );
    const answerId = detail.revisions[0]!.messageId!;
    expect(pendingRunInputs(runId, ctx).map((item) => item.messageId)).not.toContain(answerId);
    completeAgentRun(runId, "本轮完成", "stop", ctx);
    const next = queuedRunWork().find((work) => work.run.instanceId === agent.agent!.instanceId)!;
    expect(next.run.id).not.toBe(runId);
    expect(pendingRunInputs(next.run.id, ctx).map((item) => item.messageId)).toContain(answerId);
    expect(firstPendingRunInput(next.run.id, ctx)).toBeDefined();
    expect(
      db.select().from(agentRunInput).where(eq(agentRunInput.messageId, answerId)).all(),
    ).toHaveLength(1);
  });

  it("resumes a blocking answer after restart by explicit input without duplicate wake", async () => {
    const restartChat = createDirectChat(project.id, beta.id, ctx).chat;
    const first = agentCtx(restartChat.id, beta.id);
    const created = domain.createApprovalCard(
      project.id,
      { kind: "blocking", title: "重启续答", questions: [questions[0]!] },
      first,
    );
    // simulate host restart: original run dies, card remains
    transitionAgentRun(first.agent!.runId, "interrupted", { stopReason: "interrupted" }, ctx);
    const now = new Date();
    const detail = domain.submitApprovalAnswer(
      {
        cardId: created.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "q_choice", value: "opt_a" }],
      },
      ctx,
      now,
    );
    expect(detail.status).toBe("answered");
    const answerMessageId = detail.revisions[0]!.messageId!;
    const delivery = db
      .select()
      .from(approvalDelivery)
      .where(
        and(
          eq(approvalDelivery.cardId, created.cardId),
          eq(approvalDelivery.kind, "blocking_outcome"),
        ),
      )
      .get()!;
    expect(delivery.state).toBe("bound");
    expect(delivery.runId).toBeTruthy();
    const inputs = () =>
      db.select().from(agentRunInput).where(eq(agentRunInput.messageId, answerMessageId)).all();
    expect(inputs()).toHaveLength(1);
    // rerunning delivery sweep must not duplicate the input
    domain.processApprovalDeliveries(new Date(now.getTime() + 1000));
    expect(inputs()).toHaveLength(1);
    // queued continuation run can retrieve the result idempotently even after restart
    const resumed = agentCtx(restartChat.id, beta.id);
    expect(resumed.agent!.runId).toBe(delivery.runId);
    const awaited = await domain.awaitApprovalCard(
      project.id,
      { cardId: created.cardId, waitMs: 0 },
      resumed,
    );
    expect(awaited).toMatchObject({
      waiting: false,
      outcome: { resolution: "answered", deliveredVia: "chat_input", deduplicated: true },
    });
    // input delivery is reflected once and acknowledged
    sqlite
      .prepare(
        "UPDATE agent_run_input SET disposition = 'delivered', delivered_at = ? WHERE run_id = ? AND message_id = ?",
      )
      .run(Math.floor((now.getTime() + 2000) / 1000), resumed.agent!.runId, answerMessageId);
    domain.processApprovalDeliveries(new Date(now.getTime() + 3000));
    const settled = db
      .select()
      .from(approvalDelivery)
      .where(eq(approvalDelivery.id, delivery.id))
      .get()!;
    expect(settled.state).toBe("delivered");
  });

  it("respects an explicit stop without waking, while keeping submitted answers queryable", () => {
    const stopChat = createDirectChat(project.id, beta.id, ctx).chat;
    const thread = createThread({ parentChatId: stopChat.id, body: "停止场景" }, ctx);
    const agent = agentCtx(thread.chat.id, beta.id);
    const created = domain.createApprovalCard(
      project.id,
      { kind: "blocking", title: "停止后作答", questions: [questions[0]!] },
      agent,
    );
    const answered = domain.createApprovalCard(
      project.id,
      {
        kind: "answer_needed",
        title: "已提交的答复",
        questions: [questions[0]!],
      },
      agent,
    );
    domain.submitApprovalAnswer(
      {
        cardId: answered.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "q_choice", value: "opt_a" }],
      },
      ctx,
    );
    // explicit human stop aborts the run
    const aborted = abortAgentRun(agent.agent!.runId, ctx);
    expect(aborted.status).toBe("aborted");
    const runsBefore = db
      .select()
      .from(agentRun)
      .where(eq(agentRun.chatId, thread.chat.id))
      .all().length;
    const now = new Date();
    expect(
      codeOf(() =>
        domain.submitApprovalAnswer(
          {
            cardId: created.cardId,
            expectedRevision: 0,
            answers: [{ questionId: "q_choice", value: "opt_a" }],
          },
          ctx,
          now,
        ),
      ),
    ).toBe("conflict");
    expect(domain.getApprovalCardDetail({ cardId: created.cardId }, ctx)).toMatchObject({
      status: "interrupted",
      hiddenFromDashboard: true,
    });
    domain.processApprovalDeliveries(now);
    const delivery = db
      .select()
      .from(approvalDelivery)
      .where(
        and(
          eq(approvalDelivery.cardId, created.cardId),
          eq(approvalDelivery.kind, "blocking_outcome"),
        ),
      )
      .get()!;
    expect(delivery.state).toBe("attention");
    expect(delivery.reason).toBe("agent_stopped");
    const runsAfter = db
      .select()
      .from(agentRun)
      .where(eq(agentRun.chatId, thread.chat.id))
      .all().length;
    expect(runsAfter).toBe(runsBefore);
    const stillQueryable = domain.getApprovalCardDetail({ cardId: answered.cardId }, ctx);
    expect(stillQueryable.status).toBe("archived");
    expect(stillQueryable.revisions[0]!.answers[0]).toEqual({
      questionId: "q_choice",
      value: "opt_a",
    });
  });

  it("orders correction revisions and retries transient delivery failures without duplicate input", () => {
    const orderChat = createDirectChat(project.id, beta.id, ctx).chat;
    const thread = createThread({ parentChatId: orderChat.id, body: "顺序场景" }, ctx);
    const agent = agentCtx(thread.chat.id, beta.id);
    const now = new Date("2026-12-22T14:00:00.000Z");
    const created = domain.createApprovalCard(
      project.id,
      { kind: "answer_needed", title: "按序投递", questions: [questions[0]!] },
      agent,
      now,
    );
    domain.submitApprovalAnswer(
      {
        cardId: created.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "q_choice", value: "opt_a" }],
      },
      ctx,
      new Date(now.getTime() + 100),
    );
    const del1 = db
      .select()
      .from(approvalDelivery)
      .where(and(eq(approvalDelivery.cardId, created.cardId), eq(approvalDelivery.revision, 1)))
      .get()!;
    expect(del1.state).toBe("bound");
    // simulate transient failure before first revision bound
    sqlite
      .prepare("UPDATE approval_delivery SET state = 'attention', run_id = NULL WHERE id = ?")
      .run(del1.id);
    const edit = domain.startApprovalEdit(
      { cardId: created.cardId, expectedRevision: 1 },
      ctx,
      new Date(now.getTime() + 200),
    );
    domain.submitApprovalAnswer(
      {
        cardId: created.cardId,
        expectedRevision: 1,
        editSessionId: edit.editSession!.id,
        answers: [{ questionId: "q_choice", value: "opt_b" }],
      },
      ctx,
      new Date(now.getTime() + 300),
    );
    const del2 = db
      .select()
      .from(approvalDelivery)
      .where(and(eq(approvalDelivery.cardId, created.cardId), eq(approvalDelivery.revision, 2)))
      .get()!;
    expect(del2.state).toBe("pending");
    sqlite
      .prepare("UPDATE approval_delivery SET state = 'bound', run_id = ? WHERE id = ?")
      .run(agent.agent!.runId, del1.id);
    domain.processApprovalDeliveries(new Date(now.getTime() + 2000));
    const del2After = db
      .select()
      .from(approvalDelivery)
      .where(eq(approvalDelivery.id, del2.id))
      .get()!;
    expect(del2After.state).toBe("bound");
    const finalDetail = domain.getApprovalCardDetail({ cardId: created.cardId }, ctx);
    const revMessages = finalDetail.revisions.map((r) => r.messageId);
    expect(new Set(revMessages).size).toBe(2);

    // transient failure on a fresh answer card, then retry on the scheduled attempt
    const retryThread = createThread({ parentChatId: orderChat.id, body: "重试场景" }, ctx);
    const retryAgent = agentCtx(retryThread.chat.id, beta.id);
    const retryCard = domain.createApprovalCard(
      project.id,
      { kind: "answer_needed", title: "失败重试", questions: [questions[0]!] },
      retryAgent,
      new Date(now.getTime() + 3000),
    );
    const retryDetail = domain.submitApprovalAnswer(
      {
        cardId: retryCard.cardId,
        expectedRevision: 0,
        answers: [{ questionId: "q_choice", value: "opt_a" }],
      },
      ctx,
      new Date(now.getTime() + 4000),
    );
    const retryDelivery = db
      .select()
      .from(approvalDelivery)
      .where(
        and(
          eq(approvalDelivery.cardId, retryCard.cardId),
          eq(approvalDelivery.kind, "answer_result"),
        ),
      )
      .get()!;
    expect(retryDelivery.state).toBe("bound");
    // force a transient append failure with another valid instance (chat mismatch)
    const otherInstance = db
      .select()
      .from(agentInstance)
      .all()
      .find(
        (inst: { chatId: string; projectId: string }) =>
          inst.chatId !== retryThread.chat.id && inst.projectId === project.id,
      )!;
    sqlite
      .prepare(
        "UPDATE approval_delivery SET state = 'pending', run_id = NULL, attempts = 0, target_instance_id = ? WHERE id = ?",
      )
      .run(otherInstance.id, retryDelivery.id);
    domain.processApprovalDeliveries(new Date(now.getTime() + 5000));
    const failed = db
      .select()
      .from(approvalDelivery)
      .where(eq(approvalDelivery.id, retryDelivery.id))
      .get()!;
    expect(failed.state).toBe("pending");
    expect(failed.attempts).toBe(1);
    expect(failed.nextAttemptAt!.getTime()).toBeGreaterThan(now.getTime() + 5000);
    const due = domain.nextApprovalSweepDueAt(new Date(now.getTime() + 5000));
    expect(due?.getTime()).toBeLessThanOrEqual(failed.nextAttemptAt!.getTime());
    // restore target and wait until next attempt
    sqlite
      .prepare("UPDATE approval_delivery SET target_instance_id = ? WHERE id = ?")
      .run(retryAgent.agent!.instanceId, retryDelivery.id);
    domain.processApprovalDeliveries(new Date(failed.nextAttemptAt!.getTime()));
    const retried = db
      .select()
      .from(approvalDelivery)
      .where(eq(approvalDelivery.id, retryDelivery.id))
      .get()!;
    expect(retried.state).toBe("bound");
    expect(
      db
        .select()
        .from(agentRunInput)
        .where(eq(agentRunInput.messageId, retryDetail.revisions[0]!.messageId!))
        .all(),
    ).toHaveLength(1);
  });

  it("publishes unread/capsule state consistently and updates canceled cards in place", () => {
    const readChat = createDirectChat(project.id, beta.id, ctx).chat;
    const thread = createThread({ parentChatId: readChat.id, body: "已读取消" }, ctx);
    const agent = agentCtx(thread.chat.id, beta.id);
    const now = new Date("2026-12-22T16:00:00.000Z");
    const card = domain.createApprovalCard(
      project.id,
      { kind: "answer_needed", title: "已读后取消", questions: [questions[0]!] },
      agent,
      now,
    );
    domain.markApprovalCardRead({ cardId: card.cardId }, ctx);
    domain.markApprovalCardRead({ cardId: card.cardId }, ctx);
    const canceled = domain.cancelApprovalCardByAgent(
      project.id,
      { cardId: card.cardId, reason: "已读后撤回" },
      agent,
      new Date(now.getTime() + 1000),
    );
    expect(canceled.hiddenFromDashboard).toBe(false);
    expect(canceled.status).toBe("canceled");
    const canceledDetail = domain.getApprovalCardDetail({ cardId: card.cardId }, ctx);
    expect(canceledDetail.status).toBe("canceled");
    expect(canceledDetail.canceledAt).toBeTruthy();
    expect(canceledDetail.archiveAt).toBeTruthy();
    domain.sweepApprovalCards(new Date(now.getTime() + 6 * 60 * 1000));
    const archivedDetail = domain.getApprovalCardDetail({ cardId: card.cardId }, ctx);
    expect(archivedDetail.status).toBe("archived");
    expect(archivedDetail.canceledAt).toBeTruthy();
    const window = domain.readApprovalSourceWindow({ cardId: card.cardId, limit: 10 }, ctx);
    expect(window.anchorMessageId).toBe(card.anchorMessageId);
    expect(window.window.messages.some((m) => m.id === card.anchorMessageId)).toBe(true);
  });
});
