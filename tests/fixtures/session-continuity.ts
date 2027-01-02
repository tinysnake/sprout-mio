import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "sprout-session-continuity-"));

try {
  const { migrateDatabase } = await import("../../src/db/migrate");
  migrateDatabase();
  const { db, sqlite } = await import("../../src/db");
  const { buildPiRequestUsageReport } = await import("../../src/contracts/pi-request-usage");
  const { recordPiRequestUsage } = await import("../../src/domain/pi-request-usage");
  const {
    SESSION_CACHE_LIFETIME_MS,
    SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS,
    SESSION_SUMMARY_MIN_IDLE_MS,
    SESSION_SUMMARY_WINDOW_END_MS,
  } = await import("../../src/contracts/session-continuity");
  const {
    buildSessionSummaryInstruction,
    calculateExpectedReusableTokens,
    calculateReusableAnomaly,
    estimateSessionSummaryTokens,
    normalizeSessionSummaryOutput,
    parseSessionSummaryOutput,
    trimSummaryEntries,
  } = await import("../../src/domain/session-summary");
  const {
    cancelUnsentSessionSummaries,
    claimSessionSummaryDispatch,
    currentSessionGeneration,
    deleteSessionContinuity,
    finalizeSessionSummary,
    getSessionSummarySchedule,
    latestValidSessionSummary,
    linkFirstBusinessRequest,
    listSessionSummaries,
    markSessionSummaryRequestSent,
    recentSessionGenerations,
    recordMainReplyCompleted,
    recoverSessionContinuity,
    registerNewSessionGeneration,
    resetSessionAfterContextOverflow,
    sessionCacheWindow,
    skipSessionSummarySchedule,
  } = await import("../../src/domain/session-continuity");
  const { createSessionSummaryScheduler } =
    await import("../../src/server/session-summary-scheduler");

  const userId = "usr_continuity";
  const projectId = "prj_continuity";
  const profileId = "apf_continuity";
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(userId, "Continuity", "continuity@example.test");
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,?)")
    .run(projectId, "Continuity Project", userId);
  sqlite
    .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,?)")
    .run(profileId, "Continuity Agent", userId);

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
  const chatOf = (instanceId: string) => chatByInstance.get(instanceId)!;

  let runSeq = 0;
  const second = (ms: number) => Math.floor(ms / 1000);

  function makeReply(input: {
    instanceId: string;
    side?: "working" | "chat";
    replyEndedAt: number;
    sessionId: string;
    reply?: string;
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }): { runId: string; messageId: string; chatId: string } {
    const side = input.side ?? "working";
    const chatId = ensureInstance(input.instanceId);
    runSeq += 1;
    const suffix = `${input.instanceId}_${side}_${runSeq}`;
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
    const inputTokens = input.input ?? SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS;
    const cacheRead = input.cacheRead ?? 0;
    const cacheWrite = input.cacheWrite ?? 0;
    const uncached = Math.max(0, inputTokens - cacheRead - cacheWrite);
    const report = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: messageId,
      provider: "openrouter",
      model: "vendor/model",
      requestedAt: input.replyEndedAt - 1_000,
      stopReason: "stop",
      usage: {
        input: uncached,
        output: 20,
        cacheRead,
        cacheWrite,
        totalTokens: uncached + cacheRead + cacheWrite + 20,
      },
      catalogPriced: false,
    });
    assert.equal(report.inputTokens, uncached);
    assert.equal(report.costSource, "unknown");
    assert.equal(
      report.inputTokens! + report.cacheReadTokens! + report.cacheWriteTokens!,
      inputTokens,
    );
    recordPiRequestUsage(runId, [report], new Date(input.replyEndedAt));
    return { runId, messageId, chatId };
  }

  function scheduleReply(input: {
    instanceId: string;
    side?: "working" | "chat";
    replyEndedAt: number;
    sessionId: string;
    reply?: string;
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }) {
    const reply = makeReply(input);
    const schedule = recordMainReplyCompleted({
      runId: reply.runId,
      instanceId: input.instanceId,
      side: input.side ?? "working",
      chatId: reply.chatId,
      projectId,
      sessionId: input.sessionId,
      sessionFile: `/tmp/${input.sessionId}.jsonl`,
      replyEndedAt: input.replyEndedAt,
    });
    return { ...reply, schedule };
  }

  const validText = (options: { relation?: string } = {}) =>
    JSON.stringify({
      detailed: "当前进度：U3 实现中\n下一步：运行验证",
      brief: "结论：保留原 session\n位置：src/domain/session-continuity.ts:1",
      ...(options.relation === undefined ? {} : { relation: options.relation }),
    });

  const base = Date.UTC(2026, 9, 24, 12, 0, 0);

  // 1. 25/28/30 分钟边界、100K 门槛（含缓存输入）与压缩后本地确认跳过。
  {
    const instanceId = "ins_window";
    const replyAt = base;
    const { schedule, runId } = scheduleReply({
      instanceId,
      replyEndedAt: replyAt,
      sessionId: "ses_window",
    });
    assert.equal(schedule.state, "scheduled");
    assert.equal(schedule.dueAt.getTime(), replyAt + SESSION_SUMMARY_MIN_IDLE_MS);
    assert.equal(schedule.expiresAt.getTime(), replyAt + SESSION_SUMMARY_WINDOW_END_MS);
    assert.equal(schedule.cacheValidUntil.getTime(), replyAt + SESSION_CACHE_LIFETIME_MS);
    assert.equal(schedule.inputTokens, 100_000);
    assert.equal(
      claimSessionSummaryDispatch({
        instanceId,
        side: "working",
        now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS - 1,
      }),
      null,
    );
    // 25 分钟前不能发，25 分钟整点可以发。
    const claimed = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(claimed && !("skipped" in claimed));
    assert.equal(claimed.replyRunId, runId);
    assert.equal(claimed.side, "working");

    const below = scheduleReply({
      instanceId: "ins_below",
      replyEndedAt: replyAt,
      sessionId: "ses_below",
      input: SESSION_SUMMARY_INPUT_THRESHOLD_TOKENS - 1,
    });
    assert.equal(below.schedule.state, "skipped");
    assert.equal(below.schedule.reason, "below_threshold");

    const withCache = scheduleReply({
      instanceId: "ins_cache",
      replyEndedAt: replyAt,
      sessionId: "ses_cache",
      input: 100_000,
      cacheRead: 60_000,
      cacheWrite: 39_999,
    });
    assert.equal(withCache.schedule.state, "scheduled");
    assert.equal(withCache.schedule.inputTokens, 99_999 + 1);

    // 本地确认上下文已降到 100K 以下时跳过。
    const skippedByEstimator = scheduleReply({
      instanceId: "ins_estimate",
      replyEndedAt: replyAt,
      sessionId: "ses_estimate",
    });
    assert.equal(skippedByEstimator.schedule.state, "scheduled");
    skipSessionSummarySchedule("ins_estimate", "working", "context_below_threshold", replyAt + 1);
    assert.equal(getSessionSummarySchedule("ins_estimate", "working")?.state, "skipped");

    // 28 分钟之后不再发；错过后保持 skipped。
    const late = scheduleReply({
      instanceId: "ins_late",
      replyEndedAt: replyAt,
      sessionId: "ses_late",
    });
    assert.equal(late.schedule.state, "scheduled");
    const lateClaim = claimSessionSummaryDispatch({
      instanceId: "ins_late",
      side: "working",
      now: replyAt + SESSION_SUMMARY_WINDOW_END_MS + 1,
    });
    assert.deepEqual(lateClaim, { skipped: "missed_window" });
    assert.equal(getSessionSummarySchedule("ins_late", "working")?.state, "skipped");
    assert.equal(getSessionSummarySchedule("ins_late", "working")?.reason, "missed_window");

    // 恰在 28 分钟整点仍可发（“28 分钟之后不发”）。
    scheduleReply({
      instanceId: "ins_edge",
      replyEndedAt: replyAt,
      sessionId: "ses_edge",
    });
    const edgeClaim = claimSessionSummaryDispatch({
      instanceId: "ins_edge",
      side: "working",
      now: replyAt + SESSION_SUMMARY_WINDOW_END_MS,
    });
    assert.ok(edgeClaim && !("skipped" in edgeClaim));

    // 用户回来取消尚未发出的计划。
    const canceled = scheduleReply({
      instanceId: "ins_cancel",
      replyEndedAt: replyAt,
      sessionId: "ses_cancel",
    });
    assert.equal(
      cancelUnsentSessionSummaries({ chatId: canceled.chatId }, "human_input", replyAt + 10),
      1,
    );
    assert.equal(getSessionSummarySchedule("ins_cancel", "working")?.state, "canceled");
    assert.equal(getSessionSummarySchedule("ins_cancel", "working")?.reason, "human_input");
    assert.equal(
      claimSessionSummaryDispatch({
        instanceId: "ins_cancel",
        side: "working",
        now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS,
      }),
      null,
    );
    assert.equal(listSessionSummaries({ instanceId: "ins_cancel" }).length, 0);
  }

  // 2. 执行中不触发；等到工作交回但错过窗口则跳过。
  {
    const instanceId = "ins_busy";
    const replyAt = base + 10_000_000;
    scheduleReply({ instanceId, replyEndedAt: replyAt, sessionId: "ses_busy" });
    const chatId = chatOf(instanceId);
    const activeRunId = "run_busy_active";
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,started_at,session_id) VALUES (?,'working',?,?,?,?,'running',?,?)",
      )
      .run(
        activeRunId,
        instanceId,
        projectId,
        chatId,
        "req_busy_active",
        second(replyAt + 10_000),
        "ses_busy",
      );
    assert.equal(
      claimSessionSummaryDispatch({
        instanceId,
        side: "working",
        now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS,
      }),
      null,
    );
    sqlite
      .prepare("UPDATE agent_run SET status='interrupted', settled_at=? WHERE id=?")
      .run(second(replyAt + 20_000), activeRunId);
    assert.deepEqual(
      claimSessionSummaryDispatch({
        instanceId,
        side: "working",
        now: replyAt + SESSION_SUMMARY_WINDOW_END_MS + 1,
      }),
      { skipped: "missed_window" },
    );
  }

  // 3. 摘要输出解析、关联度百分比、无上一代不评分、缺理由/多余字段拒绝。
  {
    const noPrevious = parseSessionSummaryOutput(validText(), { previousSessionId: null });
    assert.equal(noPrevious.relationScore, null);
    assert.throws(
      () => parseSessionSummaryOutput(validText({ relation: "50%" }), { previousSessionId: null }),
      /无上一代时不评分|relation_unexpected/,
    );
    const parsed = parseSessionSummaryOutput(validText({ relation: " 72 % " }), {
      previousSessionId: "ses_prev",
    });
    assert.equal(parsed.relationScore, 72);
    for (const bad of ["72", "72% 因为技术栈相同", "120%", "high", "0.72"]) {
      assert.throws(
        () =>
          parseSessionSummaryOutput(validText({ relation: bad }), {
            previousSessionId: "ses_prev",
          }),
        /关联度|relation_invalid/,
        `应拒绝非法关联度 ${bad}`,
      );
    }
    assert.throws(
      () =>
        parseSessionSummaryOutput(
          JSON.stringify({
            detailed: "d",
            brief: "b",
            relation: "72%",
            relationReason: "主题相同",
          }),
          { previousSessionId: "ses_prev" },
        ),
      /不允许的字段|relation_reason_forbidden/,
    );
    assert.throws(
      () =>
        parseSessionSummaryOutput(JSON.stringify({ detailed: "d", brief: "b" }), {
          previousSessionId: "ses_prev",
        }),
      /缺少与上一代的关联度|relation_missing/,
    );
    assert.throws(
      () => parseSessionSummaryOutput("not json", { previousSessionId: null }),
      /合法 JSON|summary_json_invalid/,
    );
  }

  // 4. 详细 3K / 简略 1K：程序侧按完整条目裁剪，不截断；简略优先结论与引用。
  {
    const markerCoverage = { entryId: "entry_0123", at: base, line: 12 };
    const detailedLines = Array.from({ length: 5 }, (_, index) => `D${index}:${"a".repeat(2400)}`);
    const detailedParsed = parseSessionSummaryOutput(
      JSON.stringify({ detailed: detailedLines.join("\n"), brief: "结论：ok" }),
      { previousSessionId: null },
    );
    const normalized = normalizeSessionSummaryOutput(detailedParsed, markerCoverage);
    assert.equal(normalized.ok, true);
    if (normalized.ok) {
      assert.ok(normalized.detailedTokens <= 3_000);
      assert.ok(normalized.briefTokens <= 1_000);
      assert.ok(normalized.detailed.includes("覆盖至记录 entry_0123"));
      const bodyLines = normalized.detailed.split("\n").slice(0, -1);
      assert.ok(bodyLines.length > 0 && bodyLines.length < detailedLines.length);
      for (const line of bodyLines) assert.ok(detailedLines.includes(line));
    }

    const briefLines = [
      `普通记录:${"b".repeat(240)}`,
      "结论：采用新 session 交接",
      "位置：src/domain/session-continuity.ts:42",
      `普通记录2:${"c".repeat(240)}`,
      "定论：保留详细摘要",
    ];
    const briefTrimmed = trimSummaryEntries(briefLines.join("\n"), 120, "brief");
    assert.ok(briefTrimmed.includes("结论：采用新 session 交接"));
    assert.ok(briefTrimmed.includes("src/domain/session-continuity.ts:42"));
    assert.ok(briefTrimmed.includes("定论：保留详细摘要"));
    for (const line of briefTrimmed.split("\n")) assert.ok(briefLines.includes(line));

    const detailedInput = [`第一条:${"x".repeat(400)}`, "第二条：保留完整", "第三条：不应截断"];
    const detailedTrim = trimSummaryEntries(detailedInput.join("\n"), 115, "detailed");
    assert.ok(detailedTrim.includes(`第一条:${"x".repeat(400)}`));
    assert.ok(!detailedTrim.includes("第三条：不应截断"));
    for (const line of detailedTrim.split("\n")) assert.ok(detailedInput.includes(line));
    assert.ok(estimateSessionSummaryTokens(detailedTrim) <= 115);
    assert.ok(
      normalizeSessionSummaryOutput(
        parseSessionSummaryOutput(
          JSON.stringify({
            detailed: ["甲".repeat(1_200), "乙".repeat(1_200), "丙".repeat(1_200)].join("\n"),
            brief: "结论：ok",
          }),
          { previousSessionId: null },
        ),
        markerCoverage,
      ).ok,
    );
  }

  // 5. 完整成功后保留摘要；已发出失败不重试、续聊缓存从发出时间算 30 分钟；未知费用不记 0。
  {
    const instanceId = "ins_success";
    const replyAt = base + 20_000_000;
    const sentAt = replyAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const { runId, chatId, schedule } = scheduleReply({
      instanceId,
      replyEndedAt: replyAt,
      sessionId: "ses_success",
      reply: "已完成",
    });
    assert.equal(schedule.state, "scheduled");
    const job = claimSessionSummaryDispatch({ instanceId, side: "working", now: sentAt });
    assert.ok(job && !("skipped" in job));
    assert.equal(job.previousSessionId, null);
    assert.ok(job.instruction.includes("不要输出 relation 字段"));
    assert.equal(job.maxOutputTokens, 12_000);
    markSessionSummaryRequestSent(job.usageId, sentAt);
    const expected = calculateExpectedReusableTokens({
      originalInputTokens: 100_000,
      lastReplyText: "已完成",
      instruction: job.instruction,
    });
    assert.ok(expected < 100_000 && expected > 0);
    assert.equal(calculateReusableAnomaly(expected, expected - 10_000), true);
    assert.equal(calculateReusableAnomaly(expected, expected - 9_999), false);
    assert.equal(calculateReusableAnomaly(expected, null), null);
    const unknownReport = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: null,
      provider: "openrouter",
      model: "vendor/model",
      requestedAt: sentAt,
      stopReason: "stop",
      usage: {
        input: 100_000 - expected,
        output: 200,
        cacheRead: expected - 10_000,
        cacheWrite: 0,
        totalTokens: 100_000 - expected + expected - 10_000 + 200,
      },
      catalogPriced: false,
    });
    assert.equal(unknownReport.costSource, "unknown");
    assert.equal(unknownReport.costTotal, null);
    const finalized = finalizeSessionSummary(
      job.usageId,
      {
        requestSent: true,
        text: validText(),
        reports: [unknownReport],
        coverage: { entryId: "entry_success", at: replyAt, line: 3 },
      },
      sentAt + 5 * 60_000,
    );
    assert.ok(finalized?.ok);
    const usage = finalized.usage;
    assert.equal(usage.status, "completed");
    assert.equal(usage.provider, "openrouter");
    assert.equal(usage.model, "vendor/model");
    assert.equal(usage.requestedAt?.getTime(), sentAt);
    assert.equal(usage.originalInputTokens, 100_000);
    assert.equal(usage.expectedReusableTokens, expected);
    assert.equal(usage.cacheReadTokens, expected - 10_000);
    assert.equal(usage.reusableAnomaly, true);
    assert.equal(usage.costSource, "unknown");
    assert.equal(usage.costTotal, null);
    assert.notEqual(usage.costTotal, 0);
    assert.equal(usage.costInput, null);
    assert.equal(usage.coverageEntryId, "entry_success");
    assert.equal(usage.coverageLine, 3);
    assert.equal(usage.relationScore, null);
    assert.equal(usage.relationPreviousSessionId, null);
    assert.equal(usage.detailedTokens, estimateSessionSummaryTokens(usage.detailedSummary!));
    assert.equal(usage.briefTokens, estimateSessionSummaryTokens(usage.briefSummary!));
    assert.equal(usage.replyRunId, runId);
    assert.equal(usage.chatId, chatId);
    // 返回耗时不计入：发出时间 + 30 分钟，而不是完成时间 + 30 分钟。
    const cache = sessionCacheWindow(instanceId, "working");
    assert.equal(cache?.cacheValidUntil, sentAt + SESSION_CACHE_LIFETIME_MS);
    assert.ok(cache!.cacheValidUntil < sentAt + 5 * 60_000 + SESSION_CACHE_LIFETIME_MS);
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "completed");
    // 每个闲置周期最多一次。
    assert.equal(
      claimSessionSummaryDispatch({
        instanceId,
        side: "working",
        now: sentAt + 60_000,
      }),
      null,
    );
    // 首次业务请求预留字段可绑定。
    assert.equal(
      linkFirstBusinessRequest({
        summaryId: usage.id,
        wakeAt: replyAt + 60 * 60_000,
        switchDecision: "reuse_session",
        runId,
        turnIndex: 1,
        requestIndex: 1,
        now: sentAt + 60_000,
      }),
      true,
    );
    assert.equal(latestValidSessionSummary(instanceId, "working")?.id, usage.id);
  }

  // 6. 已发出后失败（超时/异常）：本轮不重试，缓存仍按发出时间续期。
  {
    const instanceId = "ins_sent_fail";
    const replyAt = base + 30_000_000;
    scheduleReply({ instanceId, replyEndedAt: replyAt, sessionId: "ses_sent_fail" });
    const sentAt = replyAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const job = claimSessionSummaryDispatch({ instanceId, side: "working", now: sentAt });
    assert.ok(job && !("skipped" in job));
    markSessionSummaryRequestSent(job.usageId, sentAt + 1_000);
    const finalized = finalizeSessionSummary(
      job.usageId,
      { requestSent: true, errorCode: "summary_timeout", errorMessage: "120s timeout" },
      sentAt + 2 * 60_000,
    );
    assert.equal(finalized?.ok, false);
    assert.equal(finalized?.usage.status, "failed");
    assert.equal(finalized?.usage.detailedSummary, null);
    assert.equal(finalized?.usage.errorCode, "summary_timeout");
    assert.equal(finalized?.usage.requestedAt?.getTime(), sentAt + 1_000);
    assert.equal(finalized?.usage.costSource, "unknown");
    assert.equal(finalized?.usage.costTotal, null);
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "failed");
    assert.equal(
      sessionCacheWindow(instanceId, "working")?.cacheValidUntil,
      sentAt + 1_000 + SESSION_CACHE_LIFETIME_MS,
    );
    assert.equal(
      claimSessionSummaryDispatch({
        instanceId,
        side: "working",
        now: sentAt + 3 * 60_000,
      }),
      null,
    );
  }

  // 7. 本地确认未发出：只有这种情况可在窗口内重试。
  {
    const instanceId = "ins_unsent";
    const replyAt = base + 40_000_000;
    scheduleReply({ instanceId, replyEndedAt: replyAt, sessionId: "ses_unsent" });
    const firstAt = replyAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const firstJob = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: firstAt,
    });
    assert.ok(firstJob && !("skipped" in firstJob));
    const retry = finalizeSessionSummary(
      firstJob.usageId,
      { requestSent: false, errorCode: "spawn_failed", errorMessage: "无法启动" },
      firstAt,
    );
    assert.equal(retry?.ok, false);
    if (retry && !retry.ok) assert.equal(retry.couldRetry, true);
    const afterFailure = getSessionSummarySchedule(instanceId, "working");
    assert.equal(afterFailure?.state, "scheduled");
    assert.equal(afterFailure?.unsentFailures, 1);
    assert.ok(afterFailure!.nextAttemptAt!.getTime() > firstAt);
    assert.equal(afterFailure?.cacheValidUntil.getTime(), replyAt + SESSION_CACHE_LIFETIME_MS);
    assert.equal(
      claimSessionSummaryDispatch({ instanceId, side: "working", now: firstAt + 1 }),
      null,
    );
    const retryAt = afterFailure!.nextAttemptAt!.getTime();
    const secondJob = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: retryAt,
    });
    assert.ok(secondJob && !("skipped" in secondJob));
    markSessionSummaryRequestSent(secondJob.usageId, retryAt);
    const success = finalizeSessionSummary(
      secondJob.usageId,
      {
        requestSent: true,
        text: validText(),
        reports: [
          buildPiRequestUsageReport({
            turnIndex: 1,
            requestIndex: 1,
            assistantMessageId: null,
            provider: "openrouter",
            model: "vendor/model",
            requestedAt: retryAt,
            stopReason: "stop",
            usage: {
              input: 500,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 600,
              cost: {
                input: 0.01,
                output: 0.02,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.5,
                totalFromProvider: true,
              },
            },
            catalogPriced: true,
          }),
        ],
        coverage: { entryId: "entry_retry", at: replyAt },
      },
      retryAt + 500,
    );
    assert.equal(success?.ok, true);
    assert.equal(success?.usage.costSource, "provider");
    assert.equal(success?.usage.costTotal, 0.5);
    assert.equal(success?.usage.costTotalFromProvider, true);
    assert.notEqual(success?.usage.costTotal, 0);
    assert.equal(success?.usage.costInput, 0.01);
    const rows = listSessionSummaries({ instanceId, side: "working" });
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.status, "failed");
    assert.equal(rows[1]!.status, "completed");
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "completed");
  }

  // 8. 覆盖位置不确定则丢弃；失败不清空已有有效摘要。
  {
    const instanceId = "ins_generation";
    const replyAt = base + 50_000_000;
    const first = scheduleReply({
      instanceId,
      replyEndedAt: replyAt,
      sessionId: "ses_gen_a",
      reply: "第一轮完成",
    });
    const firstJob = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(firstJob && !("skipped" in firstJob));
    assert.equal(firstJob.generation, 1);
    assert.equal(firstJob.previousSessionId, null);
    markSessionSummaryRequestSent(firstJob.usageId, replyAt + SESSION_SUMMARY_MIN_IDLE_MS);
    const firstOk = finalizeSessionSummary(
      firstJob.usageId,
      {
        requestSent: true,
        text: validText(),
        coverage: { entryId: "entry_gen_a", at: replyAt, line: 1 },
      },
      replyAt + SESSION_SUMMARY_MIN_IDLE_MS + 100,
    );
    assert.equal(firstOk?.ok, true);
    assert.equal(first.runId, firstJob.replyRunId);

    // 新代际：登记 lineage，后续摘要评相邻关联度。
    const lineage2 = registerNewSessionGeneration({
      instanceId,
      side: "working",
      chatId: first.chatId,
      projectId,
      sessionId: "ses_gen_b",
      sessionFile: "/tmp/ses_gen_b.jsonl",
      startedAt: replyAt + 1_000_000,
      now: replyAt + 1_000_000,
    });
    assert.equal(lineage2.generation, 2);
    assert.equal(lineage2.previousSessionId, "ses_gen_a");
    const reply2At = replyAt + 2_000_000;
    const secondReply = scheduleReply({
      instanceId,
      replyEndedAt: reply2At,
      sessionId: "ses_gen_b",
      reply: "第二代完成",
    });
    const secondJob = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: reply2At + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(secondJob && !("skipped" in secondJob));
    assert.equal(secondJob.previousSessionId, "ses_gen_a");
    assert.equal(secondJob.generation, 2);
    assert.ok(secondJob.instruction.includes("ses_gen_a"));
    // 缺少关联度时整份失败，但仍保留第一份有效摘要。
    const missingRelation = finalizeSessionSummary(
      secondJob.usageId,
      {
        requestSent: true,
        text: validText(),
        coverage: { entryId: "entry_gen_b", at: reply2At },
      },
      reply2At + SESSION_SUMMARY_MIN_IDLE_MS + 100,
    );
    assert.equal(missingRelation?.ok, false);
    assert.equal(missingRelation?.usage.status, "failed");
    assert.equal(missingRelation?.usage.errorCode, "relation_missing");
    assert.equal(
      latestValidSessionSummary(instanceId, "working")?.id,
      firstOk?.ok ? firstOk.usage.id : "",
    );
    assert.equal(latestValidSessionSummary(instanceId, "working", "ses_gen_b"), undefined);

    // 下一代再试：带合法百分比，覆盖位置不确定的版本被丢弃。
    const reply3At = reply2At + 1_000_000;
    scheduleReply({
      instanceId,
      replyEndedAt: reply3At,
      sessionId: "ses_gen_b",
      reply: "三代完成",
    });
    const job3 = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: reply3At + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(job3 && !("skipped" in job3));
    const uncertain = finalizeSessionSummary(
      job3.usageId,
      {
        requestSent: true,
        text: validText({ relation: "72%" }),
        coverage: { entryId: "   ", at: reply3At },
      },
      reply3At + SESSION_SUMMARY_MIN_IDLE_MS + 100,
    );
    assert.equal(uncertain?.ok, false);
    assert.equal(uncertain?.usage.status, "failed");
    assert.equal(uncertain?.usage.errorCode, "coverage_uncertain");
    assert.equal(uncertain?.usage.detailedSummary, null);
    assert.equal(
      latestValidSessionSummary(instanceId, "working")?.id,
      firstOk?.ok ? firstOk.usage.id : "",
    );

    // 新闲置周期已生成机会用尽后，外层再次 record 会产生新的计划。
    const reply4At = reply3At + 1_000_000;
    scheduleReply({
      instanceId,
      replyEndedAt: reply4At,
      sessionId: "ses_gen_b",
      reply: "四代完成",
    });
    const job4 = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: reply4At + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(job4 && !("skipped" in job4));
    markSessionSummaryRequestSent(job4.usageId, reply4At + SESSION_SUMMARY_MIN_IDLE_MS);
    const completed4 = finalizeSessionSummary(
      job4.usageId,
      {
        requestSent: true,
        text: validText({ relation: "72%" }),
        coverage: { entryId: "entry_gen_b2", at: reply4At, line: 8 },
      },
      reply4At + SESSION_SUMMARY_MIN_IDLE_MS + 100,
    );
    assert.equal(completed4?.ok, true);
    assert.equal(completed4?.usage.relationPreviousSessionId, "ses_gen_a");
    assert.equal(completed4?.usage.relationScore, 72);
    assert.equal(completed4?.usage.generation, 2);

    // 原 session 删除时摘要与代际一起清理，后续代际的 previousSessionId 清空。
    const lineage3 = registerNewSessionGeneration({
      instanceId,
      side: "working",
      chatId: first.chatId,
      projectId,
      sessionId: "ses_gen_c",
      startedAt: reply4At + 2_000_000,
      now: reply4At + 2_000_000,
    });
    assert.equal(lineage3.previousSessionId, "ses_gen_b");
    const removed = deleteSessionContinuity("ses_gen_b");
    assert.ok(removed > 0);
    assert.equal(listSessionSummaries({ sessionId: "ses_gen_b" }).length, 0);
    assert.ok(listSessionSummaries({ sessionId: "ses_gen_a" }).length > 0);
    const afterDelete = db
      .select()
      .from((await import("../../src/db/schema")).agentSessionGeneration)
      .all();
    const lineage3After = afterDelete.find((row: { id: string }) => row.id === lineage3.id);
    assert.equal(lineage3After?.previousSessionId, null);
    assert.equal(
      afterDelete.some((row: { sessionId: string }) => row.sessionId === "ses_gen_b"),
      false,
    );
    assert.equal(secondReply.runId !== undefined, true);
  }

  // 9. 最近三代 lineage 形状，供 U4 新建 session 带入并沿用。
  {
    const instanceId = "ins_lineage";
    ensureInstance(instanceId);
    const chatId = chatOf(instanceId);
    const rows = [1, 2, 3, 4].map((index) =>
      registerNewSessionGeneration({
        instanceId,
        side: "working",
        chatId,
        projectId,
        sessionId: `ses_lineage_${index}`,
        startedAt: base + index,
        now: base + index,
      }),
    );
    assert.deepEqual(
      rows.map((row) => [row.generation, row.previousSessionId]),
      [
        [1, null],
        [2, "ses_lineage_1"],
        [3, "ses_lineage_2"],
        [4, "ses_lineage_3"],
      ],
    );
    const recent = recentSessionGenerations(instanceId, "working", 3);
    assert.deepEqual(
      recent.map((row) => row.sessionId),
      ["ses_lineage_4", "ses_lineage_3", "ses_lineage_2"],
    );
    assert.equal(
      currentSessionGeneration({
        instanceId,
        side: "working",
        chatId,
        projectId,
        sessionId: "ses_lineage_4",
        sessionFile: "/tmp/ses_lineage_4.jsonl",
        replyEndedAt: base + 100,
        now: base + 100,
      }).generation,
      4,
    );
  }

  // 10. 重启恢复：已 dispatched 的请求无法确认是否发出，本轮失败不重试。
  {
    const instanceId = "ins_recover";
    const replyAt = base + 60_000_000;
    scheduleReply({ instanceId, replyEndedAt: replyAt, sessionId: "ses_recover" });
    const sentAt = replyAt + SESSION_SUMMARY_MIN_IDLE_MS;
    const job = claimSessionSummaryDispatch({ instanceId, side: "working", now: sentAt });
    assert.ok(job && !("skipped" in job));
    markSessionSummaryRequestSent(job.usageId, sentAt);
    const recovered = recoverSessionContinuity(sentAt + 5_000);
    assert.ok(recovered >= 1);
    const schedule = getSessionSummarySchedule(instanceId, "working");
    assert.equal(schedule?.state, "failed");
    assert.equal(schedule?.cacheValidUntil.getTime(), sentAt + SESSION_CACHE_LIFETIME_MS);
    const usage = listSessionSummaries({ instanceId })[0]!;
    assert.equal(usage.status, "failed");
    assert.equal(usage.errorCode, "host_interrupted");
    assert.equal(
      claimSessionSummaryDispatch({
        instanceId,
        side: "working",
        now: sentAt + 3_600_000,
      }),
      null,
    );
    // 未发出且未 dispatched 的 scheduled 行重启后仍可继续由调度器发放。
    const pendingInstance = "ins_recover_pending";
    const pendingReplyAt = replyAt + 10_000_000;
    scheduleReply({
      instanceId: pendingInstance,
      replyEndedAt: pendingReplyAt,
      sessionId: "ses_recover_pending",
    });
    recoverSessionContinuity(pendingReplyAt + 5_000);
    assert.equal(getSessionSummarySchedule(pendingInstance, "working")?.state, "scheduled");
    assert.ok(
      claimSessionSummaryDispatch({
        instanceId: pendingInstance,
        side: "working",
        now: pendingReplyAt + SESSION_SUMMARY_MIN_IDLE_MS,
      }),
    );
  }

  // 11. 调度器：注入假时钟与执行器，覆盖因执行中跳过、本地确认低于门槛跳过、发出失败与重试。
  {
    let nowMs = base + 70_000_000;
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const clock = {
      now: () => new Date(nowMs),
      setTimeout: (fn: () => void, ms: number) => {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (handle: unknown) => {
        (handle as { cleared: boolean }).cleared = true;
      },
      setInterval: () => 1,
      clearInterval: () => {},
    };
    const executed: string[] = [];
    let estimate: number | null = null;
    sqlite
      .prepare(
        "UPDATE session_summary_schedule SET state='canceled', next_attempt_at=null, summary_id=null, dispatched_at=null WHERE state='scheduled'",
      )
      .run();
    const scheduler = createSessionSummaryScheduler({
      clock,
      estimateCurrentContextTokens: () => estimate,
      execute: async (job, hooks) => {
        executed.push(job.usageId);
        if (executed.length === 1) {
          hooks.onRequestSent();
          const sentAt = nowMs;
          nowMs += 2 * 60_000;
          return {
            requestSent: true,
            text: validText(),
            reports: [
              buildPiRequestUsageReport({
                turnIndex: 1,
                requestIndex: 1,
                assistantMessageId: null,
                provider: "openrouter",
                model: "vendor/model",
                requestedAt: sentAt,
                stopReason: "stop",
                usage: {
                  input: 1000,
                  output: 100,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 1100,
                },
                catalogPriced: false,
              }),
            ],
            coverage: { entryId: "entry_scheduler", at: replyAtScheduler, line: 2 },
          };
        }
        hooks.onRequestSent();
        throw new Error("runner crashed after request sent");
      },
    });
    const instanceId = "ins_scheduler";
    const replyAtScheduler = base + 71_000_000;
    scheduler.start();
    scheduleReply({ instanceId, replyEndedAt: replyAtScheduler, sessionId: "ses_scheduler" });
    // 本地确认上下文低于 100K：跳过且不执行。
    nowMs = replyAtScheduler + SESSION_SUMMARY_MIN_IDLE_MS;
    estimate = 99_999;
    await scheduler.advance();
    await scheduler.whenIdle();
    assert.equal(executed.length, 0);
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "skipped");
    assert.equal(
      getSessionSummarySchedule(instanceId, "working")?.reason,
      "context_below_threshold",
    );

    // 估算未知时沿用已知长度，正常发一次；返回耗时不计入续期。
    const reply2At = replyAtScheduler + 5_000_000;
    nowMs = reply2At;
    scheduleReply({ instanceId, replyEndedAt: reply2At, sessionId: "ses_scheduler" });
    estimate = null;
    const originalSentAt = (nowMs = reply2At + SESSION_SUMMARY_MIN_IDLE_MS);
    await scheduler.advance();
    await scheduler.whenIdle();
    assert.equal(executed.length, 1);
    const firstUsage = listSessionSummaries({ instanceId }).find(
      (row) => row.status === "completed",
    );
    assert.ok(firstUsage);
    assert.equal(firstUsage!.requestedAt?.getTime(), originalSentAt);
    assert.equal(
      getSessionSummarySchedule(instanceId, "working")?.cacheValidUntil.getTime(),
      originalSentAt + SESSION_CACHE_LIFETIME_MS,
    );

    // 已发出后异常：本轮不重试。
    const reply3At = reply2At + 10_000_000;
    nowMs = reply3At;
    scheduleReply({ instanceId, replyEndedAt: reply3At, sessionId: "ses_scheduler" });
    nowMs = reply3At + SESSION_SUMMARY_MIN_IDLE_MS;
    await scheduler.advance();
    await scheduler.whenIdle();
    assert.equal(executed.length, 2);
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "failed");
    nowMs += 60_000;
    await scheduler.advance();
    await scheduler.whenIdle();
    assert.equal(executed.length, 2);

    // 执行中不触发，等交回且窗口仍有效再发。
    const busyInstance = "ins_scheduler_busy";
    const reply4At = reply3At + 10_000_000;
    scheduleReply({ instanceId: busyInstance, replyEndedAt: reply4At, sessionId: "ses_busy2" });
    const busyChat = chatOf(busyInstance);
    const busyRunId = "run_scheduler_busy";
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,started_at,session_id) VALUES (?,'working',?,?,?,?,'running',?,?)",
      )
      .run(
        busyRunId,
        busyInstance,
        projectId,
        busyChat,
        "req_scheduler_busy",
        second(reply4At + 1_000),
        "ses_busy2",
      );
    nowMs = reply4At + SESSION_SUMMARY_MIN_IDLE_MS;
    await scheduler.advance();
    await scheduler.whenIdle();
    // executed 仍为 2（未因 busy 执行；即使后续执行也只增 1）
    assert.equal(executed.length, 2);
    sqlite
      .prepare("UPDATE agent_run SET status='interrupted', settled_at=? WHERE id=?")
      .run(second(nowMs + 1_000), busyRunId);
    nowMs += 1_000;
    await scheduler.advance();
    await scheduler.whenIdle();
    assert.equal(executed.length, 3);
    scheduler.stop();
  }

  // 12. 按 instance×side 隔离与用户取消只影响对应 chat。
  {
    const instanceId = "ins_isolate";
    ensureInstance(instanceId);
    const otherChatInstance = "ins_isolate_other";
    ensureInstance(otherChatInstance);
    const replyAt = base + 90_000_000;
    const working = scheduleReply({
      instanceId,
      side: "working",
      replyEndedAt: replyAt,
      sessionId: "ses_iso_working",
    });
    const chatSide = scheduleReply({
      instanceId,
      side: "chat",
      replyEndedAt: replyAt,
      sessionId: "ses_iso_chat",
    });
    const other = scheduleReply({
      instanceId: otherChatInstance,
      side: "working",
      replyEndedAt: replyAt,
      sessionId: "ses_iso_other",
    });
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "scheduled");
    assert.equal(getSessionSummarySchedule(instanceId, "chat")?.state, "scheduled");
    assert.equal(
      cancelUnsentSessionSummaries({ chatId: working.chatId }, "human_input", replyAt + 1),
      2,
    );
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "canceled");
    assert.equal(getSessionSummarySchedule(instanceId, "chat")?.state, "canceled");
    assert.equal(getSessionSummarySchedule(otherChatInstance, "working")?.state, "scheduled");
    const chatJob = claimSessionSummaryDispatch({
      instanceId: otherChatInstance,
      side: "working",
      now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(chatJob && !("skipped" in chatJob));
    assert.equal(chatJob.side, "working");
    assert.equal(chatSide.chatId, working.chatId);
    assert.equal(other.schedule.state, "scheduled");
    assert.equal(getSessionSummarySchedule(otherChatInstance, "working")?.state, "dispatched");
  }

  // 13. 直接 SQL 反证迁移约束。
  {
    const instanceId = "ins_constraints";
    const replyAt = base + 100_000_000;
    scheduleReply({
      instanceId,
      replyEndedAt: replyAt,
      sessionId: "ses_constraints",
    });
    const job = claimSessionSummaryDispatch({
      instanceId,
      side: "working",
      now: replyAt + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(job && !("skipped" in job));
    markSessionSummaryRequestSent(job.usageId, replyAt + SESSION_SUMMARY_MIN_IDLE_MS);
    const ok = finalizeSessionSummary(
      job.usageId,
      {
        requestSent: true,
        text: validText(),
        coverage: { entryId: "entry_constraints", at: replyAt },
      },
      replyAt + SESSION_SUMMARY_MIN_IDLE_MS + 1,
    );
    assert.equal(ok?.ok, true);
    const summaryId = job.usageId;
    const updateSummary = (sql: string, ...params: unknown[]) =>
      sqlite.prepare(`UPDATE session_summary SET ${sql} WHERE id=?`).run(...params, summaryId);
    const expectConstraint = (fn: () => unknown, label: string) => {
      assert.throws(fn, /constraint/i, `应触发约束：${label}`);
    };

    expectConstraint(() => updateSummary("detailed_tokens=3001"), "详细摘要超过 3000 tokens");
    expectConstraint(() => updateSummary("brief_tokens=1001"), "简略摘要超过 1000 tokens");
    expectConstraint(() => updateSummary("detailed_tokens=0"), "详细摘要 token 必须 >=1");
    expectConstraint(() => updateSummary("coverage_entry_id=null"), "completed 摘要必须有覆盖位置");
    expectConstraint(() => updateSummary("coverage_line=0"), "覆盖行号必须 >0");
    expectConstraint(
      () => updateSummary("request_input_tokens=100, output_tokens=null"),
      "请求 token 不允许只填一部分",
    );
    expectConstraint(
      () => updateSummary("cost_source='unknown', cost_total=0"),
      "未知费用不得记为 0",
    );
    expectConstraint(
      () => updateSummary("cost_source='provider', cost_total=0"),
      "provider 费用来源必须有 totalFromProvider=1",
    );
    expectConstraint(
      () =>
        updateSummary(
          "cost_source='catalog', cost_total=0.1, cost_total_from_provider=1, cost_input=0.01, cost_output=0.02, cost_cache_read=0.03, cost_cache_write=0.04",
        ),
      "catalog 费用来源要求 totalFromProvider=0",
    );
    expectConstraint(
      () => updateSummary("status='failed', error_code='x', error_message='y'"),
      "failed 状态不得保留摘要内容",
    );
    expectConstraint(
      () => updateSummary("first_business_run_id='run_x'"),
      "首次业务请求字段必须同时提供",
    );
    // 合法的 failed（覆盖位置可为空）应能写入。
    const failedUpdate = updateSummary(
      "status='failed', detailed_summary=null, brief_summary=null, detailed_tokens=null, brief_tokens=null, coverage_entry_id=null, coverage_line=null, coverage_at=null, relation_previous_session_id=null, relation_score=null, error_code='coverage_uncertain', error_message='丢弃'",
    );
    assert.equal(failedUpdate.changes, 1);

    // schedule 约束：直接改写为非法状态/字段。
    const scheduleId = { instanceId, side: "working" };
    const updateSchedule = (sql: string, ...params: unknown[]) =>
      sqlite
        .prepare(`UPDATE session_summary_schedule SET ${sql} WHERE instance_id=? AND side=?`)
        .run(...params, scheduleId.instanceId, scheduleId.side);
    expectConstraint(() => updateSchedule("due_at=reply_ended_at+1"), "25 分钟可发窗口约束");
    expectConstraint(() => updateSchedule("expires_at=reply_ended_at+1"), "28 分钟窗口结束约束");
    expectConstraint(
      () => updateSchedule("cache_valid_until=reply_ended_at-1"),
      "缓存期限不得早于答复时间",
    );
    expectConstraint(
      () => updateSchedule("state='scheduled', input_tokens=99999, next_attempt_at=due_at"),
      "scheduled 必须达到 100K 门槛",
    );
    expectConstraint(
      () => updateSchedule("state='scheduled', input_tokens=100000, next_attempt_at=due_at"),
      "scheduled 必须清空 summary/dispatched",
    );
    expectConstraint(
      () => updateSchedule("state='completed', next_attempt_at=due_at"),
      "completed 不得有下一次尝试时间",
    );
    expectConstraint(() => updateSchedule("unsent_failures=-1"), "未发出失败次数不能为负");
    // 父表 session_summary 删除后 schedule 计划也被删除（session deletion helper 行为）
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "completed");
  }

  // 14. 无 usage / 无价格显式未知，不当 0；首轮无上一代不评分。
  {
    const instanceId = "ins_unknown";
    const replyAt = base + 120_000_000;
    // 不写 usage 行：输入未知 → skipped input_unknown。
    const chatId = ensureInstance(instanceId);
    const runId = "run_unknown_no_usage";
    const messageId = "msg_unknown_no_usage";
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,'agent',?,?,?)",
      )
      .run(messageId, chatId, profileId, "无用量", second(replyAt));
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,started_at,settled_at,stop_reason,session_id,config_snapshot,assistant_message_id) VALUES (?,'working',?,?,?,?,'completed',?,?,?,'stop',?,?,?)",
      )
      .run(
        runId,
        instanceId,
        projectId,
        chatId,
        "req_unknown_no_usage",
        second(replyAt - 2_000),
        second(replyAt - 1_000),
        second(replyAt),
        "ses_unknown",
        "{}",
        messageId,
      );
    const schedule = recordMainReplyCompleted({
      runId,
      instanceId,
      side: "working",
      chatId,
      projectId,
      sessionId: "ses_unknown",
      replyEndedAt: replyAt,
    });
    assert.equal(schedule.state, "skipped");
    assert.equal(schedule.reason, "input_unknown");
    assert.equal(schedule.inputTokens, null);

    // 有 token 但无价格：complete 记录 costSource unknown 且 cost 全 null。
    const instanceId2 = "ins_unknown_cost";
    const replyAt2 = base + 130_000_000;
    scheduleReply({
      instanceId: instanceId2,
      replyEndedAt: replyAt2,
      sessionId: "ses_unknown_cost",
    });
    const job = claimSessionSummaryDispatch({
      instanceId: instanceId2,
      side: "working",
      now: replyAt2 + SESSION_SUMMARY_MIN_IDLE_MS,
    });
    assert.ok(job && !("skipped" in job));
    const report = buildPiRequestUsageReport({
      turnIndex: 1,
      requestIndex: 1,
      assistantMessageId: null,
      provider: "unknown",
      model: "unknown",
      requestedAt: replyAt2 + SESSION_SUMMARY_MIN_IDLE_MS,
      stopReason: "stop",
      usage: undefined,
      catalogPriced: true,
    });
    assert.equal(report.inputTokens, null);
    assert.equal(report.costSource, "unknown");
    markSessionSummaryRequestSent(job.usageId, replyAt2 + SESSION_SUMMARY_MIN_IDLE_MS);
    const finalized = finalizeSessionSummary(
      job.usageId,
      {
        requestSent: true,
        text: validText(),
        reports: [report],
        coverage: { entryId: "entry_unknown_cost", at: replyAt2, line: 1 },
      },
      replyAt2 + SESSION_SUMMARY_MIN_IDLE_MS + 10,
    );
    assert.equal(finalized?.ok, true);
    const usage = finalized?.usage;
    assert.equal(usage?.provider, null);
    assert.equal(usage?.model, null);
    assert.equal(usage?.requestInputTokens, null);
    assert.equal(usage?.outputTokens, null);
    assert.equal(usage?.cacheReadTokens, null);
    assert.equal(usage?.reusableAnomaly, null);
    assert.equal(usage?.costSource, "unknown");
    assert.equal(usage?.costTotal, null);
    assert.notEqual(usage?.costTotal, 0);
    assert.equal(usage?.costInput, null);
    assert.equal(usage?.costOutput, null);
    assert.equal(usage?.costCacheRead, null);
    assert.equal(usage?.costCacheWrite, null);
    assert.equal(usage?.relationScore, null);
    assert.equal(usage?.relationPreviousSessionId, null);
  }

  // 15. 无上一代的 instruction 不要求 relation；有上一代时要求百分比。
  {
    const noPrev = buildSessionSummaryInstruction({ previousSessionId: null });
    assert.ok(noPrev.includes("不要输出 relation 字段"));
    const withPrev = buildSessionSummaryInstruction({ previousSessionId: "ses_prev" });
    assert.ok(withPrev.includes("ses_prev"));
    assert.ok(withPrev.includes("72%"));
    assert.ok(withPrev.includes("不是文字主题相似度"));
    assert.ok(withPrev.includes("不附单独理由"));
    assert.ok(withPrev.includes("之后可能过时"));
  }

  // 16. 生成的详细/简略摘要独立裁剪，marker 同时追加到两份。
  {
    const marker = { entryId: "entry_both", at: base, line: 9 };
    const parsed = parseSessionSummaryOutput(
      JSON.stringify({
        detailed: "当前进度：一\n下一步：二",
        brief: "话题 A：结论\n话题 B：引用",
      }),
      { previousSessionId: null },
    );
    const normalized = normalizeSessionSummaryOutput(parsed, marker);
    assert.equal(normalized.ok, true);
    if (normalized.ok) {
      assert.ok(normalized.detailed.includes("[覆盖至记录 entry_both · 第 9 行"));
      assert.ok(normalized.brief.includes("[覆盖至记录 entry_both · 第 9 行"));
      assert.equal(normalized.detailedTokens, estimateSessionSummaryTokens(normalized.detailed));
      assert.equal(normalized.briefTokens, estimateSessionSummaryTokens(normalized.brief));
    }
  }

  // 17. 上下文溢出：换新 session、重置代际边界并取消旧摘要计划。
  {
    const instanceId = "ins_overflow_reset";
    const replyAt = base + 80_000_000;
    const { chatId } = scheduleReply({
      instanceId,
      replyEndedAt: replyAt,
      sessionId: "ses_overflow_old",
    });
    assert.equal(getSessionSummarySchedule(instanceId, "working")?.state, "scheduled");
    const nextSessionId = resetSessionAfterContextOverflow({
      instanceId,
      side: "working",
      chatId,
      projectId,
      sessionId: "ses_overflow_old",
      now: replyAt + 1_000,
    });
    assert.ok(nextSessionId && nextSessionId !== "ses_overflow_old");
    const pointer = sqlite
      .prepare(
        "SELECT session_id, previous_session_id FROM agent_session_pointer WHERE instance_id=? AND side='working'",
      )
      .get(instanceId) as { session_id: string; previous_session_id: string | null };
    assert.equal(pointer.session_id, nextSessionId);
    assert.equal(pointer.previous_session_id, null);
    const generation = recentSessionGenerations(instanceId, "working", 1)[0]!;
    assert.equal(generation.sessionId, nextSessionId);
    assert.equal(generation.previousSessionId, null);
    assert.equal(generation.generation, 2);
    const schedule = getSessionSummarySchedule(instanceId, "working");
    assert.equal(schedule?.state, "canceled");
    assert.equal(schedule?.reason, "context_overflow");
    assert.equal(
      resetSessionAfterContextOverflow({
        instanceId,
        side: "working",
        chatId,
        projectId,
        sessionId: "ses_overflow_old",
        now: replyAt + 2_000,
      }),
      null,
    );
  }

  console.log("PASS session continuity behavior");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
