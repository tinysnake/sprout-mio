import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "sprout-chat-command-"));
console.log("PASS fixture.start");

const { migrateDatabase } = await import("../../src/db/migrate");
migrateDatabase();
const { db, sqlite } = await import("../../src/db");
const { buildPiRequestUsageReport } = await import("../../src/contracts/pi-request-usage");
const { recordPiRequestUsage } = await import("../../src/domain/pi-request-usage");
const { createProject } = await import("../../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../../src/domain/agent");
const { createDirectChat, sendMessage, listMessages, listMessageWindow, listChats, getChat } =
  await import("../../src/domain/chat");
const { readChat } = await import("../../src/domain/thread");
const { newId, ID_PREFIXES } = await import("../../src/contracts/ids");
const {
  startChatCommand,
  getChatCommandState,
  listRunnableManualCompressTargets,
  recoverChatCommandOperations,
} = await import("../../src/domain/chat-command");
const { createChatCommandScheduler } = await import("../../src/server/chat-command-scheduler");
const { readSessionPointer, consumePendingHandoff } =
  await import("../../src/domain/session-pointer");
const {
  sessionGenerationChain,
  latestValidSessionSummary,
  registerNewSessionGeneration,
  planRunWakeSession,
  recordMainReplyCompleted,
  claimSessionSummaryDispatch,
  markSessionSummaryRequestSent,
  getSessionSummarySchedule,
  finalizeSessionSummary,
} = await import("../../src/domain/session-continuity");
const { getApprovalDashboard, getApprovalCapsule } = await import("../../src/domain/approval-card");
const { agentRun, chatCommandOperation, message, sessionSummary } =
  await import("../../src/db/schema");
const { eq } = await import("drizzle-orm");

const ownerId = "usr_cmd_owner";
const outsiderId = "usr_cmd_outsider";
for (const [id, email] of [
  [ownerId, "cmd-owner@example.test"],
  [outsiderId, "cmd-outsider@example.test"],
] as const) {
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(id, id, email);
}
const ctx = { userId: ownerId, requestId: newId(ID_PREFIXES.request) };
const outsiderCtx = { userId: outsiderId, requestId: newId(ID_PREFIXES.request) };
const project = createProject({ name: "命令菜单" }, ctx);
let profileSeq = 0;
const base = Date.now() + 5_000;

function second(ms: number) {
  return Math.floor(ms / 1000);
}

type Clock = {
  now: () => Date;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
};

function createClock(start: number) {
  let now = start;
  let seq = 0;
  const timers = new Map<unknown, { at: number; fn: () => void }>();
  const clock: Clock & { advance: (ms: number) => void; set: (ms: number) => void } = {
    now: () => new Date(now),
    setTimeout: (fn, ms) => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (handle) => {
      timers.delete(handle);
    },
    setInterval: () => 0,
    clearInterval: () => {},
    set: (ms) => {
      now = ms;
    },
    advance: (ms) => {
      now += ms;
      let due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      while (due.length > 0) {
        for (const [id, timer] of due) {
          if (timers.get(id) !== timer) continue;
          timers.delete(id);
          timer.fn();
        }
        due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at);
      }
    },
  };
  return clock;
}

async function tick() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolveTick) => setTimeout(resolveTick, 0));
}

function sessionContent(sessionId: string, entryId = "entry_last") {
  const now = base - 10_000;
  const lines = [
    JSON.stringify({ type: "session", id: sessionId, version: 3 }),
    JSON.stringify({
      type: "message",
      id: "entry_user",
      timestamp: new Date(now - 1000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "请整理结论" }] },
    }),
    JSON.stringify({
      type: "message",
      id: entryId,
      timestamp: new Date(now).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "结论：方案 B" }] },
    }),
  ];
  return `${lines.join("\n")}\n`;
}

function summaryText() {
  return JSON.stringify({
    detailed: "当前进度：完成命令菜单\n下一步：验证",
    brief: "结论：保留结论\n位置：src/domain/chat-command.ts:1",
  });
}

function goodOutcome() {
  return {
    requestSent: true,
    text: summaryText(),
    coverage: { entryId: "entry_last", at: base - 10_000, line: 3 },
  };
}

