import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { Effect } from "effect";

const directory = mkdtempSync(join(tmpdir(), "session-handoff-host-"));
process.env.DATABASE_URL = join(directory, "host.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");
const wirePath = join(directory, "wire.jsonl");
process.env.SESSION_HANDOFF_HOST_WIRE = wirePath;

try {
  const { startRuntime, shutdownRuntime } = await import("../../src/server/runtime");
  await startRuntime();
  try {
    const { sqlite } = await import("../../src/db");
    const { createProject } = await import("../../src/domain/project");
    const { createAgentProfile, addProjectMember } = await import("../../src/domain/agent");
    const chats = await import("../../src/domain/chat");
    const runs = await import("../../src/domain/agent-run");
    const { PiSessionProcess } = await import("../../src/server/pi-host/process");
    const { executeRun } = await import("../../src/server/pi-host/run");
    const { buildPiRequestUsageReport } = await import("../../src/contracts/pi-request-usage");
    const { recordPiRequestUsage } = await import("../../src/domain/pi-request-usage");
    const { SESSION_CACHE_LIFETIME_MS, SESSION_SUMMARY_MIN_IDLE_MS } =
      await import("../../src/contracts/session-continuity");
    const {
      claimSessionSummaryDispatch,
      finalizeSessionSummary,
      markSessionSummaryRequestSent,
      recordMainReplyCompleted,
    } = await import("../../src/domain/session-continuity");

    const ctx = { userId: "host-owner", requestId: "req_session_handoff_host" };
    sqlite
      .prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
      )
      .run(ctx.userId, "Host Human", "host@session-handoff.test");
    const project = createProject({ name: "Handoff Host" }, ctx);
    const agent = createAgentProfile({ name: "Host Agent", harness: "pi", persona: "" }, ctx);
    addProjectMember(project.id, agent.id, ctx);
    const direct = chats.createDirectChat(project.id, agent.id, ctx);
    const instance = sqlite
      .prepare("SELECT id FROM agent_instance WHERE chat_id = ?")
      .get(direct.chat.id) as { id: string } | undefined;
    assert.ok(instance, "direct chat has agent instance");

    const nowMs = Date.now();
    const oldSessionId = "ses_host_old";
    const oldFile = join(directory, `${oldSessionId}.jsonl`);
    const oldContent = `${[
      { type: "session", id: oldSessionId, version: 3 },
      {
        type: "message",
        id: "host_old_u",
        timestamp: new Date(nowMs - 3 * 3600_000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "OLD_HOST_USER_SECRET" }] },
      },
      {
        type: "message",
        id: "host_old_a",
        timestamp: new Date(nowMs - 3 * 3600_000 + 1000).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "OLD_HOST_ASSISTANT_SECRET" }],
        },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`;
    writeFileSync(oldFile, oldContent);

    const replyAt = nowMs - 3 * 3600_000 + 2000;
    const oldReplyMessageId = "msg_host_old_reply";
    const oldRunId = "run_0000a001";
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,'agent',?,?,?)",
      )
      .run(
        oldReplyMessageId,
        direct.chat.id,
        agent.id,
        "old session reply",
        Math.floor(replyAt / 1000),
      );
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,started_at,settled_at,stop_reason,session_id,config_snapshot,assistant_message_id) VALUES (?,?,?,?,?,?,'completed',?,?,?,'stop',?,?,?)",
      )
      .run(
        oldRunId,
        "working",
        instance.id,
        project.id,
        direct.chat.id,
        "req_host_old",
        Math.floor((replyAt - 2000) / 1000),
        Math.floor((replyAt - 1000) / 1000),
        Math.floor(replyAt / 1000),
        oldSessionId,
        JSON.stringify({ sessionId: oldSessionId, sessionFile: oldFile }),
        oldReplyMessageId,
      );
    const oldReport = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: oldReplyMessageId,
      provider: "fixture",
      model: "local-fixture",
      requestedAt: replyAt - 1000,
      stopReason: "stop",
      usage: { input: 100_000, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100_020 },
      catalogPriced: false,
    });
    recordPiRequestUsage(oldRunId, [oldReport], new Date(replyAt));
    const { ensureSessionPointer } = await import("../../src/domain/session-pointer");
    ensureSessionPointer({
      instanceId: instance.id,
      side: "working",
      chatId: direct.chat.id,
      projectId: project.id,
      sessionId: oldSessionId,
      now: replyAt,
    });
    recordMainReplyCompleted({
      runId: oldRunId,
      instanceId: instance.id,
      side: "working",
      chatId: direct.chat.id,
      projectId: project.id,
      sessionId: oldSessionId,
      sessionFile: oldFile,
      replyEndedAt: replyAt,
    });
    const sentAt = replyAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const job = claimSessionSummaryDispatch({
      instanceId: instance.id,
      side: "working",
      now: sentAt,
    });
    assert.ok(job && !("skipped" in job) && job);
    markSessionSummaryRequestSent(job.usageId, sentAt);
    const finalized = finalizeSessionSummary(
      job.usageId,
      {
        requestSent: true,
        text: JSON.stringify({
          detailed: "HOST_HANDOFF_DETAILED_SUMMARY_SECRET：采用方案 B。",
          brief: "HOST_HANDOFF_BRIEF_SECRET",
        }),
        coverage: { entryId: "host_old_a", line: 3, at: replyAt - 1000 },
      },
      sentAt + 1000,
    );
    assert.ok(finalized?.ok);
    assert.ok(sentAt + SESSION_CACHE_LIFETIME_MS < nowMs, "cache expired for switch");

    // A delivered old input on the new run must never be re-delivered when switching sessions.
    const firstMessage = chats.sendMessage(
      direct.chat.id,
      { senderKind: "human", senderId: ctx.userId, body: "NEW_HOST_MESSAGE_ONCE" },
      ctx,
    );
    const firstWork = runs
      .queuedRunWork()
      .find((work) => work.run.chatId === direct.chat.id && work.run.side === "working");
    assert.ok(firstWork, "new human wake queued a working run");
    const oldDeliveredAt = Math.floor((nowMs - 10_000) / 1000);
    sqlite
      .prepare(
        "INSERT INTO agent_run_input(run_id,message_id,disposition,delivered_at) VALUES (?,?,'delivered',?)",
      )
      .run(firstWork.run.id, oldReplyMessageId, oldDeliveredAt);
    assert.equal(firstWork.run.sessionId, oldSessionId);

    const fakeRunner = resolve("tests/fixtures/session-handoff-host-runner.mjs");
    await Effect.runPromise(
      executeRun(firstWork, new PiSessionProcess(firstWork.run.id, fakeRunner), {
        isStopping: () => false,
      }),
    );

    const wire = (): Record<string, any>[] =>
      readFileSync(wirePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const commands = wire();
    const firstOpen = commands.find(
      (entry) => entry.kind === "command" && entry.command.type === "open",
    )!.command;
    const firstPrompt = commands.find(
      (entry) => entry.kind === "command" && entry.command.type === "prompt",
    )!.command;
    assert.notEqual(firstOpen.sessionId, oldSessionId);
    assert.ok(firstOpen.handoff, "host sends handoff only to the new session");
    assert.equal(firstOpen.handoff.previousSessionId, oldSessionId);
    assert.equal(firstOpen.handoff.summaryId, job.usageId);
    assert.ok(
      JSON.stringify(firstOpen.handoff.promptText).includes("HOST_HANDOFF_DETAILED_SUMMARY_SECRET"),
    );
    assert.ok(firstPrompt.text.includes("NEW_HOST_MESSAGE_ONCE"));
    assert.ok(!firstPrompt.text.includes("OLD_HOST_USER_SECRET"));
    assert.ok(!firstPrompt.text.includes("OLD_HOST_ASSISTANT_SECRET"));
    assert.equal(readFileSync(oldFile, "utf8"), oldContent);

    const firstRun = runs.getAgentRun(firstWork.run.id, ctx);
    assert.equal(firstRun.status, "completed");
    assert.equal(firstRun.sessionId, firstOpen.sessionId);
    const firstSnapshot = firstRun.configSnapshot!;
    assert.equal(firstSnapshot.sessionId, firstOpen.sessionId);
    assert.equal(firstSnapshot.handoff?.previousSessionId, oldSessionId);
    assert.equal(firstSnapshot.handoff?.summaryId, job.usageId);
    assert.equal(firstSnapshot.wakeUsageLink?.summaryId, job.usageId);
    assert.equal(firstSnapshot.wakeUsageLink?.switchDecision, "switch_session");
    const newSessionFile = firstSnapshot.sessionFile!;
    assert.notEqual(newSessionFile, oldFile);
    assert.ok(readFileSync(newSessionFile, "utf8").includes(firstOpen.sessionId));

    const generation = sqlite
      .prepare(
        "SELECT session_id, previous_session_id, session_file FROM agent_session_generation WHERE instance_id=? AND side='working' ORDER BY generation DESC LIMIT 1",
      )
      .get(instance.id) as {
      session_id: string;
      previous_session_id: string | null;
      session_file: string | null;
    };
    assert.equal(generation.session_id, firstOpen.sessionId);
    assert.equal(generation.previous_session_id, oldSessionId);
    assert.equal(generation.session_file, newSessionFile);

    const firstInputs = runs.listAgentRunInputs(firstWork.run.id, ctx);
    const oldInput = firstInputs.find((input) => input.messageId === oldReplyMessageId)!;
    assert.equal(oldInput.disposition, "delivered");
    assert.equal(oldInput.deliveredAt, new Date(oldDeliveredAt * 1000).toISOString());
    const newInput = firstInputs.find((input) => input.messageId === firstMessage.id)!;
    assert.equal(newInput.disposition, "delivered");
    assert.equal(
      commands.filter(
        (entry) =>
          entry.kind === "command" &&
          entry.command.type === "prompt" &&
          entry.command.messageId === firstMessage.id,
      ).length,
      1,
      "new human message delivered exactly once",
    );
    assert.equal(
      commands.filter(
        (entry) =>
          entry.kind === "command" &&
          entry.command.type === "prompt" &&
          entry.command.messageId === oldReplyMessageId,
      ).length,
      0,
      "old delivered input is never re-delivered",
    );

    const summaryRow = sqlite
      .prepare(
        "SELECT wake_at, switch_decision, first_business_run_id, first_business_turn_index, first_business_request_index FROM session_summary WHERE id=?",
      )
      .get(job.usageId) as {
      wake_at: number | null;
      switch_decision: string | null;
      first_business_run_id: string | null;
      first_business_turn_index: number | null;
      first_business_request_index: number | null;
    };
    assert.ok(summaryRow.wake_at !== null);
    assert.equal(summaryRow.switch_decision, "switch_session");
    assert.equal(summaryRow.first_business_run_id, firstWork.run.id);
    assert.equal(summaryRow.first_business_turn_index, 1);
    assert.equal(summaryRow.first_business_request_index, 1);
    const usageRows = sqlite
      .prepare(
        "SELECT turn_index, request_index, cost_total, cost_source FROM pi_request_usage WHERE run_id=? ORDER BY turn_index, request_index",
      )
      .all(firstWork.run.id) as {
      turn_index: number;
      request_index: number;
      cost_total: number | null;
      cost_source: string | null;
    }[];
    assert.equal(usageRows.length, 1, "request_usage and settled usage frames deduplicate");
    assert.equal(usageRows[0]!.cost_total, null);
    assert.equal(usageRows[0]!.cost_source, "unknown");

    // Follow-up run in the same instance inherits the new session id/file and does not switch again.
    const secondMessage = chats.sendMessage(
      direct.chat.id,
      { senderKind: "human", senderId: ctx.userId, body: "SECOND_HOST_MESSAGE" },
      ctx,
    );
    const secondWork = runs
      .queuedRunWork()
      .find((work) => work.run.chatId === direct.chat.id && work.run.side === "working");
    assert.ok(secondWork);
    assert.equal(secondWork.run.sessionId, firstOpen.sessionId);
    const wireBeforeSecond = wire().length;
    await Effect.runPromise(
      executeRun(secondWork, new PiSessionProcess(secondWork.run.id, fakeRunner), {
        isStopping: () => false,
      }),
    );
    const secondCommands = wire().slice(wireBeforeSecond);
    const secondOpen = secondCommands.find(
      (entry) => entry.kind === "command" && entry.command.type === "open",
    )!.command;
    const secondPrompt = secondCommands.find(
      (entry) => entry.kind === "command" && entry.command.type === "prompt",
    )!.command;
    assert.equal(secondOpen.sessionId, firstOpen.sessionId);
    assert.equal(secondOpen.sessionFile, newSessionFile);
    assert.equal(secondOpen.handoff, undefined, "cached reuse does not reissue handoff");
    assert.ok(secondPrompt.text.includes("SECOND_HOST_MESSAGE"));
    assert.ok(!secondPrompt.text.includes("NEW_HOST_MESSAGE_ONCE"));
    assert.ok(!secondPrompt.text.includes("OLD_HOST_USER_SECRET"));
    const secondRun = runs.getAgentRun(secondWork.run.id, ctx);
    assert.equal(secondRun.status, "completed");
    assert.equal(secondRun.sessionId, firstOpen.sessionId);
    assert.equal(
      runs
        .listAgentRunInputs(secondWork.run.id, ctx)
        .find((input) => input.messageId === secondMessage.id)?.disposition,
      "delivered",
    );
    assert.equal(readFileSync(oldFile, "utf8"), oldContent);
    assert.equal(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM agent_session_generation WHERE instance_id=? AND side='working'",
        )
        .get(instance.id)!.count,
      2,
      "follow-up run stays in the same new generation",
    );
    // Context overflow: failed run rotates the pointer to a fresh session; the next run uses it.
    const overflowMessage = chats.sendMessage(
      direct.chat.id,
      { senderKind: "human", senderId: ctx.userId, body: "CONTEXT_OVERFLOW_TRIGGER" },
      ctx,
    );
    const overflowWork = runs
      .queuedRunWork()
      .find((work) => work.run.chatId === direct.chat.id && work.run.side === "working");
    assert.ok(overflowWork);
    assert.equal(overflowWork.run.sessionId, firstOpen.sessionId);
    await Effect.runPromise(
      executeRun(overflowWork, new PiSessionProcess(overflowWork.run.id, fakeRunner), {
        isStopping: () => false,
      }),
    );
    const overflowRun = runs.getAgentRun(overflowWork.run.id, ctx);
    assert.equal(overflowRun.status, "failed");
    assert.equal(overflowRun.errorCode, "context_overflow");
    const overflowPointer = sqlite
      .prepare(
        "SELECT session_id, previous_session_id FROM agent_session_pointer WHERE instance_id=? AND side='working'",
      )
      .get(instance.id) as { session_id: string; previous_session_id: string | null };
    assert.notEqual(overflowPointer.session_id, firstOpen.sessionId);
    assert.equal(overflowPointer.previous_session_id, null);
    const overflowGeneration = sqlite
      .prepare(
        "SELECT session_id, previous_session_id, session_file FROM agent_session_generation WHERE instance_id=? AND side='working' ORDER BY generation DESC LIMIT 1",
      )
      .get(instance.id) as {
      session_id: string;
      previous_session_id: string | null;
      session_file: string | null;
    };
    assert.equal(overflowGeneration.session_id, overflowPointer.session_id);
    assert.equal(overflowGeneration.previous_session_id, null);
    assert.equal(overflowGeneration.session_file, null);
    const overflowInput = runs
      .listAgentRunInputs(overflowWork.run.id, ctx)
      .find((input) => input.messageId === overflowMessage.id)!;
    assert.equal(overflowInput.disposition, "delivered");

    const afterOverflowMessage = chats.sendMessage(
      direct.chat.id,
      { senderKind: "human", senderId: ctx.userId, body: "AFTER_OVERFLOW_MESSAGE" },
      ctx,
    );
    const afterOverflowWork = runs
      .queuedRunWork()
      .find((work) => work.run.chatId === direct.chat.id && work.run.side === "working");
    assert.ok(afterOverflowWork);
    assert.equal(afterOverflowWork.run.sessionId, overflowPointer.session_id);
    const wireBeforeAfterOverflow = wire().length;
    await Effect.runPromise(
      executeRun(afterOverflowWork, new PiSessionProcess(afterOverflowWork.run.id, fakeRunner), {
        isStopping: () => false,
      }),
    );
    const afterOverflowOpen = wire()
      .slice(wireBeforeAfterOverflow)
      .find((entry) => entry.kind === "command" && entry.command.type === "open")!.command;
    assert.equal(afterOverflowOpen.sessionId, overflowPointer.session_id);
    assert.equal(afterOverflowOpen.sessionFile, undefined);
    const afterOverflowRun = runs.getAgentRun(afterOverflowWork.run.id, ctx);
    assert.equal(afterOverflowRun.status, "completed");
    assert.equal(afterOverflowRun.sessionId, overflowPointer.session_id);
    assert.ok(
      afterOverflowRun.configSnapshot?.sessionFile,
      "new session persists its own file after the first successful turn",
    );
    assert.equal(
      runs
        .listAgentRunInputs(afterOverflowWork.run.id, ctx)
        .find((input) => input.messageId === afterOverflowMessage.id)?.disposition,
      "delivered",
    );
    const afterOverflowGeneration = sqlite
      .prepare(
        "SELECT session_id, previous_session_id, session_file FROM agent_session_generation WHERE instance_id=? AND side='working' ORDER BY generation DESC LIMIT 1",
      )
      .get(instance.id) as {
      session_id: string;
      previous_session_id: string | null;
      session_file: string | null;
    };
    assert.equal(afterOverflowGeneration.session_id, overflowPointer.session_id);
    assert.equal(afterOverflowGeneration.previous_session_id, null);
    assert.equal(
      afterOverflowGeneration.session_file,
      afterOverflowRun.configSnapshot?.sessionFile,
    );

    console.log(
      "PASS session handoff host: switch snapshot, lineage, delivery, usage link, follow-up reuse",
    );
  } finally {
    await shutdownRuntime("session-handoff-host-test");
  }
  const { sqlite } = await import("../../src/db");
  sqlite.close();
  console.log("session handoff host integration PASS");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
