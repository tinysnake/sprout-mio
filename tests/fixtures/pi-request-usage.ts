import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "sprout-pi-request-usage-"));

try {
  const { migrateDatabase } = await import("../../src/db/migrate");
  migrateDatabase();
  const { sqlite } = await import("../../src/db");
  const { buildPiRequestUsageReport } = await import("../../src/contracts/pi-request-usage");
  const { PiRequestUsageError, listPiRequestUsage, readPiRequestUsage, recordPiRequestUsage } =
    await import("../../src/domain/pi-request-usage");
  const { PiSessionProcess } = await import("../../src/server/pi-host/process");
  const { prepareSyntheticPiMessage } = await import("../../src/server/message-skills");

  const userId = "usr_usage";
  const projectId = "prj_usage";
  const chatId = "cht_usage";
  const profileId = "apf_usage";
  const instanceId = "ins_usage";
  const runId = "run_usage";
  const sessionId = "ses_usage";
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(userId, "Usage", "usage@example.test");
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,?)")
    .run(projectId, "Usage Project", userId);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human',?,?)",
    )
    .run(chatId, projectId, userId, userId);
  sqlite
    .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,?)")
    .run(profileId, "Usage Agent", userId);
  sqlite
    .prepare("INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)")
    .run(instanceId, profileId, chatId, projectId);
  sqlite
    .prepare(
      "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,started_at,session_id) VALUES (?,'working',?,?,?,?,'running',1,?)",
    )
    .run(runId, instanceId, projectId, chatId, "req_usage", sessionId);

  const row = (turnIndex: number, requestIndex: number) =>
    sqlite
      .prepare("SELECT * FROM pi_request_usage WHERE run_id=? AND turn_index=? AND request_index=?")
      .get(runId, turnIndex, requestIndex) as Record<string, unknown> | undefined;
  const countRows = (where = "", ...params: unknown[]) =>
    (
      sqlite.prepare(`SELECT count(*) AS n FROM pi_request_usage ${where}`).get(...params) as {
        n: number;
      }
    ).n;

  const now = new Date("2026-10-24T12:00:00.000Z");
  const nowMs = now.getTime();

  const providerUsage = {
    input: 100,
    output: 20,
    cacheRead: 30,
    cacheWrite: 4,
    reasoning: 8,
    totalTokens: 154,
    cost: {
      input: 0.01,
      output: 0.02,
      cacheRead: 0.003,
      cacheWrite: 0.001,
      total: 0.5,
      totalFromProvider: true,
    },
  };
  const catalogUsage = {
    input: 10,
    output: 5,
    cacheRead: 2,
    cacheWrite: 1,
    totalTokens: 18,
    cost: { input: 0.001, output: 0.002, cacheRead: 0.0003, cacheWrite: 0.0001, total: 0.0034 },
  };
  const makeReport = (
    turnIndex: number,
    requestIndex: number,
    usage: Parameters<typeof buildPiRequestUsageReport>[0]["usage"],
    options: { catalogPriced?: boolean; assistantMessageId?: string; stopReason?: string } = {},
  ) =>
    buildPiRequestUsageReport({
      turnIndex,
      requestIndex,
      assistantMessageId: options.assistantMessageId ?? `entry-${turnIndex}-${requestIndex}`,
      provider: "openrouter",
      model: "vendor/model",
      requestedAt: 1_700_000_000_000 + requestIndex,
      stopReason: options.stopReason ?? "stop",
      usage,
      ...(options.catalogPriced === undefined ? {} : { catalogPriced: options.catalogPriced }),
    });

  const provider1 = makeReport(101, 1, providerUsage, {
    stopReason: "toolUse",
    catalogPriced: true,
  });
  const provider2 = makeReport(101, 2, catalogUsage, { catalogPriced: true });
  // Multi-step aggregation + settle full-list replay dedupe.
  assert.equal(recordPiRequestUsage(runId, [provider1], now), 1);
  assert.equal(recordPiRequestUsage(runId, [provider2], now), 1);
  assert.equal(recordPiRequestUsage(runId, [provider1, provider2], new Date(nowMs + 1000)), 0);
  assert.equal(countRows("WHERE run_id=? AND turn_index=101", runId), 2);
  const providerRows = listPiRequestUsage(runId).filter((entry) => entry.turnIndex === 101);
  assert.equal(providerRows.length, 2);
  assert.deepEqual(
    providerRows.map((entry) => entry.requestIndex),
    [1, 2],
  );
  assert.equal(providerRows[0]!.assistantMessageId, "entry-101-1");
  assert.equal(providerRows[0]!.provider, "openrouter");
  assert.equal(providerRows[0]!.model, "vendor/model");
  assert.equal(providerRows[0]!.stopReason, "toolUse");
  assert.equal(providerRows[0]!.requestedAt, 1_700_000_000_001);
  assert.equal(providerRows[0]!.inputTokens, 100);
  assert.equal(providerRows[0]!.outputTokens, 20);
  assert.equal(providerRows[0]!.cacheReadTokens, 30);
  assert.equal(providerRows[0]!.cacheWriteTokens, 4);
  assert.equal(providerRows[0]!.totalTokens, 154);
  assert.equal(providerRows[0]!.reasoningTokens, 8);
  assert.equal(providerRows[0]!.costSource, "provider");
  assert.equal(providerRows[0]!.costTotalFromProvider, true);
  assert.equal(providerRows[0]!.costTotal, 0.5);
  assert.equal(providerRows[0]!.costInput, 0.01);
  assert.equal(providerRows[0]!.costOutput, 0.02);
  assert.equal(providerRows[0]!.costCacheRead, 0.003);
  assert.equal(providerRows[0]!.costCacheWrite, 0.001);
  assert.equal(providerRows[0]!.recordedAt, now.toISOString());
  assert.equal(providerRows[1]!.costSource, "catalog");
  assert.equal(providerRows[1]!.costTotalFromProvider, false);
  assert.equal(providerRows[1]!.costTotal, 0.0034);
  const rawProvider = row(101, 1)!;
  assert.equal(rawProvider.run_id, runId);
  assert.equal(rawProvider.instance_id, instanceId);
  assert.equal(rawProvider.side, "working");
  assert.equal(rawProvider.session_id, sessionId);
  assert.equal(rawProvider.project_id, projectId);
  assert.equal(rawProvider.chat_id, chatId);
  assert.equal(rawProvider.cost_total_from_provider, 1);
  assert.equal(rawProvider.recorded_at, nowMs);
  assert.equal(rawProvider.requested_at, 1_700_000_000_001);
  assert.equal(rawProvider.assistant_message_id, "entry-101-1");
  assert.equal(readPiRequestUsage(runId, 101, 1)!.assistantMessageId, "entry-101-1");

  // Missing price: catalogPriced omitted/false is unknown, never defaulted to 0.
  const unpriced = makeReport(102, 1, catalogUsage, { catalogPriced: false });
  assert.equal(unpriced.costSource, "unknown");
  assert.equal(unpriced.costTotal, null);
  assert.equal(unpriced.costTotalFromProvider, null);
  assert.equal(unpriced.inputTokens, 10);
  assert.equal(recordPiRequestUsage(runId, [unpriced], now), 1);
  const unpricedRow = row(102, 1)!;
  assert.equal(unpricedRow.cost_source, "unknown");
  assert.equal(unpricedRow.cost_total, null);
  assert.equal(unpricedRow.cost_total_from_provider, null);
  assert.equal(unpricedRow.cost_input, null);
  assert.equal(unpricedRow.cost_output, null);
  assert.equal(unpricedRow.cost_cache_read, null);
  assert.equal(unpricedRow.cost_cache_write, null);
  assert.equal(unpricedRow.input_tokens, 10);

  // Default catalogPriced omitted is also unknown.
  const unpricedDefault = makeReport(103, 1, catalogUsage);
  assert.equal(unpricedDefault.costSource, "unknown");
  assert.equal(unpricedDefault.costTotal, null);
  assert.equal(unpricedDefault.costInput, null);

  // Missing usage and all-zero placeholder usage are explicit unknown, not zero tokens/cost.
  const missing = makeReport(104, 1, undefined, { catalogPriced: true });
  const zeroPlaceholder = makeReport(
    105,
    1,
    {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    { catalogPriced: true },
  );
  for (const report of [missing, zeroPlaceholder]) {
    assert.equal(report.inputTokens, null);
    assert.equal(report.outputTokens, null);
    assert.equal(report.cacheReadTokens, null);
    assert.equal(report.cacheWriteTokens, null);
    assert.equal(report.totalTokens, null);
    assert.equal(report.reasoningTokens, null);
    assert.equal(report.costSource, "unknown");
    assert.equal(report.costTotal, null);
    assert.equal(report.costTotalFromProvider, null);
  }
  assert.equal(recordPiRequestUsage(runId, [missing, zeroPlaceholder], now), 2);
  for (const requestIndex of [1]) {
    const missingRow = row(104, requestIndex)!;
    assert.equal(missingRow.input_tokens, null);
    assert.equal(missingRow.total_tokens, null);
    assert.equal(missingRow.reasoning_tokens, null);
    assert.equal(missingRow.cost_source, "unknown");
    assert.equal(missingRow.cost_total, null);
  }
  const zeroRow = row(105, 1)!;
  assert.equal(zeroRow.input_tokens, null);
  assert.equal(zeroRow.cost_total, null);
  assert.equal(zeroRow.cost_source, "unknown");

  // Provider-reported total wins even when catalog is unpriced; catalog components stay unknown.
  const providerOnly = makeReport(106, 1, providerUsage, { catalogPriced: false });
  assert.equal(providerOnly.costSource, "provider");
  assert.equal(providerOnly.costTotalFromProvider, true);
  assert.equal(providerOnly.costTotal, 0.5);
  assert.equal(providerOnly.costInput, null);
  assert.equal(providerOnly.costOutput, null);
  assert.ok(recordPiRequestUsage(runId, [providerOnly], now) === 1);

  // Provider flag without a total is unknown, never substituted with catalog zero.
  const providerWithoutTotal = makeReport(
    107,
    1,
    {
      ...providerUsage,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalFromProvider: true },
    },
    { catalogPriced: true },
  );
  assert.equal(providerWithoutTotal.costSource, "unknown");
  assert.equal(providerWithoutTotal.costTotal, null);
  assert.equal(providerWithoutTotal.costTotalFromProvider, null);

  // Invalid reports reject and roll back the transaction.
  const invalid = {
    ...provider1,
    turnIndex: 108,
    costSource: "provider",
    costTotalFromProvider: false,
    costTotal: 0,
  } as never;
  assert.throws(
    () => recordPiRequestUsage(runId, [{ ...provider1, turnIndex: 108 }, invalid], now),
    (error: unknown) => {
      return error instanceof PiRequestUsageError && error.code === "invalid_report";
    },
  );
  assert.equal(countRows("WHERE run_id=? AND turn_index=108", runId), 0);
  assert.throws(
    () => recordPiRequestUsage("run_missing", [provider1], now),
    (error: unknown) => {
      return error instanceof PiRequestUsageError && error.code === "run_not_found";
    },
  );
  assert.equal(recordPiRequestUsage(runId, [], now), 0);

  const frameReports = {
    multi: [
      makeReport(1, 1, providerUsage, { stopReason: "toolUse", catalogPriced: true }),
      makeReport(1, 2, catalogUsage, { catalogPriced: true }),
    ],
    duplicate: makeReport(2, 1, providerUsage, { catalogPriced: true }),
    failure: makeReport(3, 1, providerUsage, { stopReason: "error", catalogPriced: true }),
    unknown: makeReport(4, 1, undefined, { stopReason: "error" }),
    race: [
      makeReport(5, 1, providerUsage, { catalogPriced: true }),
      makeReport(5, 2, catalogUsage, { catalogPriced: true }),
    ],
    settledOnly: makeReport(6, 1, catalogUsage, { catalogPriced: true }),
  };
  const runnerPath = join(directory, "usage-runner.mjs");
  writeFileSync(
    runnerPath,
    `import { createInterface } from "node:readline";
const reports = ${JSON.stringify(frameReports)};
const out = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
let currentId;
let closeLate = null;
createInterface({ input: process.stdin }).on("line", (raw) => {
  let command;
  try { command = JSON.parse(raw); } catch { return; }
  currentId = command.id ?? currentId;
  const id = command.id ?? currentId;
  if (command.type === "prompt") {
    const mode = command.messageId;
    if (mode === "multi") {
      out({ type: "input_delivered", id, messageId: command.messageId });
      out({ type: "request_usage", id, reports: [reports.multi[0]] });
      out({ type: "request_usage", id, reports: [reports.multi[1]] });
      out({ type: "settled", id, text: "multi done", stopReason: "stop", usage: reports.multi });
    } else if (mode === "duplicate") {
      out({ type: "request_usage", id, reports: [reports.duplicate] });
      out({ type: "request_usage", id, reports: [reports.duplicate] });
      out({ type: "request_usage", id, reports: [reports.duplicate] });
      out({ type: "settled", id, text: "duplicate done", stopReason: "stop", usage: [reports.duplicate] });
    } else if (mode === "failure") {
      out({ type: "failure", id, code: "model_error", message: "Pi 模型未正常完成本轮", stopReason: "error", text: "failed", usage: [reports.failure] });
    } else if (mode === "unknown") {
      out({ type: "settled", id, text: "unknown done", stopReason: "stop", usage: [reports.unknown] });
    } else if (mode === "settled-only") {
      out({ type: "settled", id, text: "settled only", stopReason: "stop", usage: [reports.settledOnly] });
    } else if (mode === "close-race") {
      out({ type: "request_usage", id, reports: [reports.race[0]] });
      closeLate = { id, reports: [reports.race[1]] };
    }
  } else if (command.type === "close") {
    if (closeLate) {
      const payload = JSON.stringify({ type: "request_usage", id: closeLate.id, reports: closeLate.reports }) + "\\n";
      closeLate = null;
      process.stdout.write(payload, () => process.exit(0));
    } else {
      process.exit(0);
    }
  }
});
`,
  );

  const liveInserted: number[] = [];
  const connect = () => {
    const transport = new PiSessionProcess(runId, runnerPath);
    transport.onRequestUsage = (reports) => {
      liveInserted.push(recordPiRequestUsage(runId, reports, now));
    };
    transport.turnContext = {
      runId,
      contentHash: "a".repeat(64),
      serializedText: "context",
    };
    return transport;
  };
  const prompt = (transport: InstanceType<typeof PiSessionProcess>, mode: string) =>
    transport.prompt(
      prepareSyntheticPiMessage({ kind: "resource_notice", messageId: mode, text: "go" }),
    );

  // Multi-step request_usage frames + settled full list do not double count.
  {
    const transport = connect();
    try {
      const result = await prompt(transport, "multi");
      assert.equal(result.text, "multi done");
      assert.equal(countRows("WHERE run_id=? AND turn_index=1", runId), 2);
      assert.equal(row(1, 1)!.request_index, 1);
      assert.equal(row(1, 2)!.request_index, 2);
      assert.ok(liveInserted.includes(1));
    } finally {
      await transport.close();
    }
  }

  // Repeated protocol frames are deduped by primary key.
  {
    const transport = connect();
    try {
      await prompt(transport, "duplicate");
      assert.equal(countRows("WHERE run_id=? AND turn_index=2", runId), 1);
    } finally {
      await transport.close();
    }
  }

  // Failure frame usage is persisted before the host fails the request.
  {
    const transport = connect();
    try {
      await assert.rejects(() => prompt(transport, "failure"), /Pi 模型未正常完成本轮/);
      assert.equal(countRows("WHERE run_id=? AND turn_index=3", runId), 1);
      assert.equal(row(3, 1)!.stop_reason, "error");
    } finally {
      await transport.close();
    }
  }

  // Missing usage stays explicitly unknown through the protocol and DB.
  {
    const transport = connect();
    try {
      await prompt(transport, "unknown");
      const unknownRow = row(4, 1)!;
      assert.equal(unknownRow.input_tokens, null);
      assert.equal(unknownRow.output_tokens, null);
      assert.equal(unknownRow.total_tokens, null);
      assert.equal(unknownRow.cost_source, "unknown");
      assert.equal(unknownRow.cost_total, null);
    } finally {
      await transport.close();
    }
  }

  // Settled frame alone carries full usage when live frames are absent.
  {
    const transport = connect();
    try {
      await prompt(transport, "settled-only");
      assert.equal(countRows("WHERE run_id=? AND turn_index=6", runId), 1);
      assert.equal(row(6, 1)!.cost_source, "catalog");
    } finally {
      await transport.close();
    }
  }

  // Close race: a usage frame flushed while closing must still be persisted.
  {
    const transport = connect();
    const outcome = prompt(transport, "close-race").catch((error) => error);
    const deadline = Date.now() + 5000;
    while (!row(5, 1)) {
      if (Date.now() > deadline) throw new Error("close-race first usage frame not persisted");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await transport.close();
    await outcome;
    assert.equal(countRows("WHERE run_id=? AND turn_index=5", runId), 2);
    assert.equal(row(5, 2)!.cost_source, "catalog");
  }

  console.log("PASS pi request usage behavior");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
