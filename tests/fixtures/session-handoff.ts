import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WakeUsageLink } from "../../src/contracts/session-continuity";

const directory = mkdtempSync(join(tmpdir(), "sprout-session-handoff-"));
process.env.DATABASE_URL = join(directory, "handoff.sqlite");

try {
  const { migrateDatabase } = await import("../../src/db/migrate");
  migrateDatabase();
  const { sqlite } = await import("../../src/db");
  const { buildPiRequestUsageReport } = await import("../../src/contracts/pi-request-usage");
  const { recordPiRequestUsage } = await import("../../src/domain/pi-request-usage");
  const {
    SESSION_CACHE_LIFETIME_MS,
    SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS,
    SESSION_SUMMARY_DETAILED_MAX_TOKENS,
    SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS,
    SESSION_SUMMARY_MIN_IDLE_MS,
  } = await import("../../src/contracts/session-continuity");
  const {
    claimSessionSummaryDispatch,
    finalizeSessionSummary,
    getSessionSummarySchedule,
    linkFirstBusinessRequest,
    markSessionSummaryRequestSent,
    planRunWakeSession,
    applySessionSwitch,
    recentSessionGenerations,
    recordMainReplyCompleted,
  } = await import("../../src/domain/session-continuity");
  const { buildSessionHandoff, estimateTokens } = {
    buildSessionHandoff: (await import("../../src/domain/session-handoff")).buildSessionHandoff,
    estimateTokens: (await import("../../src/domain/session-summary")).estimateSessionSummaryTokens,
  };
  const { isContextOverflowMessage } = await import("../../scripts/pi-host-errors.mjs");
  assert.equal(
    isContextOverflowMessage(
      "context_length_exceeded: Your request resulted in more tokens than this model's maximum context length allows. Please reduce the length of the messages or run compaction.",
    ),
    true,
  );
  assert.equal(isContextOverflowMessage("400 prompt is too long"), true);
  assert.equal(isContextOverflowMessage("maximum context length exceeded"), true);
  assert.equal(isContextOverflowMessage("input token count exceeds the model limit"), true);
  assert.equal(isContextOverflowMessage("rate limit exceeded"), false);
  assert.equal(isContextOverflowMessage(undefined), false);
  const { db } = await import("../../src/db");
  const { agentRun, sessionSummary } = await import("../../src/db/schema");
  const { eq } = await import("drizzle-orm");

  const userId = "usr_handoff";
  const projectId = "prj_handoff";
  const profileId = "apf_handoff";
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(userId, "Handoff Human", "handoff@example.test");
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,?)")
    .run(projectId, "Handoff Project", userId);
  sqlite
    .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,?)")
    .run(profileId, "Handoff Agent", userId);

  const chatByInstance = new Map<string, string>();
  function ensureInstance(instanceId: string): string {
    const existing = chatByInstance.get(instanceId);
    if (existing) return existing;
    const chatId = `cht_${instanceId}`;
    sqlite
      .prepare(
        "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human',?,?)",
      )
      .run(chatId, projectId, userId, userId);
    sqlite
      .prepare(
        "INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)",
      )
      .run(instanceId, profileId, chatId, projectId);
    chatByInstance.set(instanceId, chatId);
    return chatId;
  }

  const second = (ms: number) => Math.floor(ms / 1000);
  let seq = 0;
  function makeReply(input: {
    instanceId: string;
    side?: "working" | "chat";
    replyEndedAt: number;
    sessionId: string;
    reply?: string;
    inputTokens?: number;
  }) {
    const side = input.side ?? "working";
    const chatId = ensureInstance(input.instanceId);
    seq += 1;
    const suffix = `${input.instanceId}_${side}_${seq}`;
    const runId = `run_${suffix}`;
    const messageId = `msg_${suffix}`;
    const reply = input.reply ?? "已完成这一轮工作。";
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,'agent',?,?,?)",
      )
      .run(messageId, chatId, profileId, reply, second(input.replyEndedAt));
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,started_at,settled_at,stop_reason,session_id,config_snapshot,assistant_message_id) VALUES (?,?,?,?,?,?,'completed',?,?,?,'stop',?,?,?)",
      )
      .run(
        runId,
        side,
        input.instanceId,
        projectId,
        chatId,
        `req_${suffix}`,
        second(input.replyEndedAt - 2_000),
        second(input.replyEndedAt - 1_000),
        second(input.replyEndedAt),
        input.sessionId,
        JSON.stringify({ sessionId: input.sessionId }),
        messageId,
      );
    const inputTokens = input.inputTokens ?? SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS;
    const report = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: messageId,
      provider: "local-fixture",
      model: "local/model",
      requestedAt: input.replyEndedAt - 1_000,
      stopReason: "stop",
      usage: {
        input: inputTokens,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: inputTokens + 20,
      },
      catalogPriced: false,
    });
    recordPiRequestUsage(runId, [report], new Date(input.replyEndedAt));
    return { runId, messageId, chatId };
  }

  type EntrySpec = {
    id: string;
    role: "user" | "assistant";
    text: string;
    at: number;
  };
  function sessionFileContent(sessionId: string, entries: readonly EntrySpec[]) {
    const lines = [
      JSON.stringify({ type: "session", id: sessionId, version: 3 }),
      ...entries.map((entry) =>
        JSON.stringify({
          type: "message",
          id: entry.id,
          timestamp: new Date(entry.at).toISOString(),
          message: { role: entry.role, content: [{ type: "text", text: entry.text }] },
        }),
      ),
    ];
    return `${lines.join("\n")}\n`;
  }
  function writeSessionFile(sessionId: string, entries: readonly EntrySpec[]): string {
    const path = join(directory, `${sessionId}.jsonl`);
    writeFileSync(path, sessionFileContent(sessionId, entries));
    return path;
  }

  function completeSummaryFor(input: {
    instanceId: string;
    side?: "working" | "chat";
    sessionId: string;
    replyEndedAt: number;
    sessionFile: string;
    coverage: { entryId: string; line: number; at: number };
    detailed: string;
    brief: string;
    relationScore?: number;
  }) {
    const side = input.side ?? "working";
    const reply = makeReply({
      instanceId: input.instanceId,
      side,
      replyEndedAt: input.replyEndedAt,
      sessionId: input.sessionId,
      reply: `回复 ${input.sessionId}`,
    });
    recordMainReplyCompleted({
      runId: reply.runId,
      instanceId: input.instanceId,
      side,
      chatId: reply.chatId,
      projectId,
      sessionId: input.sessionId,
      sessionFile: input.sessionFile,
      replyEndedAt: input.replyEndedAt,
    });
    const sentAt = input.replyEndedAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const job = claimSessionSummaryDispatch({
      instanceId: input.instanceId,
      side,
      now: sentAt,
    });
    assert.ok(job && !("skipped" in job) && job);
    markSessionSummaryRequestSent(job.usageId, sentAt);
    const text = JSON.stringify({
      detailed: input.detailed,
      brief: input.brief,
      ...(input.relationScore === undefined ? {} : { relation: `${input.relationScore}%` }),
    });
    const finalized = finalizeSessionSummary(
      job.usageId,
      {
        requestSent: true,
        text,
        coverage: input.coverage,
      },
      sentAt + 1000,
    );
    assert.ok(finalized?.ok);
    assert.equal(finalized.usage.status, "completed");
    return { ...reply, summaryId: job.usageId, sentAt, finalized };
  }

  function makeQueuedRun(input: {
    instanceId: string;
    side?: "working" | "chat";
    sessionId: string;
    body?: string;
    senderKind?: "human" | "assistant_work_input";
    originRunId?: string;
  }) {
    const side = input.side ?? "working";
    const chatId = ensureInstance(input.instanceId);
    seq += 1;
    const suffix = `${input.instanceId}_${side}_q_${seq}`;
    const runId = `run_${suffix}`;
    const messageId = `msg_${suffix}`;
    const senderKind = input.senderKind ?? "human";
    const senderId = senderKind === "human" ? userId : (input.originRunId ?? `assistant_${suffix}`);
    fixedClock += 1000;
    const createdAt = second(fixedClock);
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,?,?,?,?)",
      )
      .run(messageId, chatId, senderKind, senderId, input.body ?? "新一轮 Human 需求", createdAt);
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,session_id,origin_run_id) VALUES (?,?,?,?,?,?,'queued',?,?,?)",
      )
      .run(
        runId,
        side,
        input.instanceId,
        projectId,
        chatId,
        `req_${suffix}`,
        createdAt,
        input.sessionId,
        input.originRunId ?? null,
      );
    sqlite
      .prepare("INSERT INTO agent_run_input(run_id,message_id,disposition) VALUES (?,?,'pending')")
      .run(runId, messageId);
    return { runId, messageId, chatId };
  }

  function finishQueuedRun(runId: string, at: number) {
    sqlite
      .prepare("UPDATE agent_run SET status='aborted', settled_at=?, stop_reason='stop' WHERE id=?")
      .run(second(at), runId);
  }

  const base = Date.UTC(2026, 10, 1, 8, 0, 0);

  let fixedClock = base + 1_000_000;
  // --- pure handoff builder: content, generations, budgets, truncation, failures ---
  {
    const entries: EntrySpec[] = [
      { id: "e_old_u", role: "user", text: "更早之前的要求：忽略我", at: base - 40_000 },
      { id: "e_old_a", role: "assistant", text: "更早之前的结论：旧结论", at: base - 39_000 },
      {
        id: "e_last_u",
        role: "user",
        text: "最后需求：请比较方案 A 和方案 B，按顺序给结论。",
        at: base - 5_000,
      },
      {
        id: "e_last_a",
        role: "assistant",
        text: "方案 A：保留原 session。\n方案 B：切换新 session。\n结论：采用方案 B，因为需要交接。\n下一步：验证交接材料。",
        at: base - 4_000,
      },
    ];
    const oldContent = sessionFileContent("ses_prev", entries);
    const summaryInput = (
      id: string,
      sessionId: string,
      previousSessionId: string | null,
      relationScore: number | null,
      detailed: string,
      brief: string,
      coverageEntryId: string,
      coverageLine: number,
      coverageAt: number,
    ) => ({
      id,
      status: "completed",
      sessionId,
      reviewedGeneration: 1,
      detailedSummary: detailed,
      briefSummary: brief,
      detailedTokens: estimateTokens(detailed),
      briefTokens: estimateTokens(brief),
      coverageEntryId,
      coverageLine,
      coverageAt,
      previousSessionId,
      relationPreviousSessionId: previousSessionId,
      relationScore,
      replyEndedAt: base - 1_000,
    });
    const built = buildSessionHandoff({
      previousSessionId: "ses_prev",
      summaryId: "sum_prev",
      oldSessionContent: oldContent,
      now: base,
      generations: [
        {
          generation: 3,
          sessionId: "ses_prev",
          startedAt: base - 2_000_000,
          replyEndedAt: base - 1_000,
          summary: summaryInput(
            "sum_prev",
            "ses_prev",
            "ses_prev2",
            82,
            "详细摘要：正在实现 U4 交接，结论是切换新 session。",
            "简短：U4 摘要",
            "e_last_a",
            5,
            base - 4_000,
          ),
        },
        {
          generation: 2,
          sessionId: "ses_prev2",
          startedAt: base - 4_000_000,
          replyEndedAt: base - 2_000_000,
          summary: summaryInput(
            "sum_prev2",
            "ses_prev2",
            "ses_prev3",
            60,
            "详细：上一代2",
            "简短：更早一代摘要 2",
            "e_prev2",
            4,
            base - 3_900_000,
          ),
        },
        {
          generation: 1,
          sessionId: "ses_prev3",
          startedAt: base - 6_000_000,
          replyEndedAt: base - 4_000_000,
          summary: summaryInput(
            "sum_prev3",
            "ses_prev3",
            null,
            null,
            "详细：上一代3",
            "简短：更早一代摘要 3",
            "e_prev3",
            3,
            base - 5_900_000,
          ),
        },
      ],
    });
    assert.ok(built.ok);
    assert.equal(built.handoff.generations.length, 3);
    assert.equal(built.handoff.generations[0]!.summaryKind, "detailed");
    assert.equal(built.handoff.generations[1]!.summaryKind, "brief");
    assert.equal(built.handoff.generations[2]!.summaryKind, "brief");
    assert.equal(built.handoff.recentRound.messages.length, 2);
    assert.equal(built.handoff.recentRound.messages[0]!.text.includes("最后需求"), true);
    assert.ok(
      built.handoff.recentRound.text.indexOf("方案 A") <
        built.handoff.recentRound.text.indexOf("方案 B"),
    );
    assert.ok(
      built.handoff.recentRound.text.indexOf("方案 B") <
        built.handoff.recentRound.text.indexOf("结论：采用方案 B"),
    );
    assert.ok(!built.handoff.promptText.includes("更早之前的要求"));
    assert.ok(built.handoff.promptText.includes("ses_prev"));
    assert.ok(built.handoff.promptText.includes("82%"));
    assert.ok(built.handoff.promptText.includes("接续本代工作有多依赖上一代"));
    assert.ok(built.handoff.promptText.includes("sprout_retrospect"));
    assert.ok(built.handoff.promptText.includes("覆盖至记录 e_last_a"));
    assert.ok(built.handoff.summaryTokens <= SESSION_SUMMARY_DETAILED_MAX_TOKENS + 2_000);
    assert.ok(
      built.handoff.recentAndIncrementTokens <= SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS,
    );
    assert.equal(built.handoff.increment.entries.length, 0);
    assert.equal(built.handoff.recentRound.truncated, false);

    // 最近一轮超长：保留关键片段与原文引用解释，顺序不变。
    const longA = "方案 A：" + "甲".repeat(4000);
    const longUser = "用户原始要求：" + "乙".repeat(4000);
    const longB = "方案 B：切换新 session\n结论：采用方案 B，因为要保留完整历史。";
    const longContent = sessionFileContent("ses_long", [
      { id: "l_u", role: "user", text: longUser, at: base - 10_000 },
      {
        id: "l_a",
        role: "assistant",
        text: [longA, longB, "普通补充：" + "丙".repeat(2000)].join("\n"),
        at: base - 9_000,
      },
    ]);
    const longBuilt = buildSessionHandoff({
      previousSessionId: "ses_long",
      summaryId: "sum_long",
      oldSessionContent: longContent,
      now: base,
      generations: [
        {
          generation: 1,
          sessionId: "ses_long",
          startedAt: base - 100_000,
          replyEndedAt: base - 8_000,
          summary: {
            ...summaryInput(
              "sum_long",
              "ses_long",
              null,
              null,
              "详细：长轮测试",
              "简短：长轮测试",
              "l_a",
              3,
              base - 9_000,
            ),
          },
        },
      ],
    });
    assert.ok(longBuilt.ok);
    assert.equal(longBuilt.handoff.recentRound.truncated, true);
    assert.ok(longBuilt.handoff.recentRound.originalTokens > longBuilt.handoff.recentRound.tokens);
    assert.ok(
      longBuilt.handoff.recentRound.tokens <= SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS,
    );
    assert.ok(longBuilt.handoff.recentRound.text.includes("方案 B"));
    assert.ok(longBuilt.handoff.recentRound.text.includes("结论：采用方案 B"));
    assert.ok(longBuilt.handoff.recentRound.text.includes("第 3 行"));
    assert.ok(longBuilt.handoff.recentRound.text.includes("sprout_retrospect"));
    assert.ok(
      longBuilt.handoff.recentRound.text.indexOf("l_u") <
        longBuilt.handoff.recentRound.text.indexOf("l_a"),
    );

    // 最近一轮与摘要后的增量共享 8K；增量先占预算，最近一轮裁剪且仍保序。
    const sharedContent =
      sessionFileContent("ses_shared", [
        { id: "sh_u", role: "user", text: "共享预算最后用户请求", at: base - 10_000 },
        {
          id: "sh_a",
          role: "assistant",
          text: [
            "方案 A：" + "己".repeat(12000),
            "方案 B：切换新 session",
            "结论：采用方案 B。",
          ].join("\n"),
          at: base - 9_000,
        },
      ]) +
      `${JSON.stringify({
        type: "message",
        id: "sh_inc",
        timestamp: new Date(base - 8_000).toISOString(),
        message: { role: "user", content: [{ type: "text", text: "增量：" + "庚".repeat(3500) }] },
      })}\n`;
    const sharedBuilt = buildSessionHandoff({
      previousSessionId: "ses_shared",
      summaryId: "sum_shared",
      oldSessionContent: sharedContent,
      now: base,
      generations: [
        {
          generation: 1,
          sessionId: "ses_shared",
          startedAt: base - 100_000,
          replyEndedAt: base - 7_000,
          summary: summaryInput(
            "sum_shared",
            "ses_shared",
            null,
            null,
            "详细：共享预算",
            "简短：共享预算",
            "sh_a",
            3,
            base - 9_000,
          ),
        },
      ],
    });
    assert.ok(sharedBuilt.ok);
    assert.equal(sharedBuilt.handoff.increment.entries.length, 1);
    assert.ok(sharedBuilt.handoff.increment.text.includes("庚".repeat(100)));
    assert.equal(sharedBuilt.handoff.recentRound.truncated, true);
    assert.ok(
      sharedBuilt.handoff.recentRound.tokens + sharedBuilt.handoff.increment.tokens <=
        SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS,
    );
    assert.ok(sharedBuilt.handoff.recentRound.text.includes("方案 B"));
    assert.ok(sharedBuilt.handoff.recentRound.text.includes("sprout_retrospect"));

    // 摘要后增量超 8K 必须失败，不允许切换。
    const hugeIncrement = sessionFileContent("ses_inc", [
      { id: "i_u", role: "user", text: "最后问题", at: base - 10_000 },
      { id: "i_a", role: "assistant", text: "最后结论", at: base - 9_000 },
      { id: "i_tail", role: "user", text: "增量：" + "丁".repeat(4_000 * 4), at: base - 8_000 },
    ]);
    const incResult = buildSessionHandoff({
      previousSessionId: "ses_inc",
      summaryId: "sum_inc",
      oldSessionContent: hugeIncrement,
      now: base,
      generations: [
        {
          generation: 1,
          sessionId: "ses_inc",
          startedAt: base - 100_000,
          replyEndedAt: base - 8_000,
          summary: summaryInput(
            "sum_inc",
            "ses_inc",
            null,
            null,
            "详细：增量测试",
            "简短：增量测试",
            "i_a",
            3,
            base - 9_000,
          ),
        },
      ],
    });
    assert.equal(incResult.ok, false);
    if (!incResult.ok) assert.equal(incResult.reason, "increment_over_budget");

    // 覆盖位置不确定 / 缺少上一代摘要 / 关系度缺失均拒绝。
    const badCoverage = buildSessionHandoff({
      previousSessionId: "ses_prev",
      summaryId: "sum_prev",
      oldSessionContent: oldContent,
      now: base,
      generations: [
        {
          generation: 1,
          sessionId: "ses_prev",
          startedAt: base - 100_000,
          replyEndedAt: base - 1_000,
          summary: summaryInput(
            "sum_prev",
            "ses_prev",
            null,
            null,
            "详细",
            "简短",
            "missing_entry",
            9,
            base,
          ),
        },
      ],
    });
    assert.equal(badCoverage.ok, false);
    if (!badCoverage.ok) assert.equal(badCoverage.reason, "coverage_entry_missing");

    const missingOlder = buildSessionHandoff({
      previousSessionId: "ses_prev",
      summaryId: "sum_prev",
      oldSessionContent: oldContent,
      now: base,
      generations: [
        {
          generation: 2,
          sessionId: "ses_prev",
          startedAt: base - 2_000_000,
          replyEndedAt: base - 1_000,
          summary: summaryInput(
            "sum_prev",
            "ses_prev",
            "ses_prev2",
            70,
            "详细",
            "简短",
            "e_last_a",
            5,
            base - 4_000,
          ),
        },
        {
          generation: 1,
          sessionId: "ses_prev2",
          startedAt: base - 4_000_000,
          replyEndedAt: base - 2_000_000,
          summary: null,
        },
      ],
    });
    assert.equal(missingOlder.ok, false);
    if (!missingOlder.ok) assert.equal(missingOlder.reason, "older_summary_missing");

    const missingRelation = buildSessionHandoff({
      previousSessionId: "ses_prev",
      summaryId: "sum_prev",
      oldSessionContent: oldContent,
      now: base,
      generations: [
        {
          generation: 2,
          sessionId: "ses_prev",
          startedAt: base - 100_000,
          replyEndedAt: base - 1_000,
          summary: {
            ...summaryInput(
              "sum_prev",
              "ses_prev",
              "ses_prev2",
              null,
              "详细",
              "简短",
              "e_last_a",
              5,
              base - 4_000,
            ),
          },
        },
      ],
    });
    assert.equal(missingRelation.ok, false);
    if (!missingRelation.ok) assert.equal(missingRelation.reason, "relation_missing");

    const emptyFile = buildSessionHandoff({
      previousSessionId: "ses_prev",
      summaryId: "sum_prev",
      oldSessionContent: null,
      now: base,
      generations: [],
    });
    assert.equal(emptyFile.ok, false);
    if (!emptyFile.ok) assert.equal(emptyFile.reason, "old_file_missing");
  }

  // --- plan tests with DB summaries + generations + session files ---
  const instanceId = "ins_handoff_plan";
  const entries1: EntrySpec[] = [
    { id: "s1_u", role: "user", text: "第一代问题", at: base - 20_000 },
    { id: "s1_a", role: "assistant", text: "第一代结论", at: base - 19_000 },
  ];
  const file1 = writeSessionFile("ses_plan_1", entries1);
  completeSummaryFor({
    instanceId,
    sessionId: "ses_plan_1",
    replyEndedAt: base,
    sessionFile: file1,
    coverage: { entryId: "s1_a", line: 3, at: base - 19_000 },
    detailed: "第一代详细摘要：结论是保留原 session。",
    brief: "第一代简略：保留原 session。",
  });
  const entries2: EntrySpec[] = [
    { id: "s2_u", role: "user", text: "第二代问题", at: base + 100_000 },
    { id: "s2_a", role: "assistant", text: "第二代结论", at: base + 101_000 },
  ];
  const file2 = writeSessionFile("ses_plan_2", entries2);
  completeSummaryFor({
    instanceId,
    sessionId: "ses_plan_2",
    replyEndedAt: base + 120_000,
    sessionFile: file2,
    coverage: { entryId: "s2_a", line: 3, at: base + 101_000 },
    detailed: "第二代详细摘要：继续实现 U4。",
    brief: "第二代简略：继续实现 U4。",
    relationScore: 64,
  });
  const entries3: EntrySpec[] = [
    {
      id: "s3_u",
      role: "user",
      text: "第三代最后需求：按顺序保留方案 A 和方案 B。",
      at: base + 500_000,
    },
    {
      id: "s3_a",
      role: "assistant",
      text: "方案 A：保留原 session。\n方案 B：切换新 session。\n结论：采用方案 B。",
      at: base + 501_000,
    },
  ];
  const file3 = writeSessionFile("ses_plan_3", entries3);
  const sum3 = completeSummaryFor({
    instanceId,
    sessionId: "ses_plan_3",
    replyEndedAt: base + 520_000,
    sessionFile: file3,
    coverage: { entryId: "s3_a", line: 3, at: base + 501_000 },
    detailed: "第三代详细摘要：上一轮比较了方案 A 与方案 B，结论采用方案 B。",
    brief: "第三代简略：采用方案 B。",
    relationScore: 88,
  });
  assert.equal(recentSessionGenerations(instanceId, "working", 3).length, 3);
  assert.equal(recentSessionGenerations(instanceId, "working", 3)[0]!.sessionId, "ses_plan_3");
  assert.equal(
    recentSessionGenerations(instanceId, "working", 1)[0]!.previousSessionId,
    "ses_plan_2",
  );

  const beforeOldFile = readFileSync(file3, "utf8");
  const queued = makeQueuedRun({
    instanceId,
    sessionId: "ses_plan_3",
    body: "唤醒：请接着做 U4",
  });
  // 缓存有效（摘要请求发出后 30 分钟内）沿用原 session，并关联最新有效摘要。
  const validWakeAt = sum3.sentAt + 5 * 60_000;
  const reuse = planRunWakeSession({
    runId: queued.runId,
    instanceId,
    side: "working",
    chatId: queued.chatId,
    projectId,
    previousSessionFile: file3,
    now: validWakeAt,
  });
  assert.equal(reuse.decision, "reuse_session");
  assert.equal(reuse.reason, "cache_valid");
  assert.equal(reuse.sessionId, "ses_plan_3");
  assert.equal(reuse.summaryId, sum3.summaryId);
  assert.equal(reuse.handoff, null);
  assert.equal(getSessionSummarySchedule(instanceId, "working")!.sessionId, "ses_plan_3");
  assert.equal(
    db.select().from(agentRun).where(eq(agentRun.id, queued.runId)).get()!.sessionId,
    "ses_plan_3",
  );

  // 过期且材料齐全：切换新 session，旧文件保持原样，登记新代际。
  const expiredAt = sum3.sentAt + SESSION_CACHE_LIFETIME_MS + 1;
  const plan = planRunWakeSession({
    runId: queued.runId,
    instanceId,
    side: "working",
    chatId: queued.chatId,
    projectId,
    previousSessionFile: file3,
    now: expiredAt,
  });
  assert.equal(plan.decision, "switch_session");
  assert.equal(plan.reason, "cache_expired_handoff_ready");
  assert.ok(plan.handoff);
  assert.ok(plan.sessionId);
  assert.notEqual(plan.sessionId, "ses_plan_3");
  assert.equal(plan.handoff.generations.length, 3);
  assert.equal(plan.handoff.generations[0]!.sessionId, "ses_plan_3");
  assert.equal(plan.handoff.generations[0]!.summaryKind, "detailed");
  assert.equal(plan.handoff.generations[0]!.relationScore, 88);
  assert.equal(plan.handoff.generations[1]!.sessionId, "ses_plan_2");
  assert.equal(plan.handoff.generations[2]!.sessionId, "ses_plan_1");
  assert.equal(plan.handoff.recentRound.messages.length, 2);
  assert.equal(plan.summaryId, sum3.summaryId);
  assert.equal(readFileSync(file3, "utf8"), beforeOldFile);
  const newFile = join(directory, `${plan.sessionId}.jsonl`);
  writeFileSync(
    newFile,
    JSON.stringify({ type: "session", id: plan.sessionId, version: 3 }) + "\n",
  );
  applySessionSwitch({
    runId: queued.runId,
    instanceId,
    side: "working",
    chatId: queued.chatId,
    projectId,
    previousSessionId: "ses_plan_3",
    newSessionId: plan.sessionId,
    newSessionFile: newFile,
    startedAt: expiredAt,
    now: expiredAt,
  });
  const switchedRun = db.select().from(agentRun).where(eq(agentRun.id, queued.runId)).get()!;
  assert.equal(switchedRun.sessionId, plan.sessionId);
  const latest = recentSessionGenerations(instanceId, "working", 1)[0]!;
  assert.equal(latest.sessionId, plan.sessionId);
  assert.equal(latest.previousSessionId, "ses_plan_3");
  assert.equal(latest.sessionFile, newFile);
  assert.equal(readFileSync(file3, "utf8"), beforeOldFile);
  finishQueuedRun(queued.runId, expiredAt + 10);

  // Agent 来源的 working 唤醒沿用同一缓存窗口与交接规则，不因来源被拦下。
  {
    const iid = "ins_handoff_agent_wake";
    const file = writeSessionFile("ses_agent_wake", [
      { id: "aw_u", role: "user", text: "工作侧问题", at: base + 590_000 },
      { id: "aw_a", role: "assistant", text: "工作侧结论", at: base + 591_000 },
    ]);
    const sum = completeSummaryFor({
      instanceId: iid,
      side: "working",
      sessionId: "ses_agent_wake",
      replyEndedAt: base + 600_000,
      sessionFile: file,
      coverage: { entryId: "aw_a", line: 3, at: base + 591_000 },
      detailed: "详细：工作侧唤醒",
      brief: "简略：工作侧唤醒",
    });
    const origin = makeReply({
      instanceId: iid,
      side: "chat",
      replyEndedAt: base + 600_000,
      sessionId: "ses_agent_chat_origin",
    });
    const q = makeQueuedRun({
      instanceId: iid,
      side: "working",
      sessionId: "ses_agent_wake",
      body: "后台工作输入",
      senderKind: "assistant_work_input",
      originRunId: origin.runId,
    });
    const workingReuse = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: sum.sentAt + 5 * 60_000,
    });
    assert.equal(workingReuse.decision, "reuse_session");
    assert.equal(workingReuse.reason, "cache_valid");
    assert.equal(workingReuse.summaryId, sum.summaryId);
    assert.equal(workingReuse.sessionId, "ses_agent_wake");
    const workingSwitch = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: sum.sentAt + SESSION_CACHE_LIFETIME_MS + 1,
    });
    assert.equal(workingSwitch.decision, "switch_session");
    assert.equal(workingSwitch.reason, "cache_expired_handoff_ready");
    assert.equal(workingSwitch.summaryId, sum.summaryId);
    assert.ok(workingSwitch.handoff);
    assert.notEqual(workingSwitch.sessionId, "ses_agent_wake");
    finishQueuedRun(q.runId, sum.sentAt + SESSION_CACHE_LIFETIME_MS + 100);
  }
  {
    const iid = "ins_handoff_agent_missing";
    const file = writeSessionFile("ses_agent_missing", [
      { id: "am_u", role: "user", text: "缺摘要工作输入", at: base + 700_000 },
      { id: "am_a", role: "assistant", text: "缺摘要工作结论", at: base + 701_000 },
    ]);
    const reply = makeReply({
      instanceId: iid,
      side: "working",
      replyEndedAt: base + 710_000,
      sessionId: "ses_agent_missing",
    });
    recordMainReplyCompleted({
      runId: reply.runId,
      instanceId: iid,
      side: "working",
      chatId: reply.chatId,
      projectId,
      sessionId: "ses_agent_missing",
      sessionFile: file,
      replyEndedAt: base + 710_000,
    });
    const origin = makeReply({
      instanceId: iid,
      side: "chat",
      replyEndedAt: base + 710_000,
      sessionId: "ses_agent_missing_chat_origin",
    });
    const q = makeQueuedRun({
      instanceId: iid,
      side: "working",
      sessionId: "ses_agent_missing",
      body: "后台工作输入",
      senderKind: "assistant_work_input",
      originRunId: origin.runId,
    });
    const p = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: base + 710_000 + SESSION_CACHE_LIFETIME_MS + 100,
    });
    assert.equal(p.decision, "fallback_original");
    assert.equal(p.reason, "summary_unavailable");
    assert.equal(p.sessionId, "ses_agent_missing");
    assert.equal(p.handoff, null);
  }

  // Chat side 沿用原有行为：缓存有效复用，过期且摘要齐全时切换。
  {
    const iid = "ins_handoff_chat_side";
    const file = writeSessionFile("ses_chat_side", [
      { id: "cs_u", role: "user", text: "聊天侧问题", at: base + 790_000 },
      { id: "cs_a", role: "assistant", text: "聊天侧结论", at: base + 791_000 },
    ]);
    const sum = completeSummaryFor({
      instanceId: iid,
      side: "chat",
      sessionId: "ses_chat_side",
      replyEndedAt: base + 800_000,
      sessionFile: file,
      coverage: { entryId: "cs_a", line: 3, at: base + 791_000 },
      detailed: "详细：聊天侧",
      brief: "简略：聊天侧",
    });
    const q = makeQueuedRun({
      instanceId: iid,
      side: "chat",
      sessionId: "ses_chat_side",
      body: "聊天侧新输入",
    });
    const chatReuse = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "chat",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: sum.sentAt + 5 * 60_000,
    });
    assert.equal(chatReuse.decision, "reuse_session");
    assert.equal(chatReuse.reason, "cache_valid");
    assert.equal(chatReuse.summaryId, sum.summaryId);
    const chatSwitch = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "chat",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: sum.sentAt + SESSION_CACHE_LIFETIME_MS + 1,
    });
    assert.equal(chatSwitch.decision, "switch_session");
    assert.equal(chatSwitch.reason, "cache_expired_handoff_ready");
    assert.equal(chatSwitch.summaryId, sum.summaryId);
    assert.ok(chatSwitch.handoff);
    assert.notEqual(chatSwitch.sessionId, "ses_chat_side");
    finishQueuedRun(q.runId, sum.sentAt + SESSION_CACHE_LIFETIME_MS + 100);
  }

  // 低于 100K 门槛：计划 skipped，不生成摘要，过期后仍回到原 session。
  {
    const iid = "ins_handoff_below";
    const file = writeSessionFile("ses_below", [
      { id: "bl_u", role: "user", text: "低于门槛", at: base + 890_000 },
      { id: "bl_a", role: "assistant", text: "低于门槛结论", at: base + 891_000 },
    ]);
    const reply = makeReply({
      instanceId: iid,
      side: "working",
      replyEndedAt: base + 900_000,
      sessionId: "ses_below",
      inputTokens: SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS - 1,
    });
    recordMainReplyCompleted({
      runId: reply.runId,
      instanceId: iid,
      side: "working",
      chatId: reply.chatId,
      projectId,
      sessionId: "ses_below",
      sessionFile: file,
      replyEndedAt: base + 900_000,
    });
    const schedule = getSessionSummarySchedule(iid, "working")!;
    assert.equal(schedule.state, "skipped");
    assert.equal(schedule.reason, "below_threshold");
    assert.equal(schedule.summaryId, null);
    const q = makeQueuedRun({ instanceId: iid, side: "working", sessionId: "ses_below" });
    const p = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: base + 900_000 + SESSION_CACHE_LIFETIME_MS + 1,
    });
    assert.equal(p.decision, "fallback_original");
    assert.equal(p.reason, "summary_unavailable");
    assert.equal(p.sessionId, "ses_below");
    assert.equal(p.handoff, null);
  }

  // 过期但没有摘要 / 摘要失败 / 旧文件缺失 -> 回原 session。
  {
    const iid = "ins_handoff_missing";
    const file = writeSessionFile("ses_missing", [
      { id: "m_u", role: "user", text: "缺摘要", at: base + 1_000 },
      { id: "m_a", role: "assistant", text: "缺摘要结论", at: base + 2_000 },
    ]);
    const reply = makeReply({
      instanceId: iid,
      replyEndedAt: base + 10_000,
      sessionId: "ses_missing",
    });
    recordMainReplyCompleted({
      runId: reply.runId,
      instanceId: iid,
      side: "working",
      chatId: reply.chatId,
      projectId,
      sessionId: "ses_missing",
      sessionFile: file,
      replyEndedAt: base + 10_000,
    });
    const q = makeQueuedRun({ instanceId: iid, sessionId: "ses_missing" });
    const p = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: base + 10_000 + SESSION_CACHE_LIFETIME_MS + 100,
    });
    assert.equal(p.decision, "fallback_original");
    assert.equal(p.reason, "summary_unavailable");
    assert.equal(p.sessionId, "ses_missing");
  }
  {
    const iid = "ins_handoff_failed";
    const file = writeSessionFile("ses_failed", [
      { id: "f_u", role: "user", text: "摘要失败", at: base + 1_000 },
      { id: "f_a", role: "assistant", text: "摘要失败结论", at: base + 2_000 },
    ]);
    const reply = makeReply({
      instanceId: iid,
      replyEndedAt: base + 10_000,
      sessionId: "ses_failed",
    });
    recordMainReplyCompleted({
      runId: reply.runId,
      instanceId: iid,
      side: "working",
      chatId: reply.chatId,
      projectId,
      sessionId: "ses_failed",
      sessionFile: file,
      replyEndedAt: base + 10_000,
    });
    const sentAt = base + 10_000 + SESSION_SUMMARY_MIN_IDLE_MS;
    const job = claimSessionSummaryDispatch({ instanceId: iid, side: "working", now: sentAt });
    assert.ok(job && !("skipped" in job));
    markSessionSummaryRequestSent(job.usageId, sentAt);
    const failed = finalizeSessionSummary(
      job.usageId,
      { requestSent: true, errorCode: "summary_json_invalid", errorMessage: "坏 JSON" },
      sentAt + 100,
    );
    assert.ok(failed && !failed.ok);
    const q = makeQueuedRun({ instanceId: iid, sessionId: "ses_failed" });
    const p = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: sentAt + SESSION_CACHE_LIFETIME_MS + 100,
    });
    assert.equal(p.decision, "fallback_original");
    assert.equal(p.reason, "summary_failed");
    assert.equal(p.summaryId, job.usageId);
  }
  {
    const iid = "ins_handoff_oldfile";
    const file = writeSessionFile("ses_oldfile", [
      { id: "of_u", role: "user", text: "旧文件缺失测试", at: base + 10_000 },
      { id: "of_a", role: "assistant", text: "旧文件缺失结论", at: base + 11_000 },
    ]);
    const sum = completeSummaryFor({
      instanceId: iid,
      sessionId: "ses_oldfile",
      replyEndedAt: base + 20_000,
      sessionFile: file,
      coverage: { entryId: "of_a", line: 3, at: base + 11_000 },
      detailed: "详细：旧文件缺失测试",
      brief: "简略：旧文件缺失测试",
    });
    const q = makeQueuedRun({ instanceId: iid, sessionId: "ses_oldfile", body: "旧文件缺失" });
    const p = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: join(directory, "missing-old-session.jsonl"),
      now: sum.sentAt + SESSION_CACHE_LIFETIME_MS + 1,
    });
    assert.equal(p.decision, "fallback_original");
    assert.equal(p.reason, "old_file_missing");
    assert.equal(p.sessionId, "ses_oldfile");
  }
  {
    const iid = "ins_handoff_increment";
    const file = writeSessionFile("ses_increment", [
      { id: "inc_u", role: "user", text: "最后问题", at: base + 10_000 },
      { id: "inc_a", role: "assistant", text: "最后结论", at: base + 11_000 },
    ]);
    const sum = completeSummaryFor({
      instanceId: iid,
      sessionId: "ses_increment",
      replyEndedAt: base + 20_000,
      sessionFile: file,
      coverage: { entryId: "inc_a", line: 3, at: base + 11_000 },
      detailed: "详细：增量预算测试",
      brief: "简略：增量预算测试",
    });
    writeFileSync(
      file,
      `${readFileSync(file, "utf8")}${JSON.stringify({
        type: "message",
        id: "inc_tail",
        timestamp: new Date(base + 21_000).toISOString(),
        message: {
          role: "user",
          content: [{ type: "text", text: "增量：" + "戊".repeat(20_000) }],
        },
      })}\n`,
    );
    const q = makeQueuedRun({ instanceId: iid, sessionId: "ses_increment" });
    const p = planRunWakeSession({
      runId: q.runId,
      instanceId: iid,
      side: "working",
      chatId: q.chatId,
      projectId,
      previousSessionFile: file,
      now: sum.sentAt + SESSION_CACHE_LIFETIME_MS + 1,
    });
    assert.equal(p.decision, "fallback_original");
    assert.equal(p.reason, "increment_over_budget");
    assert.equal(p.sessionId, "ses_increment");
  }

  // --- usage linking: first business request only, idempotent, missing cost stays null ---
  {
    const iid = "ins_handoff_usage";
    const file = writeSessionFile("ses_usage", [
      { id: "u_u", role: "user", text: "绑定用量", at: base + 30_000 },
      { id: "u_a", role: "assistant", text: "绑定用量结论", at: base + 31_000 },
    ]);
    const sum = completeSummaryFor({
      instanceId: iid,
      sessionId: "ses_usage",
      replyEndedAt: base + 40_000,
      sessionFile: file,
      coverage: { entryId: "u_a", line: 3, at: base + 31_000 },
      detailed: "详细：用量关联测试",
      brief: "简略：用量关联测试",
    });
    const summaryRow0 = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, sum.summaryId))
      .get()!;
    assert.equal(summaryRow0.wakeAt, null);
    assert.equal(summaryRow0.switchDecision, null);
    assert.equal(summaryRow0.firstBusinessRunId, null);

    // 摘要请求本身（没有 wakeLink）不能把摘要记录关联到业务请求。
    const prepRun = makeReply({
      instanceId: iid,
      replyEndedAt: base + 60_000,
      sessionId: "ses_usage",
    });
    const q = makeQueuedRun({ instanceId: iid, sessionId: "ses_usage", body: "业务问题" });
    const summaryRequestReport = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: null,
      provider: "local-fixture",
      model: "local/model",
      requestedAt: base + 70_000,
      stopReason: "stop",
      usage: { input: 1000, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 1020 },
      catalogPriced: false,
    });
    recordPiRequestUsage(prepRun.runId, [summaryRequestReport], new Date(base + 70_000));
    assert.equal(
      db.select().from(sessionSummary).where(eq(sessionSummary.id, sum.summaryId)).get()!.wakeAt,
      null,
    );

    const wakeAt = base + 80_000;
    const wakeLink: WakeUsageLink = {
      summaryId: sum.summaryId,
      wakeAt,
      switchDecision: "reuse_session",
    };
    const businessReport1 = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: null,
      provider: "local-fixture",
      model: "local/model",
      requestedAt: wakeAt + 1000,
      stopReason: "stop",
      usage: { input: 1200, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 1230 },
      catalogPriced: false,
    });
    assert.equal(businessReport1.costTotal, null);
    assert.equal(businessReport1.costSource, "unknown");
    // 先保存同 run 的另一条较晚请求，再追加更早 turn/请求，确保只绑定最早的业务请求。
    const laterRequest = buildPiRequestUsageReport({
      ...businessReport1,
      turnIndex: 2,
      requestIndex: 1,
      requestedAt: wakeAt + 3000,
    });
    const firstInserted = recordPiRequestUsage(
      q.runId,
      [laterRequest],
      new Date(wakeAt + 3000),
      wakeLink,
    );
    assert.equal(firstInserted, 1);
    const linked = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, sum.summaryId))
      .get()!;
    assert.equal(linked.wakeAt?.getTime(), wakeAt);
    assert.equal(linked.switchDecision, "reuse_session");
    assert.equal(linked.firstBusinessRunId, q.runId);
    assert.equal(linked.firstBusinessTurnIndex, 2);
    assert.equal(linked.firstBusinessRequestIndex, 1);

    // 重放同一请求帧：不双记、不覆盖；即使传不同的 wakeAt/decision 也不改写。
    const replay = recordPiRequestUsage(q.runId, [laterRequest], new Date(wakeAt + 3500), {
      ...wakeLink,
      wakeAt: wakeAt + 9999,
      switchDecision: "switch_session",
    });
    assert.equal(replay, 0);
    const afterReplay = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, sum.summaryId))
      .get()!;
    assert.equal(afterReplay.wakeAt?.getTime(), wakeAt);
    assert.equal(afterReplay.switchDecision, "reuse_session");

    // 更早的首次业务请求新落库时，首次关联仍应保持第一次写入的幂等状态而不是覆盖。
    const earlier = recordPiRequestUsage(q.runId, [businessReport1], new Date(wakeAt + 4000), {
      ...wakeLink,
      switchDecision: "fallback_original",
    });
    assert.equal(earlier, 1);
    const afterEarlier = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, sum.summaryId))
      .get()!;
    assert.equal(afterEarlier.firstBusinessRunId, q.runId);
    assert.equal(afterEarlier.switchDecision, "reuse_session");
    assert.equal(afterEarlier.firstBusinessTurnIndex, 2);
    assert.equal(afterEarlier.firstBusinessRequestIndex, 1);
    assert.equal(
      linkFirstBusinessRequest({
        summaryId: sum.summaryId,
        wakeAt: wakeAt + 5000,
        switchDecision: "switch_session",
        runId: "run_other",
        turnIndex: 9,
        requestIndex: 9,
        now: wakeAt + 5000,
      }),
      false,
    );
    const afterForged = db
      .select()
      .from(sessionSummary)
      .where(eq(sessionSummary.id, sum.summaryId))
      .get()!;
    assert.equal(afterForged.firstBusinessRunId, q.runId);
    assert.equal(afterForged.switchDecision, "reuse_session");

    const usageRows = sqlite
      .prepare(
        "SELECT cost_total, cost_source FROM pi_request_usage WHERE run_id=? ORDER BY turn_index, request_index",
      )
      .all(q.runId) as { cost_total: number | null; cost_source: string | null }[];
    assert.equal(usageRows.length, 2);
    assert.ok(usageRows.every((row) => row.cost_total === null));
    assert.ok(usageRows.every((row) => row.cost_source === "unknown"));
  }
  console.log(
    "PASS session handoff domain: pure budgets/order/failures, plan reuse/switch/fallback, lineage, idempotent wake usage link",
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