function newDM(label: string) {
  profileSeq += 1;
  const profile = createAgentProfile(
    { name: `${label}-${profileSeq}`, persona: "", harness: "pi" },
    ctx,
  );
  addProjectMember(project.id, profile.id, ctx);
  const dm = createDirectChat(project.id, profile.id, ctx);
  const instanceId = dm.instance.id;
  const chatId = dm.chat.id;
  const side = "working" as const;
  let runSeq = 0;

  function insertMessage(
    id: string,
    senderKind: "human" | "agent",
    body: string,
    senderId?: string,
  ) {
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        id,
        chatId,
        senderKind,
        senderId ?? (senderKind === "human" ? ownerId : profile.id),
        body,
        second(base + runSeq),
      );
  }

  function addReplyRun(input: {
    sessionId: string;
    sessionFile?: string | null;
    at?: number;
    inputTokens?: number;
  }) {
    runSeq += 1;
    const at = input.at ?? base;
    const runId = newId(ID_PREFIXES.run);
    const msgId = newId(ID_PREFIXES.message);
    insertMessage(msgId, "agent", `回复 ${runSeq}`);
    const config = {
      sessionId: input.sessionId,
      sessionFile: input.sessionFile ?? null,
      cwd: directory,
      profile: {
        id: profile.id,
        name: profile.name,
        persona: profile.persona ?? "",
        harness: "pi",
        updatedAt: new Date(at).toISOString(),
      },
    };
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,started_at,settled_at,stop_reason,session_id,config_snapshot,assistant_message_id) VALUES (?,?,?,?,?,?,'completed',?,?,?,'stop',?,?,?)",
      )
      .run(
        runId,
        side,
        instanceId,
        project.id,
        chatId,
        `req_${runId}`,
        second(at - 2_000),
        second(at - 1_000),
        second(at),
        input.sessionId,
        JSON.stringify(config),
        msgId,
      );
    if (input.inputTokens !== undefined) {
      const report = buildPiRequestUsageReport({
        turnIndex: 1,
        requestIndex: 1,
        assistantMessageId: msgId,
        provider: "fixture",
        model: "fixture/model",
        requestedAt: at - 1_000,
        stopReason: "stop",
        usage: {
          input: input.inputTokens,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: input.inputTokens + 20,
        },
        catalogPriced: false,
      });
      recordPiRequestUsage(runId, [report], new Date(at));
    }
    return { runId, msgId };
  }

  function setupIdle(options: { sessionFile?: string | null; withMessage?: boolean } = {}) {
    const sessionId = `ses_${instanceId}`;
    let file = options.sessionFile;
    if (file === undefined) {
      file = join(directory, `${sessionId}.jsonl`);
      writeFileSync(file, sessionContent(sessionId));
    }
    const msgId = newId(ID_PREFIXES.message);
    insertMessage(msgId, "human", "初始需求");
    const run = addReplyRun({ sessionId, sessionFile: file });
    registerNewSessionGeneration({
      instanceId,
      side,
      chatId,
      projectId: project.id,
      sessionId,
      sessionFile: file,
      previousSessionId: null,
      startedAt: base - 60_000,
      now: base - 60_000,
    });
    // Pointer exists after the first run; canonical value is the run session.
    sqlite
      .prepare(
        "INSERT INTO agent_session_pointer(instance_id,side,chat_id,project_id,session_id,previous_session_id,pending_handoff,pending_handoff_summary_id,updated_at) VALUES (?,?,?,?,?,NULL,NULL,NULL,?) ON CONFLICT(instance_id,side) DO UPDATE SET chat_id=excluded.chat_id, project_id=excluded.project_id, session_id=excluded.session_id, previous_session_id=NULL, pending_handoff=NULL, pending_handoff_summary_id=NULL",
      )
      .run(instanceId, side, chatId, project.id, sessionId, base - 60_000);
    return { sessionId, sessionFile: file, msgId, runId: run.runId };
  }

  return {
    profile,
    instanceId,
    chatId,
    side,
    insertMessage,
    addReplyRun,
    setupIdle,
    rawRun: (runId: string) => db.select().from(agentRun).where(eq(agentRun.id, runId)).get(),
  };
}

// Executor stub keeps protocol timing controllable; one real protocol stub run follows below.
type PendingCall = {
  job: Awaited<ReturnType<typeof listRunnableManualCompressTargets>>[number]["job"];
  hooks: { onRequestSent: () => void };
  resolve: (outcome: ReturnType<typeof goodOutcome>) => void;
  reject: (error: unknown) => void;
};
function makeExecutor() {
  const calls: PendingCall[] = [];
  const execute = (
    job: PendingCall["job"],
    hooks: PendingCall["hooks"],
  ): Promise<ReturnType<typeof goodOutcome>> =>
    new Promise((resolve, reject) => {
      calls.push({ job, hooks, resolve, reject });
    });
  return { calls, execute };
}

function pass(label: string, data: Record<string, unknown> = {}) {
  console.log(`PASS ${label} ${JSON.stringify(data)}`);
}

try {
  // 1. 新 Chat 三命令禁用；低 token 手动压缩成功、幂等、等待期间禁发；首条 Run 只收到一次交接。
  {
    const dm = newDM("compress-ok");
    const empty = getChatCommandState(dm.chatId, ctx, base);
    assert.equal(empty.supported, true);
    assert.equal(empty.hasContent, false);
    assert.equal(empty.commands.compress.enabled, false);
    assert.equal(empty.commands.compress.disabledReason, "new_chat");
    assert.equal(empty.commands.new_session.enabled, false);
    assert.equal(empty.commands.clear_history.enabled, false);
    assert.throws(() =>
      startChatCommand({
        chatId: dm.chatId,
        kind: "compress",
        requestKey: "empty",
        ctx,
        now: base,
      }),
    );

    const idle = dm.setupIdle();
    const clock = createClock(base);
    const { calls, execute } = makeExecutor();
    const scheduler = createChatCommandScheduler({ clock, execute });
    scheduler.start();
    const result = startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-ok",
      ctx,
      now: base,
    });
    scheduler.stop(); // isolate this operation; we drive advance explicitly below
    // start() wired signal before stop; operation should still be runnable via a fresh scheduler.
    assert.equal(result.operation.state, "running");
    const scheduler2 = createChatCommandScheduler({ clock, execute });
    scheduler2.start();
    await tick();
    assert.equal(calls.length, 1, "低 token 无需 100K 门槛即可开始压缩");
    assert.equal(calls[0]!.job.sessionId, idle.sessionId);
    const duplicate = startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-ok",
      ctx,
      now: base,
    });
    assert.equal(duplicate.operation.id, result.operation.id, "重复 requestKey 幂等");
    assert.equal(
      db.select().from(chatCommandOperation).where(eq(chatCommandOperation.chatId, dm.chatId)).all()
        .length,
      1,
    );
    assert.throws(() =>
      startChatCommand({
        chatId: dm.chatId,
        kind: "compress",
        requestKey: "req-other",
        ctx,
        now: base,
      }),
    );
    const runningState = getChatCommandState(dm.chatId, ctx, base);
    assert.equal(runningState.commands.compress.enabled, false);
    assert.equal(runningState.commands.compress.disabledReason, "command_running");
    assert.throws(() =>
      sendMessage(dm.chatId, { senderKind: "human", senderId: ownerId, body: "压缩中发送" }, ctx),
    );
    calls[0]!.hooks.onRequestSent();
    calls[0]!.resolve(goodOutcome());
    await scheduler2.whenIdle();
    await tick();
    const finished = getChatCommandState(dm.chatId, ctx, base + 1000);
    assert.equal(finished.operation?.state, "succeeded");
    assert.ok(finished.operation?.resultSessionId);
    const pointer = readSessionPointer(dm.instanceId, dm.side)!;
    assert.equal(pointer.sessionId, finished.operation!.resultSessionId);
    assert.equal(pointer.previousSessionId, idle.sessionId);
    assert.ok(pointer.pendingHandoff, "交接持久化到 pointer");
    const opRow = db
      .select()
      .from(chatCommandOperation)
      .where(eq(chatCommandOperation.id, finished.operation!.id))
      .get()!;
    assert.equal(pointer.pendingHandoffSummaryId, opRow.summaryId);
    assert.equal(getChat(dm.chatId, ctx).historyRevision, 0, "压缩不改变 Chat 可见历史版本");
    assert.deepEqual(
      listMessages(dm.chatId, ctx).map((m) => m.body),
      ["初始需求", "回复 1"],
      "压缩保留 Chat 可见记录",
    );
    assert.ok(existsSync(idle.sessionFile!), "旧 session 文件保留");
    // 首条 Human Run 获取 pointer 的新 session（通过真实发送入口）。
    const queued = sendMessage(
      dm.chatId,
      { senderKind: "human", senderId: ownerId, body: "压缩后的新需求" },
      ctx,
    );
    const runs = db.select().from(agentRun).where(eq(agentRun.chatId, dm.chatId)).all();
    const newRun = runs.find((r: typeof agentRun.$inferSelect) => r.status === "queued")!;
    assert.ok(newRun);
    assert.equal(newRun.sessionId, pointer.sessionId);
    const plan = planRunWakeSession({
      runId: newRun.id,
      instanceId: dm.instanceId,
      side: dm.side,
      chatId: dm.chatId,
      projectId: project.id,
      humanWake: true,
      now: base + 2_000,
    });
    assert.equal(plan.decision, "switch_session");
    assert.equal(plan.consumePendingHandoff, true);
    assert.ok(plan.handoff);
    assert.equal(plan.sessionId, pointer.sessionId);
    assert.equal(
      consumePendingHandoff({
        instanceId: dm.instanceId,
        side: dm.side,
        sessionId: pointer.sessionId,
        now: base + 2_000,
      }),
      true,
    );
    assert.equal(readSessionPointer(dm.instanceId, dm.side)!.pendingHandoff, null);
    const secondPlan = planRunWakeSession({
      runId: newRun.id,
      instanceId: dm.instanceId,
      side: dm.side,
      chatId: dm.chatId,
      projectId: project.id,
      humanWake: true,
      now: base + 3_000,
    });
    assert.notEqual(secondPlan.decision, "switch_session", "交接只注入一次");
    assert.equal(
      consumePendingHandoff({
        instanceId: dm.instanceId,
        side: dm.side,
        sessionId: pointer.sessionId,
        now: base + 3_000,
      }),
      false,
    );
    void queued;
    scheduler2.stop();
    void scheduler;
    pass("compress.low-token-idempotent-send-blocked-handoff-once", {
      newSession: pointer.sessionId,
      oldSession: idle.sessionId,
    });
  }

  // 2. 2 分钟总超时：迟到成功必须丢弃，不改指针；随后可立即重试且失败也可立即重试。
  {
    const dm = newDM("compress-timeout");
    const idle = dm.setupIdle();
    const clock = createClock(base + 10_000);
    const { calls, execute } = makeExecutor();
    const scheduler = createChatCommandScheduler({ clock, execute });
    scheduler.start();
    const started = startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-timeout",
      ctx,
      now: base + 10_000,
    });
    await tick();
    assert.equal(calls.length, 1);
    // 打开/请求合计 2 分钟到点即失败（假时钟推进到 deadline）。
    clock.advance(120_001);
    await tick();
    await tick();
    const failed = getChatCommandState(dm.chatId, ctx, base + 10_000 + 120_001);
    assert.equal(failed.operation?.state, "failed");
    assert.equal(failed.operation?.errorCode, "compress_timeout");
    assert.equal(readSessionPointer(dm.instanceId, dm.side)!.sessionId, idle.sessionId);
    // 迟到成功必须丢弃，且不能变成未来自动切换可用的 completed 摘要。
    const lateSummaryId = calls[0]!.job.usageId;
    calls[0]!.resolve(goodOutcome());
    await scheduler.whenIdle();
    await tick();
    const summary = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, lateSummaryId))
      .get()!;
    assert.equal(summary.status, "failed");
    assert.equal(latestValidSessionSummary(dm.instanceId, dm.side, idle.sessionId), undefined);
    const retryState = getChatCommandState(dm.chatId, ctx, base + 150_000);
    assert.equal(retryState.commands.compress.enabled, true, "超时后按钮立即可用");
    // 立即重试，但这次摘要失败 -> failed 后再次重试可用。
    const retry = startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-retry-fail",
      ctx,
      now: base + 150_000,
    });
    await tick();
    assert.equal(calls.length, 2);
    calls[1]!.resolve({ requestSent: true, errorCode: "summary_request_failed" } as never);
    await scheduler.whenIdle();
    await tick();
    const afterFail = getChatCommandState(dm.chatId, ctx, base + 151_000);
    assert.equal(afterFail.operation?.state, "failed");
    assert.equal(afterFail.commands.compress.enabled, true);
    assert.equal(readSessionPointer(dm.instanceId, dm.side)!.sessionId, idle.sessionId);
    const retry2 = startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-retry-ok",
      ctx,
      now: base + 152_000,
    });
    await tick();
    assert.equal(calls.length, 3);
    calls[2]!.resolve(goodOutcome());
    await scheduler.whenIdle();
    await tick();
    const okState = getChatCommandState(dm.chatId, ctx, base + 153_000);
    assert.equal(okState.operation?.state, "succeeded");
    assert.ok(okState.operation?.resultSessionId);
    scheduler.stop();
    void started;
    void retry;
    void retry2;
    pass("compress.timeout-late-drop-failure-retry", {
      oldSession: idle.sessionId,
      newSession: okState.operation.resultSessionId,
    });
  }

  // 3. 闲置自动摘要 dispatched 时三个命令都禁用；摘要结束后手动压缩可执行，迟到结果不覆盖。
  {
    const dm = newDM("auto-race");
    const idle = dm.setupIdle();
    const autoReply = dm.addReplyRun({
      sessionId: idle.sessionId,
      sessionFile: idle.sessionFile,
      at: base + 1000,
      inputTokens: 150_000,
    });
    // recordMainReplyCompleted computes schedule from reply run usage.
    sqlite
      .prepare(
        "INSERT INTO agent_run_input(run_id,message_id,disposition,delivered_at) VALUES (?,?,'delivered',?)",
      )
      .run(autoReply.runId, autoReply.msgId, second(base + 1000));
    const schedule = recordMainReplyCompleted({
      runId: autoReply.runId,
      instanceId: dm.instanceId,
      side: dm.side,
      chatId: dm.chatId,
      projectId: project.id,
      sessionId: idle.sessionId,
      sessionFile: idle.sessionFile,
      replyEndedAt: base + 1000,
    });
    assert.equal(schedule.state, "scheduled");
    const due = base + 1000 + 25 * 60 * 1000;
    const claimed = claimSessionSummaryDispatch({
      instanceId: dm.instanceId,
      side: dm.side,
      now: due,
    });
    assert.ok(claimed && !("skipped" in claimed));
    const autoSummaryId = claimed.usageId;
    markSessionSummaryRequestSent(autoSummaryId, due + 1000);
    const whileAuto = getChatCommandState(dm.chatId, ctx, due + 2000);
    for (const kind of ["compress", "new_session", "clear_history"] as const) {
      assert.equal(whileAuto.commands[kind].enabled, false);
      assert.equal(whileAuto.commands[kind].disabledReason, "auto_summary_running");
      assert.throws(() =>
        startChatCommand({
          chatId: dm.chatId,
          kind,
          requestKey: `req-auto-${kind}`,
          ctx,
          now: due + 2000,
        }),
      );
    }
    const autoFailed = finalizeSessionSummary(
      autoSummaryId,
      { requestSent: true, errorCode: "summary_failed", errorMessage: "auto failed" },
      due + 2500,
    );
    assert.ok(autoFailed && !autoFailed.ok);
    const clock = createClock(due + 3000);
    const { calls, execute } = makeExecutor();
    const scheduler = createChatCommandScheduler({ clock, execute });
    scheduler.start();
    startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-race",
      ctx,
      now: due + 3000,
    });
    await tick();
    assert.equal(calls.length, 1);
    // 自动摘要迟到结果不能覆盖/完成。
    const autoLate = finalizeSessionSummary(
      autoSummaryId,
      { ...goodOutcome(), requestSent: true },
      due + 3500,
    );
    assert.equal(autoLate, null);
    calls[0]!.resolve(goodOutcome());
    await scheduler.whenIdle();
    await tick();
    const pointer = readSessionPointer(dm.instanceId, dm.side)!;
    assert.notEqual(pointer.sessionId, idle.sessionId);
    assert.equal(pointer.previousSessionId, idle.sessionId);
    const afterSchedule = getSessionSummarySchedule(dm.instanceId, dm.side)?.state;
    assert.ok(afterSchedule !== "scheduled" && afterSchedule !== "dispatched");
    const autoRow = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, autoSummaryId))
      .get()!;
    assert.equal(autoRow.status, "failed");
    scheduler.stop();
    pass("compress.auto-summary-running-disabled", {
      autoSummaryStatus: autoRow.status,
      newSession: pointer.sessionId,
    });
  }

  // 4. 服务重启恢复：running 命令标失败并丢弃摘要；持久化的 pendingHandoff 仍可被消费一次。
  {
    const dm = newDM("restart");
    const idle = dm.setupIdle();
    const clock = createClock(base + 20_000);
    const { calls, execute } = makeExecutor();
    const scheduler = createChatCommandScheduler({ clock, execute });
    scheduler.start();
    startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-restart",
      ctx,
      now: base + 20_000,
    });
    await tick();
    assert.equal(calls.length, 1);
    scheduler.stop();
    const recovered = recoverChatCommandOperations(base + 21_000);
    assert.ok(recovered >= 1);
    const state = getChatCommandState(dm.chatId, ctx, base + 21_000);
    assert.equal(state.operation?.state, "failed");
    assert.notEqual(state.operation?.state, "running");
    assert.equal(readSessionPointer(dm.instanceId, dm.side)!.sessionId, idle.sessionId);
    assert.equal(
      db.select().from(sessionSummary).where(eq(sessionSummary.id, calls[0]!.job.usageId)).get()!
        .status,
      "failed",
    );
    // 成功一次压缩后模拟重启：pendingHandoff 已持久化，新进程首条 Run 仍能注入且只消费一次。
    const clock2 = createClock(base + 30_000);
    const exec2 = makeExecutor();
    const scheduler2 = createChatCommandScheduler({ clock: clock2, execute: exec2.execute });
    scheduler2.start();
    startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-restart-ok",
      ctx,
      now: base + 30_000,
    });
    await tick();
    exec2.calls[0]!.resolve(goodOutcome());
    await scheduler2.whenIdle();
    scheduler2.stop();
    recoverChatCommandOperations(base + 31_000);
    const pointer = readSessionPointer(dm.instanceId, dm.side)!;
    assert.ok(pointer.pendingHandoff);
    assert.notEqual(pointer.sessionId, idle.sessionId);
    const msg = sendMessage(
      dm.chatId,
      { senderKind: "human", senderId: ownerId, body: "重启后的首条" },
      ctx,
    );
    const newRun = db
      .select()
      .from(agentRun)
      .where(eq(agentRun.chatId, dm.chatId))
      .all()
      .find((r: typeof agentRun.$inferSelect) => r.status === "queued")!;
    assert.ok(newRun);
    const plan = planRunWakeSession({
      runId: newRun.id,
      instanceId: dm.instanceId,
      side: dm.side,
      chatId: dm.chatId,
      projectId: project.id,
      humanWake: true,
      now: base + 32_000,
    });
    assert.equal(plan.decision, "switch_session");
    assert.equal(
      consumePendingHandoff({
        instanceId: dm.instanceId,
        side: dm.side,
        sessionId: pointer.sessionId,
        now: base + 32_000,
      }),
      true,
    );
    assert.equal(readSessionPointer(dm.instanceId, dm.side)!.pendingHandoff, null);
    void msg;
    pass("restart.recovery-and-persisted-handoff-once");
  }

  // 5. 开启新会话：重置代际链、无交接、保留聊天记录；旧摘要不回流。
  {
    const dm = newDM("new-session");
    const idle = dm.setupIdle();
    // 先做一次压缩产生旧摘要/旧交接，确认新会话会清掉并重置边界。
    const clock = createClock(base + 40_000);
    const { calls, execute } = makeExecutor();
    const scheduler = createChatCommandScheduler({ clock, execute });
    scheduler.start();
    startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-pre-new",
      ctx,
      now: base + 40_000,
    });
    await tick();
    calls[0]!.resolve(goodOutcome());
    await scheduler.whenIdle();
    scheduler.stop();
    const compressedPointer = readSessionPointer(dm.instanceId, dm.side)!;
    assert.ok(compressedPointer.previousSessionId);
    const beforeMessages = listMessages(dm.chatId, ctx).length;
    const beforeRevision = getChat(dm.chatId, ctx).historyRevision;
    const newSessionOp = startChatCommand({
      chatId: dm.chatId,
      kind: "new_session",
      requestKey: "req-new",
      ctx,
      now: base + 50_000,
    });
    assert.equal(newSessionOp.operation.state, "succeeded");
    const pointer = readSessionPointer(dm.instanceId, dm.side)!;
    assert.notEqual(pointer.sessionId, compressedPointer.sessionId);
    assert.equal(pointer.previousSessionId, null);
    assert.equal(pointer.pendingHandoff, null);
    const chain = sessionGenerationChain(dm.instanceId, dm.side, pointer.sessionId, 3);
    assert.equal(chain.length, 1, "新会话代际链从重置边界重新开始");
    assert.equal(chain[0]!.previousSessionId, null);
    assert.equal(getChat(dm.chatId, ctx).historyRevision, beforeRevision);
    assert.equal(listMessages(dm.chatId, ctx).length, beforeMessages);
    assert.equal(latestValidSessionSummary(dm.instanceId, dm.side, pointer.sessionId), undefined);
    assert.ok(existsSync(idle.sessionFile!), "旧 session 文件保留");
    const afterNewSession = getChatCommandState(dm.chatId, ctx, base + 51_000);
    assert.equal(afterNewSession.hasContent, true, "保留的 Chat 仍有可见消息");
    assert.equal(afterNewSession.commands.compress.enabled, false);
    assert.equal(afterNewSession.commands.compress.disabledReason, "empty_session");
    assert.equal(afterNewSession.commands.new_session.enabled, true);
    assert.equal(afterNewSession.commands.clear_history.enabled, true);
    assert.throws(() =>
      startChatCommand({
        chatId: dm.chatId,
        kind: "compress",
        requestKey: "req-compress-empty",
        ctx,
        now: base + 51_000,
      }),
    );
    const msg = sendMessage(
      dm.chatId,
      { senderKind: "human", senderId: ownerId, body: "新会话首条" },
      ctx,
    );
    const newRun = db
      .select()
      .from(agentRun)
      .where(eq(agentRun.chatId, dm.chatId))
      .all()
      .find((r: typeof agentRun.$inferSelect) => r.status === "queued")!;
    assert.ok(newRun);
    assert.equal(newRun.sessionId, pointer.sessionId, "下次发消息使用全新空 session");
    assert.equal(latestValidSessionSummary(dm.instanceId, dm.side, newRun.sessionId), undefined);
    void msg;
    pass("new-session.reset-lineage-keep-chat", {
      oldSession: idle.sessionId,
      newSession: pointer.sessionId,
      chainLength: chain.length,
    });
  }

  // 6. 清除所有历史：保留 Chat/文件/其它状态；所有 Chat 表面与旧代际不可见；新 session。
  {
    const dm = newDM("clear");
    const idle = dm.setupIdle();
    const extraMsg = newId(ID_PREFIXES.message);
    const extraAt = base;
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(extraMsg, dm.chatId, "human", ownerId, "将被清除的消息", second(extraAt));
    // 旧代际未投递输入：清除后绝不能复活。
    const pendingMsg = newId(ID_PREFIXES.message);
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(pendingMsg, dm.chatId, "human", ownerId, "旧未投递", second(extraAt));
    sqlite
      .prepare("INSERT INTO agent_run_input(run_id,message_id,disposition) VALUES (?,?,'pending')")
      .run(idle.runId, pendingMsg);
    // 审批卡挂在旧消息上。
    const cardId = newId(ID_PREFIXES.approvalCard);
    sqlite
      .prepare(
        "INSERT INTO approval_card(id,project_id,chat_id,anchor_message_id,author_profile_id,author_instance_id,author_run_id,kind,status,title,description,questions,created_at,updated_at,hidden_from_dashboard) VALUES (?,?,?,?,?,?,?,'blocking','waiting','旧审批卡片','',?,?,?,0)",
      )
      .run(
        cardId,
        project.id,
        dm.chatId,
        extraMsg,
        dm.profile.id,
        dm.instanceId,
        idle.runId,
        JSON.stringify([]),
        base,
        base,
      );
    const beforeDashboard = getApprovalDashboard({ projectId: project.id }, ctx, new Date(base));
    assert.ok(beforeDashboard.blocking.some((item) => item.id === cardId));
    // 旧分页游标与旧 live 增量游标（取清空前最后一条消息）
    const windowBefore = listMessageWindow(dm.chatId, ctx, { limit: 2 });
    const oldCursor = windowBefore.tailCursor;
    assert.ok(windowBefore.messages.some((m) => m.id === extraMsg));
    const oldSessionFile = idle.sessionFile!;
    assert.ok(existsSync(oldSessionFile));

    const cleared = startChatCommand({
      chatId: dm.chatId,
      kind: "clear_history",
      requestKey: "req-clear",
      ctx,
      now: base + 60_000,
    });
    assert.equal(cleared.operation.state, "succeeded");
    const after = getChatCommandState(dm.chatId, ctx, base + 60_000);
    assert.equal(after.historyRevision, 1);
    assert.equal(getChat(dm.chatId, ctx).id, dm.chatId);
    assert.ok(
      listChats(project.id, ctx).some((c) => c.id === dm.chatId),
      "侧栏 Chat 仍在",
    );
    assert.equal(readChat({ chatId: dm.chatId }, ctx).messages.length, 0, "清除后聊天区为空");
    assert.equal(listMessages(dm.chatId, ctx).length, 0);
    assert.equal(
      listMessageWindow(dm.chatId, ctx, { after: oldCursor ?? undefined }).messages.length,
      0,
    );
    assert.equal(
      listMessageWindow(dm.chatId, ctx, { before: oldCursor ?? undefined }).messages.length,
      0,
    );
    assert.throws(() => readChat({ chatId: dm.chatId, anchorMessageId: extraMsg }, ctx));
    const pointer = readSessionPointer(dm.instanceId, dm.side)!;
    assert.notEqual(pointer.sessionId, idle.sessionId);
    assert.equal(pointer.previousSessionId, null);
    assert.equal(pointer.pendingHandoff, null);
    assert.equal(sessionGenerationChain(dm.instanceId, dm.side, pointer.sessionId, 3).length, 1);
    assert.ok(existsSync(oldSessionFile), "session/摘要文件保留");
    const afterClear = getChatCommandState(dm.chatId, ctx, base + 61_000);
    assert.equal(afterClear.hasContent, false, "清除后空 session 不再有可操作内容");
    assert.equal(afterClear.commands.compress.enabled, false);
    assert.equal(afterClear.commands.compress.disabledReason, "new_chat");
    assert.equal(afterClear.commands.new_session.enabled, false);
    assert.equal(afterClear.commands.clear_history.enabled, false);
    // 旧 run 不可见、旧未投递输入不可读；再无旧消息从任何 chat 表面漏出
    const { getAgentRun, listAgentRuns, pendingRunInputs } =
      await import("../../src/domain/agent-run");
    assert.equal(listAgentRuns(dm.chatId, ctx).length, 0);
    assert.throws(() => getAgentRun(idle.runId, ctx));
    assert.throws(() => pendingRunInputs(idle.runId, ctx));
    const dashboardAfter = getApprovalDashboard(
      { projectId: project.id },
      ctx,
      new Date(base + 60_000),
    );
    assert.equal(
      dashboardAfter.blocking.some((item) => item.id === cardId),
      false,
    );
    const capsuleAfter = getApprovalCapsule(
      { projectId: project.id },
      ctx,
      new Date(base + 60_000),
    );
    assert.equal(
      capsuleAfter.items.some((item) => item.id === cardId),
      false,
    );
    // 新消息属于新历史版本并立即可见
    sendMessage(dm.chatId, { senderKind: "human", senderId: ownerId, body: "清除后的第一条" }, ctx);
    const visible = listMessages(dm.chatId, ctx);
    assert.deepEqual(
      visible.map((m) => m.body),
      ["清除后的第一条"],
    );
    assert.equal(
      db.select().from(message).where(eq(message.chatId, dm.chatId)).all().length > visible.length,
      true,
      "旧行保留但不可见",
    );
    pass("clear-history.visibility-and-state", {
      revision: after.historyRevision,
      newSession: pointer.sessionId,
    });
  }

  // 7. 权限：非成员、Agent 入口被拒；Run 活跃时三命令禁用且服务端拒绝。
  {
    const dm = newDM("auth");
    dm.setupIdle();
    assert.throws(() => getChatCommandState(dm.chatId, outsiderCtx, base));
    assert.throws(() =>
      startChatCommand({
        chatId: dm.chatId,
        kind: "clear_history",
        requestKey: "outsider",
        ctx: outsiderCtx,
        now: base,
      }),
    );
    const messageId = newId(ID_PREFIXES.message);
    dm.insertMessage(messageId, "human", "活跃运行");
    const activeRunId = newId(ID_PREFIXES.run);
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,session_id) VALUES (?,?,?,?,?,?,'queued',?,?)",
      )
      .run(
        activeRunId,
        dm.side,
        dm.instanceId,
        project.id,
        dm.chatId,
        `req_${activeRunId}`,
        second(base),
        "ses_active",
      );
    const activeState = getChatCommandState(dm.chatId, ctx, base);
    assert.equal(activeState.activeRun, true);
    for (const kind of ["compress", "new_session", "clear_history"] as const) {
      assert.equal(activeState.commands[kind].enabled, false);
      assert.equal(activeState.commands[kind].disabledReason, "active_run");
      assert.throws(() =>
        startChatCommand({ chatId: dm.chatId, kind, requestKey: `active-${kind}`, ctx, now: base }),
      );
    }
    const agentCtx = {
      userId: ownerId,
      requestId: newId(ID_PREFIXES.request),
      agent: { runId: activeRunId, instanceId: dm.instanceId, agentProfileId: dm.profile.id },
    };
    assert.throws(() => getChatCommandState(dm.chatId, agentCtx, base));
    assert.throws(() =>
      startChatCommand({
        chatId: dm.chatId,
        kind: "clear_history",
        requestKey: "agent",
        ctx: agentCtx,
        now: base,
      }),
    );
    pass("auth.member-agent-active-run");
  }

  // 8. 协作 Chat：双方共享历史，一次清空覆盖相关实例并取消失败待投递，旧摘要/消息不回流。
  {
    const left = newDM("collab-left");
    const right = newDM("collab-right");
    const leftIdle = left.setupIdle();
    const rightIdle = right.setupIdle();
    // left/right DM 已存在；构造普通协作 Chat + 参与者入口。
    const collabChatId = newId(ID_PREFIXES.chat);
    sqlite
      .prepare(
        "INSERT INTO chat(id,project_id,kind,collab_kind,title,owner_kind,owner_id,created_by) VALUES (?,?,'collab','agent','协作会话','human',?,?)",
      )
      .run(collabChatId, project.id, ownerId, ownerId);
    const participantId = () => newId(ID_PREFIXES.collabParticipant);
    for (const [side, entry] of [
      ["initiator", left],
      ["target", right],
    ] as const) {
      sqlite
        .prepare(
          "INSERT INTO collab_participant(id,collab_chat_id,project_id,side,endpoint_kind,endpoint_profile_id,entry_chat_id,created_at) VALUES (?,?,?,?, 'agent',?,?,?)",
        )
        .run(
          participantId(),
          collabChatId,
          project.id,
          side,
          entry.profile.id,
          entry.chatId,
          second(base),
        );
    }
    const collabMsg = newId(ID_PREFIXES.message);
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,'agent',?,?,?)",
      )
      .run(collabMsg, collabChatId, left.profile.id, "协作消息双侧可见", second(base));
    const deliveryId = newId(ID_PREFIXES.collabDelivery);
    sqlite
      .prepare(
        "INSERT INTO collab_delivery(id,project_id,collab_chat_id,message_id,target_side,target_entry_chat_id,target_endpoint_kind,target_profile_id,status,created_at,updated_at) VALUES (?,?,?,?,'target',?,'agent',?,'queued',?,?)",
      )
      .run(
        deliveryId,
        project.id,
        collabChatId,
        collabMsg,
        right.chatId,
        right.profile.id,
        second(base),
        second(base),
      );
    assert.ok(listMessages(collabChatId, ctx).some((m) => m.id === collabMsg));
    const { getCollabSummary } = await import("../../src/domain/collab");
    const before = getCollabSummary(project.id, collabChatId, ctx);
    assert.equal(before.deliveries.length, 1);
    const cleared = startChatCommand({
      chatId: collabChatId,
      kind: "clear_history",
      requestKey: "req-collab-clear",
      ctx,
      now: base + 70_000,
    });
    assert.equal(cleared.operation.state, "succeeded");
    assert.equal(getChat(collabChatId, ctx).historyRevision, 1);
    assert.equal(listMessages(collabChatId, ctx).length, 0);
    const after = getCollabSummary(project.id, collabChatId, ctx);
    assert.equal(after.deliveries.length, 0, "旧协作投递不复活");
    const leftPointer = readSessionPointer(left.instanceId, left.side)!;
    const rightPointer = readSessionPointer(right.instanceId, right.side)!;
    assert.notEqual(leftPointer.sessionId, leftIdle.sessionId);
    assert.notEqual(rightPointer.sessionId, rightIdle.sessionId);
    assert.equal(leftPointer.previousSessionId, null);
    assert.equal(rightPointer.previousSessionId, null);
    const delayed = sqlite
      .prepare("SELECT status FROM collab_delivery WHERE id = ?")
      .get(deliveryId) as { status: string };
    assert.equal(delayed.status, "cancelled");
    pass("collab.clear-both-sides-and-deliveries", {
      leftSession: leftPointer.sessionId,
      rightSession: rightPointer.sessionId,
    });
  }

  // 9. 真实协议桩（PiSessionProcess + SPROUT_PI_RUNNER）：低 token 压缩走真实 open/summarize 协议。
  {
    const dm = newDM("protocol-stub");
    const idle = dm.setupIdle();
    const clock = createClock(base + 80_000);
    const scheduler = createChatCommandScheduler({ clock });
    scheduler.start();
    const started = startChatCommand({
      chatId: dm.chatId,
      kind: "compress",
      requestKey: "req-protocol",
      ctx,
      now: base + 80_000,
    });
    await tick();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const state = getChatCommandState(dm.chatId, ctx, base + 81_000);
      if (state.operation?.state !== "running") break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    const done = getChatCommandState(dm.chatId, ctx, base + 81_000);
    assert.equal(
      done.operation?.state,
      "succeeded",
      `协议桩压缩应成功: ${JSON.stringify(done.operation)}`,
    );
    assert.notEqual(done.operation!.resultSessionId, idle.sessionId);
    scheduler.stop();
    pass("protocol-stub.manual-compress", {
      oldSession: idle.sessionId,
      newSession: done.operation!.resultSessionId,
    });
    void started;
  }

  console.log("PASS chat command menu fixture");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
