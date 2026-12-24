import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "assistant-brain-m2-"));
process.env.DATABASE_URL = join(directory, "brain-m2.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_TEST_BRAIN_LOG = join(directory, "runner.log");
process.env.SPROUT_TEST_BRAIN_STATE = join(directory, "runner-state.json");
process.env.PORT = String(39000 + Math.floor(Math.random() * 1000));

const runnerPath = join(directory, "fake-brain-runner.mjs");
writeFileSync(
  runnerPath,
  String.raw`
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const logPath = process.env.SPROUT_TEST_BRAIN_LOG;
const statePath = process.env.SPROUT_TEST_BRAIN_STATE;
function log(entry) { appendFileSync(logPath, JSON.stringify(entry) + "\n"); }
let fixtureReceiptCount = 0;
let explicitReceipts = false;
function out(value) {
  if (value.type === "usage_receipt") explicitReceipts = true;
  if (value.type === "settled" && value.usage && config.brain) {
    if (!explicitReceipts) process.stdout.write(JSON.stringify({ type: "usage_receipt", id: value.id, receiptId: config.id + ":fixture:" + (++fixtureReceiptCount), usage: value.usage }) + "\n");
    explicitReceipts = false;
  }
  process.stdout.write(JSON.stringify(value) + "\n");
}
function readState() { try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return {}; } }
function writeState(value) { writeFileSync(statePath, JSON.stringify(value)); }
function appendLine(file, entry) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(entry) + "\n");
}
function withdrawState() { return readState(); }
let config;
let sessionFile = "";
let waitingSteer = false;
let steerText = null;
let readyEvent;

let consumedIds = [];
async function submit(kind, text, contextSteerMessageIds = consumedIds) {
  const input = { projectId: config.remote.projectId, kind, text };
  if (contextSteerMessageIds !== undefined) input.contextSteerMessageIds = contextSteerMessageIds;
  const body = { version: 2, call: { type: "assistant_brain_submit", input } };
  let response;
  try {
    response = await fetch(config.remote.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + config.remote.secret,
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    log({ type: "submit_fetch_error", kind, text, error: String(error) });
    return { ok: false };
  }
  const json = await response.json().catch(() => ({}));
  log({ type: "submit_response", kind, text, status: response.status, json });
  return json;
}

function appendSteerMarker(messageId) {
  consumedIds = [...new Set([...consumedIds, messageId])];
  mkdirSync(dirname(sessionFile), { recursive: true });
  if (!existsSync(sessionFile)) writeFileSync(sessionFile, JSON.stringify({ type: "session", id: config.sessionId }) + "\n");
  appendLine(sessionFile, { type: "custom_message", customType: "sprout_brain_steer", details: { messageId, taskId: config.brainTaskId }, content: "steer" });
  appendLine(sessionFile, { type: "custom", customType: "sprout_brain_context", data: { taskId: config.brainTaskId, messageIds: consumedIds } });
}

async function settleOk() {
  out({ type: "settled", id: config.id, text: "ok", stopReason: "stop", usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5 } });
}

async function handlePrompt(cmd) {
  log({ type: "prompt", id: cmd.id, attemptId: cmd.id, pid: process.pid, messageId: cmd.messageId, text: cmd.text });
  const text = cmd.text;
  const markers = cmd.brainSteer ? [cmd.messageId] : [];
  const crashState = readState();
  if (crashState.crashOnPromptOnce) {
    crashState.crashOnPromptOnce = false;
    writeState(crashState);
    process.exit(1);
  }
  if (markers.length > 0) {
    for (const messageId of markers) {
      appendSteerMarker(messageId);
      out({ type: "input_consumed", id: config.id, messageId });
    }
    await submit("message", "replayed:" + markers.join(","), markers);
    await settleOk();
    return;
  }
  out({ type: "input_delivered", id: config.id, messageId: cmd.messageId });
  if (text.includes("OLD_SUBMIT_CRASH")) {
    const state = withdrawState();
    const run = (state.oldCrashRuns ?? 0) + 1;
    state.oldCrashRuns = run;
    if (run === 1) state.oldSubmitWaiting = true;
    else state.oldReplayWaiting = true;
    writeState(state);
    return;
  }
  if (text.includes("QUEUED_STEER_CRASH")) {
    const state = withdrawState();
    const run = (state.queuedCrashRuns ?? 0) + 1;
    state.queuedCrashRuns = run;
    if (run === 1) state.queuedCrashWaiting = true;
    state.queuedCrashConsume = run > 1;
    writeState(state);
    return;
  }
  if (text.includes("USAGE_CANCEL")) {
    const usage = { inputTokens: 7, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 11 };
    const receiptId = config.id + ":u1";
    out({ type: "usage_receipt", id: config.id, receiptId, usage });
    out({ type: "usage_receipt", id: config.id, receiptId, usage });
    return;
  }
  if (text.includes("USAGE_TWO")) {
    const state = withdrawState();
    const run = (state.usageTwoRuns ?? 0) + 1;
    state.usageTwoRuns = run;
    writeState(state);
    if (run === 1) {
      out({ type: "usage_receipt", id: config.id, receiptId: config.id + ":u1", usage: { inputTokens: 4, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 7 } });
      out({ type: "failure", id: config.id, code: "provider_unavailable", message: "usage retry" });
      return;
    }
    out({ type: "usage_receipt", id: config.id, receiptId: config.id + ":u2", usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5 } });
    log({ type: "usage_two_waiting", id: config.id, pid: process.pid });
    return;
  }
  if (text.includes("USAGE_CRASH")) {
    const state = withdrawState();
    const run = (state.usageCrashRuns ?? 0) + 1;
    state.usageCrashRuns = run;
    writeState(state);
    if (run === 1) {
      out({ type: "usage_receipt", id: config.id, receiptId: config.id + ":u1", usage: { inputTokens: 8, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 13 } });
      log({ type: "usage_crash_pid", id: config.id, pid: process.pid });
      return;
    }
    out({ type: "usage_receipt", id: config.id, receiptId: config.id + ":u2", usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 4 } });
    await submit("message", "after crash usage");
    out({ type: "settled", id: config.id, text: "ok", stopReason: "stop", usage: { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 4 } });
    return;
  }
  if (text.includes("BAD_JSON")) {
    process.stdout.write("not-json\n");
    return;
  }
  if (text.includes("BAD_SCHEMA")) {
    out({ type: "settled", id: config.id, text: "bad schema", stopReason: 42 });
    return;
  }
  if (text.includes("DUPLICATE_READY")) {
    out(readyEvent);
    return;
  }
  if (text.includes("PARTIAL_FRAME")) {
    process.stdout.write('{"type":"settled"');
    return;
  }
  if (text.includes("DELAY_CLOSE")) return;
  if (text.includes("CANCEL_TEST")) return;
  if (text.includes("STEER_TEST")) {
    if (cmd.brainSteer) {
      return;
    }
    if (!waitingSteer) {
      waitingSteer = true;
      await submit("message", "initial");
    }
    return;
  }
  if (text.includes("PERMANENT_FAIL")) {
    out({ type: "failure", id: config.id, code: "provider_unavailable", message: "permanent upstream failure" });
    return;
  }
  if (text.includes("TRANSIENT_ONCE")) {
    const state = withdrawState();
    if (!state.transientOnce) {
      state.transientOnce = true;
      writeState(state);
      out({ type: "failure", id: config.id, code: "provider_unavailable", message: "temporary upstream failure" });
      return;
    }
    await submit("message", "recovered");
    out({ type: "settled", id: config.id, text: "ok", stopReason: "stop", usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 7 } });
    return;
  }
  if (text.includes("NO_SUBMIT") || text.includes("还没有收到有效的结构化结果")) {
    out({ type: "settled", id: config.id, text: "plain text only", stopReason: "stop" });
    return;
  }
  if (text.includes("SUBMIT_QUESTION")) {
    await submit("question", "need human input");
    out({ type: "settled", id: config.id, text: "ok", stopReason: "stop", usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 3 } });
    return;
  }
  await submit("message", "done:" + (text.split("\n").find((line) => line.startsWith("任务 ID")) ?? "task"));
  out({ type: "settled", id: config.id, text: "ok", stopReason: "stop", usage: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 1, cacheWriteTokens: 2, totalTokens: 14 } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === "open") {
    config = cmd;
    log({ type: "open", config, pid: process.pid });
    mkdirSync(cmd.sessionDirectory, { recursive: true });
    sessionFile = cmd.sessionFile ?? join(cmd.sessionDirectory, cmd.sessionId + ".jsonl");
    const state = withdrawState();
    let skipPersist = false;
    if (state.unpersistedSeedOnce && !state.unpersistedSeedDone) {
      skipPersist = true;
      state.unpersistedSeedDone = true;
      writeState(state);
    }
    if (!skipPersist) {
      const existing = existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : "";
      const seen = new Set();
      for (const row of existing.split("\n").filter(Boolean)) {
        try {
          const entry = JSON.parse(row);
          const messageId = entry.details?.messageId ?? entry.messageId;
          if (messageId) seen.add(messageId);
        } catch {}
      }
      if (!existsSync(sessionFile)) writeFileSync(sessionFile, JSON.stringify({ type: "session", id: cmd.sessionId }) + "\n");
      for (const item of cmd.brainHistory?.entries ?? []) {
        if (seen.has(item.messageId)) continue;
        appendLine(sessionFile, {
          type: "custom_message",
          customType: "sprout_brain_history",
          details: { messageId: item.messageId, role: item.role },
          content: item.text,
        });
        seen.add(item.messageId);
      }
      if (cmd.brainHistory?.seed && !existing.includes("sprout_brain_seed")) {
        appendLine(sessionFile, { type: "custom", customType: "sprout_brain_seed" });
      }
    }
    readyEvent = {
      type: "ready",
      id: cmd.id,
      snapshot: {
        model: cmd.profile.model ?? "fixture/model",
        provider: "fixture",
        thinking: cmd.profile.effort ?? "medium",
        tools: ["sprout_status", "sprout_brain_submit"],
        extensions: [],
        sessionId: cmd.sessionId,
        sessionFile,
        cwd: cmd.cwd,
        sdkVersion: "test",
        brainHistorySeeded: true,
        profile: cmd.profile,
      },
    };
    out(readyEvent);
  } else if (cmd.type === "prompt") {
    void handlePrompt(cmd);
  } else if (cmd.type === "steer") {
    log({ type: "steer", id: cmd.id, messageId: cmd.messageId, text: cmd.text });
    const state = withdrawState();
    if (state.queuedCrashWaiting) {
      state.queuedCrashWaiting = false;
      writeState(state);
      out({ type: "input_queued", id: config.id, messageId: cmd.messageId });
      log({ type: "queued_crash_ready", id: config.id, pid: process.pid, messageId: cmd.messageId });
      return;
    }
    if (state.queuedCrashConsume) {
      state.queuedCrashConsume = false;
      writeState(state);
      appendSteerMarker(cmd.messageId);
      out({ type: "input_consumed", id: config.id, messageId: cmd.messageId });
      void (async () => {
        await submit("message", "replayed:" + cmd.messageId, [cmd.messageId]);
        await settleOk();
      })();
      return;
    }
    if (state.oldSubmitWaiting) {
      state.oldSubmitWaiting = false;
      writeState(state);
      out({ type: "input_queued", id: config.id, messageId: cmd.messageId });
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const response = await submit("message", "OLD_RESULT", []);
        log({ type: "old_submitted", ok: response?.ok, id: config.id });
      })();
      return;
    }
    if (state.oldReplayWaiting) {
      state.oldReplayWaiting = false;
      writeState(state);
      appendSteerMarker(cmd.messageId);
      out({ type: "input_consumed", id: config.id, messageId: cmd.messageId });
      void (async () => {
        await submit("message", "REPLAY_RESULT", [cmd.messageId]);
        await settleOk();
      })();
      return;
    }
    appendSteerMarker(cmd.messageId);
    out({ type: "input_consumed", id: config.id, messageId: cmd.messageId });
    if (waitingSteer) {
      waitingSteer = false;
      steerText = cmd.text;
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        await submit("message", "updated:" + steerText);
        out({ type: "settled", id: config.id, text: "ok", stopReason: "stop", usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5 } });
      })();
    }
  } else if (cmd.type === "close") {
    const state = withdrawState();
    if (state.delayCloseMs) {
      log({ type: "close_received", id: config.id, pid: process.pid });
      setTimeout(() => {
        log({ type: "close_exit", id: config.id, pid: process.pid });
        process.exit(0);
      }, state.delayCloseMs);
    } else {
      process.exit(0);
    }
  } else if (cmd.type === "abort") {
    // cancellation test: close comes next
  }
});
process.on("SIGTERM", () => process.exit(0));
`,
);
chmodSync(runnerPath, 0o755);
process.env.SPROUT_PI_RUNNER = runnerPath;

const { startRuntime, shutdownRuntime } = await import("../src/server/runtime");
const { config } = await import("../src/lib/config");
const { initializeRequestContext } = await import("../src/server/request-context");
const { remoteAgentResponse } = await import("../src/server/remote-agent-gateway");
const { createServer } = await import("node:http");
const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = new Request(`http://127.0.0.1:${config.PORT}${req.url ?? "/"}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    initializeRequestContext(request);
    const response = await remoteAgentResponse(request);
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: String(error) }));
  }
});
const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { db, sqlite } = await import("../src/db");
const { saveMemoryConfig } = await import("../src/domain/memory-config");
const { resolveSkillScope } = await import("../src/server/pi-host/skills");
const { resolveSideRuntime } = await import("../src/server/pi-host/side-runtime");
const { createProject, setProjectLead } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember, removeProjectMember } =
  await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const brain = await import("../src/domain/assistant-brain");
const { registerAssistantTools } = await import("../src/extension/assistant-tools");
const { registerBrainTools } = await import("../src/extension/brain-tools");
const { ASSISTANT_TOOL_SPEC } = await import("../src/contracts/assistant");
const { ASSISTANT_BRAIN_SUBMIT_TOOL } = await import("../src/contracts/assistant-brain");

const ctx = { userId: "m2-human", requestId: "req_m2_0001" };
let counter = 0;

function logEntries(): any[] {
  if (!existsSync(process.env.SPROUT_TEST_BRAIN_LOG!)) return [];
  return readFileSync(process.env.SPROUT_TEST_BRAIN_LOG!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function invokeBrain(secret: string, type: string, input: unknown) {
  const request = new Request("http://127.0.0.1/api/remote/agent", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ version: 2, call: { type, input } }),
  });
  initializeRequestContext(request);
  const response = await remoteAgentResponse(request);
  return { status: response.status, body: await response.json() };
}

function setupAssistant(profileInput: Record<string, string | null> = {}) {
  counter += 1;
  const project = createProject({ name: `M2 project ${counter}` }, ctx);
  const profile = createAgentProfile(
    {
      name: `M2 assistant ${counter}`,
      purpose: "assistant",
      ...(profileInput.model === undefined
        ? { model: "magpie/auto/deepseek-v4.1-flash" }
        : profileInput.model
          ? { model: profileInput.model }
          : {}),
      ...(profileInput.effort === undefined
        ? { effort: "medium" }
        : profileInput.effort
          ? { effort: profileInput.effort }
          : {}),
      ...(profileInput.brainModel ? { brainModel: profileInput.brainModel } : {}),
      ...(profileInput.brainEffort ? { brainEffort: profileInput.brainEffort } : {}),
    },
    ctx,
  );
  const worker = createAgentProfile({ name: `M2 worker ${counter}` }, ctx);
  addProjectMember(project.id, worker.id, ctx);
  addProjectMember(project.id, profile.id, ctx);
  setProjectLead(project.id, worker.id, ctx);
  const dm = chats.createDirectChat(project.id, profile.id, ctx).chat;
  return { project, profile, worker, dm };
}

async function until<T>(
  read: () => T | undefined | null,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== null && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timeout: ${label}`);
}

function taskById(id: string) {
  return brain.getAssistantBrainTask(id);
}

function updateRunnerState(patch: Record<string, unknown>) {
  const statePath = process.env.SPROUT_TEST_BRAIN_STATE!;
  let current: Record<string, unknown> = {};
  if (existsSync(statePath)) {
    try {
      current = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      current = {};
    }
  }
  writeFileSync(statePath, JSON.stringify({ ...current, ...patch }));
}

beforeAll(async () => {
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(ctx.userId, "M2 Human", "m2@test.example");
  await new Promise<void>((resolve) => server.listen(config.PORT, "127.0.0.1", resolve));
  await startRuntime();
});

afterAll(async () => {
  await shutdownRuntime("m2-test-done");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("assistant brain M2 host execution", () => {
  it("seeds public history once, appends new public messages, reuses persistent session, and never writes public messages", async () => {
    const { dm, profile, project } = setupAssistant();
    saveMemoryConfig(
      db,
      { projectId: project.id, provider: "hindsight", enabled: true, revision: 0, settings: {} },
      ctx.userId,
      Date.now(),
    );
    const { resourceCwd } = resolveSkillScope(project.id, ctx);
    const skillDir = join(resourceCwd, ".pi/skills/working-proof");
    mkdirSync(join(resourceCwd, ".git"), { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(
      skillPath,
      "---\nname: working-proof\ndescription: Sprout test fixture\n---\nWorking-side context.\n",
    );
    expect(await resolveSideRuntime("chat", project.id, ctx)).toEqual({
      memory: { state: "disabled" },
      resources: { kind: "disabled" },
    });
    // public conversation history; assistant sender id must match profile id
    chats.sendMessage(dm.id, { senderKind: "human", senderId: ctx.userId, body: "old human" }, ctx);
    sqlite
      .prepare(
        "INSERT INTO message(id, chat_id, sender_kind, sender_id, body, created_at) VALUES (?,?,?,?,?,1)",
      )
      .run("msg_old_assistant", dm.id, "agent", profile.id, "old assistant");
    // internal delegation/workflow message must be excluded from history
    sqlite
      .prepare(
        "INSERT INTO message(id, chat_id, sender_kind, sender_id, body, delegation_id, created_at) VALUES (?,?,?,?,?,?,1)",
      )
      .run("msg_internal_1", dm.id, "delegation_event", "d1", "hidden event", "del_m2_1");
    const publicBefore = (
      sqlite
        .prepare("SELECT count(*) n FROM message WHERE sender_kind <> 'assistant_brain_wake'")
        .get() as { n: number }
    ).n;

    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "normal brief", context: [] });
    const done = await until(() => {
      const t = taskById(queued.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "task completed");
    expect(done.status).toBe("completed");
    expect(done.model).toBe("magpie/auto/deepseek-v4.1-flash");
    expect(done.effort).toBe("medium");

    const results = brain.listAssistantBrainResults(dm.id);
    expect(results).toHaveLength(1);
    expect(results[0]!.result.kind).toBe("message");
    expect(results[0]!.deliveryStatus).toBe("pending");
    expect(results[0]!.result).toEqual({
      kind: "message",
      text: expect.stringContaining("任务 ID"),
    });

    // no public message/channel side effects from brain work
    const afterMessages = (
      sqlite
        .prepare("SELECT count(*) n FROM message WHERE sender_kind <> 'assistant_brain_wake'")
        .get() as { n: number }
    ).n;
    expect(afterMessages).toBe(publicBefore);

    const opens = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === done.brainId,
    );
    expect(opens).toHaveLength(1);
    const open = opens[0]!.config;
    expect(open.side).toBe("working");
    expect(open.profile).toMatchObject({ model: done.model, effort: done.effort });
    expect(open.memory).toEqual({ state: "unavailable", reason: "not_installed" });
    expect(open.resources).toMatchObject({
      kind: "enabled",
      skillPaths: expect.arrayContaining([skillPath]),
    });
    expect(brain.listAssistantBrainAttempts(done.id)[0]?.side).toBe("working");
    expect(open.purpose).toBe("assistant");
    expect(open.brain).toBe(true);
    expect(open.profile.id).toBe(profile.id);
    expect(open.brainHistory.entries.map((e: any) => e.text)).toEqual([
      "old human",
      "old assistant",
    ]);
    expect(JSON.stringify(open.brainHistory)).not.toContain("hidden event");
    expect(open.remote.secret).toBeTruthy();
    const session = sqlite
      .prepare("SELECT * FROM assistant_brain_session WHERE brain_id=?")
      .get(done.brainId) as any;
    expect(session.session_file).toBeTruthy();
    expect(session.seeded_at).toBeTruthy();

    // second task appends only new public message, reuses same session file and no reseed
    chats.sendMessage(dm.id, { senderKind: "human", senderId: ctx.userId, body: "new human" }, ctx);
    const second = brain.enqueueAssistantBrainTask(dm.id, { brief: "second brief", context: [] });
    const done2 = await until(() => {
      const t = taskById(second.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "second task completed");
    expect(done2.status).toBe("completed");
    const opens2 = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === done.brainId,
    );
    expect(opens2).toHaveLength(2);
    expect(opens2[1]!.config.sessionId).toBe(open.sessionId);
    expect(opens2[1]!.config.sessionFile).toBe(session.session_file);
    expect(opens2[1]!.config.brainHistory.seed).toBe(false);
    expect(opens2[1]!.config.brainHistory.entries.map((e: any) => e.text)).toEqual(["new human"]);
  });

  it("supports question results and rejects malformed/no-submit output as permanent failure", async () => {
    const { dm } = setupAssistant();
    const q = brain.enqueueAssistantBrainTask(dm.id, { brief: "SUBMIT_QUESTION", context: [] });
    const doneQ = await until(() => {
      const t = taskById(q.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "question completed");
    expect(doneQ.status).toBe("completed");
    const results = brain.listAssistantBrainResults(dm.id);
    expect(results[0]!.result.kind).toBe("question");
    expect(results[0]!.result.text).toBe("need human input");

    const bad = brain.enqueueAssistantBrainTask(dm.id, { brief: "NO_SUBMIT", context: [] });
    const doneBad = await until(
      () => {
        const t = taskById(bad.id);
        return t.status === "failed" || t.status === "completed" ? t : undefined;
      },
      "malformed failed",
      20_000,
    );
    expect(doneBad.status).toBe("failed");
    expect(doneBad.errorCode).toBe("invalid_result");
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(1);
  });

  it("retries transient failure and uses snapshot model/effort", async () => {
    const { dm, profile } = setupAssistant({
      brainModel: "magpie/auto/deepseek-v4.1-flash",
      brainEffort: "high",
    });
    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "TRANSIENT_ONCE", context: [] });
    const failedOnce = await until(() => {
      const t = taskById(queued.id);
      return t.status === "retrying" ? t : undefined;
    }, "retrying");
    expect(failedOnce.errorCode).toBe("provider_unavailable");
    expect(failedOnce.attemptCount).toBe(1);
    // move retry due immediately; retry uses snapshot
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at = ? WHERE id = ?")
      .run(Date.now() - 1000, queued.id);
    const done = await until(() => {
      const t = taskById(queued.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "retry completed");
    expect(done.status).toBe("completed");
    expect(done.model).toBe("magpie/auto/deepseek-v4.1-flash");
    expect(done.effort).toBe("high");
    const attempts = sqlite
      .prepare("SELECT * FROM assistant_brain_attempt WHERE task_id=? ORDER BY attempt_number")
      .all(queued.id) as any[];
    expect(attempts).toHaveLength(2);
    expect(
      attempts.every((a) => a.model === "magpie/auto/deepseek-v4.1-flash" && a.effort === "high"),
    ).toBe(true);
    expect(done.usage.totalTokens).toBeGreaterThanOrEqual(7);
    expect(profile.id).toBeTruthy();
    const retryOpens = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === done.brainId,
    );
    expect(retryOpens).toHaveLength(2);
    expect(retryOpens[1]!.config.sessionId).toBe(retryOpens[0]!.config.sessionId);
    expect(retryOpens[1]!.config.brainHistory).toEqual({ seed: false, entries: [], confirmed: [] });
    expect(retryOpens[1]!.config.remote.secret).not.toBe(retryOpens[0]!.config.remote.secret);
    const oldGrant = await invokeBrain(retryOpens[0]!.config.remote.secret, "assistant_observe", {
      projectId: dm.projectId,
      targetProjectId: dm.projectId,
    });
    expect(oldGrant.body.ok).toBe(false);
  });

  it("fails queued task on invalid model resolution without opening a runner or writing results", async () => {
    const { dm } = setupAssistant({ model: "missing/nope" });
    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "invalid config", context: [] });
    const failed = await until(() => {
      const t = taskById(queued.id);
      return t.status === "failed" ? t : undefined;
    }, "invalid config failed");
    expect(failed.errorCode).toBe("invalid_config");
    expect(failed.attemptCount).toBe(1);
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
    const opens = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === failed.brainId,
    );
    expect(opens).toHaveLength(0);
    const attempts = sqlite
      .prepare("SELECT status, error_code, model FROM assistant_brain_attempt WHERE task_id=?")
      .all(queued.id) as any[];
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe("failed");
    expect(attempts[0]!.error_code).toBe("invalid_config");
    expect(attempts[0]!.model).toBe("missing/nope");
  });

  it("stops after bounded retries and fails permanently without results", async () => {
    const { dm } = setupAssistant();
    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "PERMANENT_FAIL", context: [] });
    const bumped = new Set<number>();
    const failed = await until(
      () => {
        const t = taskById(queued.id);
        if (t.status === "failed") return t;
        if (t.status === "retrying" && !bumped.has(t.attemptCount)) {
          bumped.add(t.attemptCount);
          sqlite
            .prepare(
              "UPDATE assistant_brain_task SET next_attempt_at = ? WHERE id = ? AND status = 'retrying'",
            )
            .run(Date.now() - 1000, queued.id);
        }
        return undefined;
      },
      "bounded failure",
      20_000,
    );
    expect(failed.errorCode).toBe("provider_unavailable");
    expect(failed.attemptCount).toBe(3);
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
    const attempts = sqlite
      .prepare(
        "SELECT status, error_code FROM assistant_brain_attempt WHERE task_id=? ORDER BY attempt_number",
      )
      .all(queued.id) as any[];
    expect(attempts).toHaveLength(3);
    expect(
      attempts.every((a) => a.status === "failed" && a.error_code === "provider_unavailable"),
    ).toBe(true);
  });

  it("handles steer in order, rejects completion before new steer, and resubmits", async () => {
    const { dm } = setupAssistant();
    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "STEER_TEST", context: [] });
    await until(() => {
      const t = taskById(queued.id);
      return t.status === "running" ? t : undefined;
    }, "steer task running");
    // wait for initial submit to be recorded
    await until(() => {
      const row = sqlite
        .prepare("SELECT submitted_text FROM assistant_brain_attempt WHERE task_id=?")
        .get(queued.id) as any;
      return row?.submitted_text === "initial" ? row : undefined;
    }, "initial submission");
    const steer = brain.appendAssistantBrainSteer(queued.id, "追加最新要求");
    const done = await until(
      () => {
        const t = taskById(queued.id);
        return t.status === "completed" || t.status === "failed" ? t : undefined;
      },
      "steer completed",
      20_000,
    );
    expect(done.status).toBe("completed");
    const result = brain.listAssistantBrainResults(dm.id)[0]!;
    expect(result.result.kind).toBe("message");
    expect(result.result.text).toContain("updated:");
    expect(result.result.text).toContain("追加最新要求");
    const attempt = sqlite
      .prepare("SELECT * FROM assistant_brain_attempt WHERE task_id=?")
      .get(queued.id) as any;
    expect(attempt.consumed_steer_sequence).toBe(1);
    expect(attempt.applied_steer_sequence).toBe(1);
    const steerRow = sqlite
      .prepare("SELECT * FROM assistant_brain_steer WHERE task_id=?")
      .get(queued.id) as any;
    expect(steerRow.delivered_at).toBeTruthy();
    const logs = logEntries().filter((e) => e.type === "steer" && e.messageId === steer.id);
    expect(logs).toHaveLength(1);
  });

  it("cancels running task silently and advances FIFO queue; queued cancellation does not touch active", async () => {
    const { dm } = setupAssistant();
    const first = brain.enqueueAssistantBrainTask(dm.id, { brief: "CANCEL_TEST", context: [] });
    const second = brain.enqueueAssistantBrainTask(dm.id, { brief: "normal second", context: [] });
    await until(() => {
      const t = taskById(first.id);
      return t.status === "running" ? t : undefined;
    }, "first running");
    // cancel queued second while first active
    const cancelledSecond = brain.cancelAssistantBrainTask(second.id, "user");
    expect(cancelledSecond.status).toBe("cancelled");
    const cancelledFirst = brain.cancelAssistantBrainTask(first.id, "user");
    expect(cancelledFirst.status).toBe("cancelled");
    await until(() => {
      const a = sqlite
        .prepare("SELECT status FROM assistant_brain_attempt WHERE task_id=?")
        .get(first.id) as any;
      return a?.status === "cancelled" ? a : undefined;
    }, "first attempt cancelled");
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
    const third = brain.enqueueAssistantBrainTask(dm.id, { brief: "after cancel", context: [] });
    const done = await until(() => {
      const t = taskById(third.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "next task completed");
    expect(done.status).toBe("completed");
    expect(taskById(second.id).status).toBe("cancelled");
  });

  it("runs multiple assistant DMs in parallel and stops archived DM silently", async () => {
    const a = setupAssistant();
    const b = setupAssistant();
    const started = Date.now();
    const ta = brain.enqueueAssistantBrainTask(a.dm.id, { brief: "CANCEL_TEST", context: [] });
    const tb = brain.enqueueAssistantBrainTask(b.dm.id, { brief: "normal parallel", context: [] });
    const doneB = await until(() => {
      const t = taskById(tb.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "parallel B done");
    expect(doneB.status).toBe("completed");
    // A is still running while B completed: not globally serialized
    expect(taskById(ta.id).status).toBe("running");
    expect(Date.now() - started).toBeLessThan(10_000);
    const sessionRows = sqlite
      .prepare(
        "SELECT brain_id, session_file FROM assistant_brain_session WHERE brain_id IN (?, ?)",
      )
      .all(taskById(ta.id).brainId, taskById(tb.id).brainId) as {
      brain_id: string;
      session_file: string;
    }[];
    expect(sessionRows).toHaveLength(2);
    expect(new Set(sessionRows.map((r) => r.session_file)).size).toBe(2);
    // archive A -> cancels silently
    sqlite.prepare("UPDATE chat SET archived_at = ? WHERE id = ?").run(Date.now(), a.dm.id);
    await until(() => {
      const t = taskById(ta.id);
      return t.status === "cancelled" ? t : undefined;
    }, "archived task cancelled");
    expect(brain.listAssistantBrainResults(a.dm.id)).toHaveLength(0);
  });

  it("enforces brain tool whitelist and attempt-scoped grant boundaries", async () => {
    const { dm, profile, project, worker } = setupAssistant();
    const workerDm = chats.createDirectChat(project.id, worker.id, ctx).chat;
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "CANCEL_TEST", context: [] });
    await until(() => taskById(task.id).status === "running", "auth task running");
    const open = await until(
      () =>
        logEntries().find(
          (e) => e.type === "open" && e.config.instanceId === taskById(task.id).brainId,
        ),
      "brain grant opened",
    );
    const secret = open.config.remote.secret as string;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // tool registry whitelist: observe/propose/watch + submit; no worker tools and no chat-side brain control tool.
    const registered = new Map<string, string>();
    registerAssistantTools(
      { registerTool: (tool: { name: string }) => registered.set(tool.name, tool.name) } as any,
      {} as any,
      { exclude: new Set(["sprout_assistant_brain"]) },
    );
    registerBrainTools(
      { registerTool: (tool: { name: string }) => registered.set(tool.name, tool.name) } as any,
      {} as any,
    );
    expect([...registered.keys()].sort()).toEqual(
      [
        "sprout_assistant_observe",
        "sprout_assistant_propose",
        "sprout_assistant_watch",
        ASSISTANT_BRAIN_SUBMIT_TOOL,
      ].sort(),
    );
    expect(registered.has("sprout_assistant_brain")).toBe(false);
    expect(Object.keys(ASSISTANT_TOOL_SPEC)).not.toContain("sprout_assistant_brain");
    const legacySubmit = await invokeBrain(secret, "assistant_brain_submit", {
      projectId: project.id,
      kind: "message",
      text: "legacy submission",
    });
    expect(legacySubmit.body.ok).toBe(false);
    const forgedSubmit = await invokeBrain(secret, "assistant_brain_submit", {
      projectId: project.id,
      kind: "message",
      text: "forged submission",
      contextSteerMessageIds: ["abs_ffffffff"],
    });
    expect(forgedSubmit.body.ok).toBe(false);
    // allowed observe
    const observed = await invokeBrain(secret, "assistant_observe", {
      projectId: project.id,
      targetProjectId: project.id,
    });
    expect(observed.status).toBe(200);
    expect(observed.body.ok).toBe(true);
    // propose creates a pending Human-confirmed proposal and no public message
    const beforeMessages = (
      sqlite
        .prepare("SELECT count(*) n FROM message WHERE sender_kind <> 'assistant_brain_wake'")
        .get() as { n: number }
    ).n;
    const proposed = await invokeBrain(secret, "assistant_propose", {
      projectId: project.id,
      target: { kind: "project_lead", projectId: project.id },
      body: "Investigate and report back",
    });
    expect(proposed.status).toBe(200);
    expect(proposed.body.ok).toBe(true);
    const proposal = sqlite
      .prepare(
        "SELECT status, source_brain_task_id, source_brain_attempt_id FROM assistant_proposal WHERE assistant_chat_id=?",
      )
      .get(dm.id) as {
      status: string;
      source_brain_task_id: string;
      source_brain_attempt_id: string;
    };
    expect(proposal.status).toBe("pending");
    expect(proposal.source_brain_task_id).toBe(task.id);
    expect(proposal.source_brain_attempt_id).toBeTruthy();
    expect(
      (
        sqlite
          .prepare("SELECT count(*) n FROM message WHERE sender_kind <> 'assistant_brain_wake'")
          .get() as { n: number }
      ).n,
    ).toBe(beforeMessages);
    // allowed watch stop path (no new consent needed)
    const watched = await invokeBrain(secret, "assistant_watch", {
      projectId: project.id,
      targetProjectId: project.id,
      chatId: workerDm.id,
      active: false,
    });
    expect(watched.status).toBe(200);
    expect(watched.body.ok).toBe(true);
    // cross-project / unauthorized secret is rejected
    const other = setupAssistant();
    const cross = await invokeBrain(secret, "assistant_observe", {
      projectId: other.project.id,
      targetProjectId: other.project.id,
    });
    expect(cross.body.ok).toBe(false);
    const forged = await invokeBrain("A".repeat(43), "assistant_observe", {
      projectId: project.id,
      targetProjectId: project.id,
    });
    expect(forged.body.ok).toBe(false);
    // brain grant cannot call chat-side control/worker calls
    const workerCall = await invokeBrain(secret, "chat_send", {
      projectId: project.id,
      chatId: workerDm.id,
      body: "not allowed",
    });
    expect(workerCall.body.ok).toBe(false);
    // cancellation ends the attempt and revokes the grant
    brain.cancelAssistantBrainTask(task.id, "user");
    await until(
      () =>
        sqlite.prepare("SELECT status FROM assistant_brain_attempt WHERE task_id=?").get(task.id)
          ?.status === "cancelled",
      "auth task attempt cancelled",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const revoked = await invokeBrain(secret, "assistant_observe", {
      projectId: project.id,
      targetProjectId: project.id,
    });
    expect(revoked.body.ok).toBe(false);
    const late = await invokeBrain(secret, "assistant_brain_submit", {
      projectId: project.id,
      kind: "message",
      text: "late result after cancellation",
    });
    expect(late.body.ok).toBe(false);
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
    expect(profile.id).toBeTruthy();
  });

  it("recovers an orphaned running attempt on scheduler tick without duplicate seed or result", async () => {
    const { dm, profile } = setupAssistant();
    chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "before recovery" },
      ctx,
    );
    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "recover me", context: [] });
    const claimed = brain.claimNextAssistantBrainTask(dm.id, new Date(), {
      model: "magpie/auto/deepseek-v4.1-flash",
      effort: "medium",
    })!;
    expect(claimed.task.id).toBe(queued.id);
    const { claimAssistantBrainAttemptExecutor } =
      await import("../src/domain/assistant-brain-runtime");
    expect(
      claimAssistantBrainAttemptExecutor(
        claimed.attempt.id,
        claimed.task.id,
        "sprout-brain:999999:orphan",
      ),
    ).toBe(true);
    // scheduler sees dead executor pid and recovers to retrying; next tick retries after due.
    sqlite
      .prepare("UPDATE assistant_brain_attempt SET executor_heartbeat_at = 1 WHERE id = ?")
      .run(claimed.attempt.id);
    const recovered = await until(() => {
      const t = taskById(queued.id);
      return t.status === "retrying" || t.status === "completed" || t.status === "failed"
        ? t
        : undefined;
    }, "orphan recovered");
    if (recovered.status === "retrying") {
      sqlite
        .prepare("UPDATE assistant_brain_task SET next_attempt_at = ? WHERE id = ?")
        .run(Date.now() - 1000, queued.id);
    }
    const done = await until(() => {
      const t = taskById(queued.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "recovered task completed");
    expect(done.status).toBe("completed");
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(1);
    const opens = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === done.brainId,
    );
    expect(opens).toHaveLength(1);
    expect(opens[0]!.config.brainHistory.seed).toBe(true);
    expect(opens[0]!.config.brainHistory.entries.map((e: any) => e.text)).toEqual([
      "before recovery",
    ]);
    expect(profile.id).toBeTruthy();
  });

  it("persists host-resolved model and effort on first claim and reuses snapshot", async () => {
    const { dm } = setupAssistant({ model: null, effort: null });
    const queued = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "resolved snapshot",
      context: [],
    });
    expect(queued.model).toBeNull();
    expect(queued.effort).toBeNull();
    const claimed = brain.claimNextAssistantBrainTask(dm.id, new Date(), {
      model: "resolved/model",
      effort: "high",
    })!;
    expect(claimed.task.model).toBe("resolved/model");
    expect(claimed.task.effort).toBe("high");
    expect(claimed.attempt.model).toBe("resolved/model");
    expect(claimed.attempt.effort).toBe("high");
    // task snapshot is now fixed; a retry start reuses it
    const failed = brain.failAssistantBrainAttempt(
      claimed.task.id,
      {
        attemptNumber: 1,
        failure: { code: "runner_interrupted", message: "temporary", transient: true },
        consumedSteerSequence: 0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
        },
      },
      new Date(Date.now() + 1_000),
    );
    expect(failed.outcome).toBe("retrying");
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at = ? WHERE id = ?")
      .run(Date.now() - 1000, queued.id);
    const started = brain.startAssistantBrainAttempt(queued.id, new Date());
    expect(started.task.model).toBe("resolved/model");
    expect(started.task.effort).toBe("high");
    expect(started.attempt.model).toBe("resolved/model");
    expect(started.attempt.effort).toBe("high");
    // clean up so scheduler doesn't try to run the invalid fixture model
    brain.cancelAssistantBrainTask(queued.id, "user");
  });

  it("stops running task when assistant is removed and can reuse session after re-add", async () => {
    const { dm, profile, project } = setupAssistant();
    const first = brain.enqueueAssistantBrainTask(dm.id, { brief: "CANCEL_TEST", context: [] });
    await until(() => taskById(first.id).status === "running", "remove test running");
    removeProjectMember(project.id, profile.id, ctx);
    await until(() => taskById(first.id).status === "cancelled", "removed task cancelled");
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
    // re-add and run a new task; brain session file identity should be reusable
    addProjectMember(project.id, profile.id, ctx);
    const second = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "reused after re-add",
      context: [],
    });
    const done = await until(() => {
      const t = taskById(second.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "re-added task completed");
    expect(done.status).toBe("completed");
    const sessions = sqlite.prepare("SELECT count(*) n FROM assistant_brain_session").get() as {
      n: number;
    };
    expect(sessions.n).toBeGreaterThan(0);
  });
});

describe("assistant brain M2 review regressions", () => {
  it("binds submit watermark to actual steer consumption and replays unconsumed steer after runner crash", async () => {
    updateRunnerState({ oldCrashRuns: 0, oldSubmitWaiting: false, oldReplayWaiting: false });
    const { dm } = setupAssistant();
    const queued = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "OLD_SUBMIT_CRASH",
      context: [],
    });
    await until(
      () =>
        logEntries().some(
          (e) => e.type === "prompt" && String(e.text).includes("OLD_SUBMIT_CRASH"),
        ),
      "old submit prompt started",
    );
    const attemptsBefore = brain.listAssistantBrainAttempts(queued.id);
    const attempt1 = attemptsBefore[0]!;
    const promptLog = logEntries().find(
      (e) =>
        e.type === "prompt" &&
        e.attemptId === attempt1.id &&
        String(e.text).includes("OLD_SUBMIT_CRASH"),
    )!;
    const steer = brain.appendAssistantBrainSteer(queued.id, "must be handled before completion");
    await until(
      () => logEntries().some((e) => e.type === "old_submitted" && e.id === attempt1.id),
      "old submit generated after steer queued",
    );
    const attemptRow = sqlite
      .prepare(
        "SELECT status, consumed_steer_sequence, submitted_steer_sequence, submitted_text FROM assistant_brain_attempt WHERE id=?",
      )
      .get(attempt1.id) as any;
    const steerRow = sqlite
      .prepare("SELECT delivered_at FROM assistant_brain_steer WHERE id=?")
      .get(steer.id) as any;
    expect(attemptRow.status).toBe("running");
    expect(attemptRow.consumed_steer_sequence).toBe(0);
    expect(attemptRow.submitted_steer_sequence).toBe(0);
    expect(attemptRow.submitted_text).toBe("OLD_RESULT");
    expect(steerRow.delivered_at).toBeNull();
    expect(taskById(queued.id).status).toBe("running");

    process.kill(Number(promptLog.pid), "SIGKILL");
    await until(() => taskById(queued.id).status === "retrying", "crashed old attempt retrying");
    expect(
      sqlite.prepare("SELECT delivered_at FROM assistant_brain_steer WHERE id=?").get(steer.id)
        ?.delivered_at,
    ).toBeNull();
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, queued.id);
    const done = await until(() => {
      const t = taskById(queued.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "replayed steer task completed");
    expect(done.status).toBe("completed");
    const attempts = brain.listAssistantBrainAttempts(queued.id);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.status).toBe("failed");
    expect(attempts[1]!.status).toBe("succeeded");
    expect(attempts[1]!.consumedSteerSequence).toBe(1);
    const replaySteer = sqlite
      .prepare("SELECT delivered_at FROM assistant_brain_steer WHERE id=?")
      .get(steer.id) as any;
    expect(replaySteer.delivered_at).not.toBeNull();
    expect(brain.listAssistantBrainResults(dm.id)[0]!.result).toEqual({
      kind: "message",
      text: "REPLAY_RESULT",
    });
  });

  it("reconciles an upgraded delivered watermark against the missing durable steer instead of skipping it", async () => {
    updateRunnerState({ queuedCrashWaiting: false, queuedCrashConsume: false, queuedCrashRuns: 0 });
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "QUEUED_STEER_CRASH" });
    const attempt = await until(() => brain.listAssistantBrainAttempts(task.id)[0], "old attempt");
    const promptLog = await until(
      () => logEntries().find((e) => e.type === "prompt" && e.attemptId === attempt.id),
      "old attempt prompting",
    );
    const steer = brain.appendAssistantBrainSteer(task.id, "upgrade replay");
    await until(
      () => logEntries().find((e) => e.type === "queued_crash_ready" && e.messageId === steer.id),
      "legacy delivery queued",
    );
    const { markAssistantBrainSteerConsumed } =
      await import("../src/domain/assistant-brain-runtime");
    // Simulate the prior implementation acknowledging delivery before the SDK persisted it.
    markAssistantBrainSteerConsumed(steer.id, task.id, attempt.id, steer.sequence, new Date());
    expect(
      (
        sqlite
          .prepare("SELECT delivered_at FROM assistant_brain_steer WHERE id=?")
          .get(steer.id) as { delivered_at: number | null }
      ).delivered_at,
    ).not.toBeNull();
    process.kill(Number(promptLog.pid), "SIGKILL");
    await until(() => taskById(task.id).status === "retrying", "legacy attempt recovered");
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, task.id);
    await until(() => taskById(task.id).status === "completed", "missing durable steer replayed");
    const result = brain.listAssistantBrainResults(dm.id);
    expect(result).toHaveLength(1);
    expect(result[0]!.result.text).toBe(`replayed:${steer.id}`);
    expect(brain.listAssistantBrainAttempts(task.id)[1]!.consumedSteerSequence).toBe(1);
  });

  it("replays a steer after the runner is killed immediately on its queued receipt", async () => {
    updateRunnerState({ queuedCrashWaiting: false, queuedCrashConsume: false, queuedCrashRuns: 0 });
    const { dm } = setupAssistant();
    const queued = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "QUEUED_STEER_CRASH",
      context: [],
    });
    const promptLog = await until(
      () =>
        logEntries().find(
          (e) =>
            e.type === "prompt" &&
            e.attemptId === brain.listAssistantBrainAttempts(queued.id)[0]?.id &&
            String(e.text).includes("QUEUED_STEER_CRASH"),
        ),
      "queued crash prompt started",
    );
    const steer = brain.appendAssistantBrainSteer(queued.id, "consume after recovery");
    const queuedLog = await until(
      () => logEntries().find((e) => e.type === "queued_crash_ready" && e.messageId === steer.id),
      "queued receipt observed",
    );
    expect(queuedLog.pid).toBe(promptLog.pid);
    const queuedRow = sqlite
      .prepare("SELECT delivered_at FROM assistant_brain_steer WHERE id=?")
      .get(steer.id) as any;
    expect(queuedRow.delivered_at).toBeNull();
    expect(brain.listAssistantBrainAttempts(queued.id)[0]!.consumedSteerSequence).toBe(0);

    process.kill(Number(promptLog.pid), "SIGKILL");
    await until(() => taskById(queued.id).status === "retrying", "queued crash attempt retrying");
    expect(
      (
        sqlite
          .prepare("SELECT delivered_at FROM assistant_brain_steer WHERE id=?")
          .get(steer.id) as any
      ).delivered_at,
    ).toBeNull();
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, queued.id);
    const done = await until(() => {
      const t = taskById(queued.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "queued crash task completed");
    expect(done.status).toBe("completed");
    const attempts = brain.listAssistantBrainAttempts(queued.id);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.status).toBe("succeeded");
    expect(attempts[1]!.consumedSteerSequence).toBe(1);
    expect(brain.listAssistantBrainResults(dm.id)[0]!.result).toEqual({
      kind: "message",
      text: `replayed:${steer.id}`,
    });
  });

  it("keeps the persistent session writer exclusive until a cancelled runner actually exits", async () => {
    updateRunnerState({ delayCloseMs: 500 });
    try {
      const { dm } = setupAssistant();
      const before = logEntries().length;
      const first = brain.enqueueAssistantBrainTask(dm.id, { brief: "DELAY_CLOSE", context: [] });
      await until(() => {
        const attempt = brain.listAssistantBrainAttempts(first.id)[0];
        return (
          taskById(first.id).status === "running" &&
          attempt !== undefined &&
          logEntries()
            .slice(before)
            .some((e) => e.type === "prompt" && e.id === attempt.id)
        );
      }, "slow close runner active");
      const attemptId = brain.listAssistantBrainAttempts(first.id)[0]!.id;
      brain.cancelAssistantBrainTask(first.id, "user");
      const second = brain.enqueueAssistantBrainTask(dm.id, {
        brief: "after delayed close",
        context: [],
      });
      const done = await until(() => {
        const t = taskById(second.id);
        return t.status === "completed" || t.status === "failed" ? t : undefined;
      }, "second task completed after close");
      expect(done.status).toBe("completed");
      const entries = logEntries().slice(before);
      const closeExit = entries.findIndex((e) => e.type === "close_exit" && e.id === attemptId);
      const secondOpen = entries.findIndex(
        (e) =>
          e.type === "open" &&
          e.config.instanceId === done.brainId &&
          e.config.brainHistory !== undefined,
      );
      const opens = entries.filter(
        (e) => e.type === "open" && e.config.instanceId === done.brainId,
      );
      expect(closeExit).toBeGreaterThanOrEqual(0);
      expect(opens).toHaveLength(2);
      const secondOpenIndex = entries.indexOf(opens[1]!);
      expect(secondOpen).toBeGreaterThanOrEqual(0);
      expect(secondOpenIndex).toBeGreaterThan(closeExit);
    } finally {
      updateRunnerState({ delayCloseMs: 0 });
    }
  });

  it("does not confirm seed/history until the session file is durable and replays without loss or duplication", async () => {
    updateRunnerState({
      unpersistedSeedOnce: true,
      unpersistedSeedDone: false,
      crashOnPromptOnce: false,
    });
    const first = setupAssistant();
    const steerHistory = chats.sendMessage(
      first.dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "durable history" },
      ctx,
    );
    expect(steerHistory).toBeTruthy();
    const task1 = brain.enqueueAssistantBrainTask(first.dm.id, {
      brief: "SEED_DELAY",
      context: [],
    });
    await until(() => taskById(task1.id).status === "retrying", "unpersisted seed rejected");
    const attempts1 = brain.listAssistantBrainAttempts(task1.id);
    expect(attempts1).toHaveLength(1);
    expect(attempts1[0]!.status).toBe("failed");
    expect(attempts1[0]!.errorCode).toBe("session_open_failed");
    const session1 = sqlite
      .prepare("SELECT * FROM assistant_brain_session WHERE brain_id=?")
      .get(task1.brainId) as any;
    expect(session1.seeded_at).toBeNull();
    expect(session1.history_cursor).toBeNull();
    expect(session1.history_synced_at).toBeNull();
    const opens1 = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === task1.brainId,
    );
    expect(opens1).toHaveLength(1);
    expect(existsSync(opens1[0]!.config.sessionFile)).toBe(false);
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, task1.id);
    const done1 = await until(() => {
      const t = taskById(task1.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "seed replay completed");
    expect(done1.status).toBe("completed");
    expect(done1.attemptCount).toBe(2);
    const opens2 = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === task1.brainId,
    );
    expect(opens2).toHaveLength(2);
    expect(opens2[1]!.config.sessionId).toBe(opens1[0]!.config.sessionId);
    const persisted1 = sqlite
      .prepare("SELECT * FROM assistant_brain_session WHERE brain_id=?")
      .get(task1.brainId) as any;
    expect(persisted1.seeded_at).not.toBeNull();
    expect(persisted1.session_file).toBe(
      join(opens1[0]!.config.sessionDirectory, `${opens1[0]!.config.sessionId}.jsonl`),
    );
    const lines1 = readFileSync(persisted1.session_file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines1.filter((e) => e.type === "session")).toHaveLength(1);
    expect(lines1.filter((e) => e.customType === "sprout_brain_seed")).toHaveLength(1);
    const hist1 = lines1
      .filter((e) => e.customType === "sprout_brain_history")
      .map((e) => e.details.messageId);
    expect(new Set(hist1).size).toBe(hist1.length);
    expect(hist1.length).toBeGreaterThan(0);

    updateRunnerState({ crashOnPromptOnce: true });
    const second = setupAssistant();
    chats.sendMessage(
      second.dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "crash durable history" },
      ctx,
    );
    const task2 = brain.enqueueAssistantBrainTask(second.dm.id, {
      brief: "SEED_CRASH",
      context: [],
    });
    await until(() => taskById(task2.id).status === "retrying", "crashed prompt retrying");
    const opensCrash = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === task2.brainId,
    );
    expect(opensCrash).toHaveLength(1);
    const expectedCrashFile = join(
      opensCrash[0]!.config.sessionDirectory,
      `${opensCrash[0]!.config.sessionId}.jsonl`,
    );
    expect(existsSync(expectedCrashFile)).toBe(true);
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, task2.id);
    const done2 = await until(() => {
      const t = taskById(task2.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "crash replay completed");
    expect(done2.status).toBe("completed");
    const opensReplay = logEntries().filter(
      (e) => e.type === "open" && e.config.instanceId === task2.brainId,
    );
    expect(opensReplay).toHaveLength(2);
    expect(opensReplay[1]!.config.sessionId).toBe(opensCrash[0]!.config.sessionId);
    expect(opensReplay[1]!.config.brainHistory.seed).toBe(false);
    const session2 = sqlite
      .prepare("SELECT * FROM assistant_brain_session WHERE brain_id=?")
      .get(task2.brainId) as any;
    const lines2 = readFileSync(session2.session_file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines2.filter((e) => e.type === "session")).toHaveLength(1);
    expect(lines2.filter((e) => e.customType === "sprout_brain_seed")).toHaveLength(1);
    const hist2 = lines2
      .filter((e) => e.customType === "sprout_brain_history")
      .map((e) => e.details.messageId);
    expect(new Set(hist2).size).toBe(hist2.length);
    expect(hist2.length).toBeGreaterThan(0);
  });

  it("records preflight model resolution failure with nullable snapshot and advances the queue", async () => {
    const { createAssistantBrainScheduler } =
      await import("../src/server/assistant-brain-scheduler");
    let calls = 0;
    const scheduler = createAssistantBrainScheduler({
      pollMs: 600_000,
      onError: () => {},
      resolveHostModel: async () => {
        calls += 1;
        if (calls === 1) throw new Error("缺少凭据");
        return { model: "resolved/model", effort: "high" };
      },
    });
    try {
      const { dm } = setupAssistant({ model: null, effort: null });
      const first = brain.enqueueAssistantBrainTask(dm.id, {
        brief: "null model preflight",
        context: [],
      });
      expect(first.model).toBeNull();
      expect(first.effort).toBeNull();
      void scheduler.tick().catch(() => {});
      const failed = await until(() => {
        const t = taskById(first.id);
        return t.status === "failed" ? t : undefined;
      }, "preflight failed");
      expect(failed.errorCode).toBe("invalid_config");
      expect(failed.attemptCount).toBe(1);
      expect(failed.model).toBeNull();
      expect(failed.effort).toBeNull();
      const attempts = brain.listAssistantBrainAttempts(first.id);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        status: "failed",
        model: null,
        effort: null,
        errorCode: "invalid_config",
      });
      expect(
        logEntries().filter((e) => e.type === "open" && e.config.instanceId === failed.brainId),
      ).toHaveLength(0);
      expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);

      const next = brain.enqueueAssistantBrainTask(dm.id, {
        brief: "after preflight failure",
        context: [],
      });
      await scheduler.tick();
      const done = await until(() => {
        const t = taskById(next.id);
        return t.status === "completed" || t.status === "failed" ? t : undefined;
      }, "next queued completed");
      expect(done.status).toBe("completed");
      expect(done.model).toBe("resolved/model");
      expect(done.effort).toBe("high");

      const partial = setupAssistant({ model: null, brainModel: "resolved/partial-model" });
      const partialTask = brain.enqueueAssistantBrainTask(partial.dm.id, {
        brief: "partial null preflight",
        context: [],
      });
      expect(partialTask.model).toBe("resolved/partial-model");
      expect(partialTask.effort).toBeNull();
      const failedPartial = brain.failAssistantBrainQueuedTask(partialTask.id, {
        code: "invalid_config",
        message: "只解析出模型",
        transient: false,
      });
      expect(failedPartial.task.status).toBe("failed");
      expect(failedPartial.attempt).toMatchObject({
        status: "failed",
        model: "resolved/partial-model",
        effort: null,
      });
    } finally {
      await scheduler.stop();
    }
  });

  it("recovers only the stale attempt lease without killing unrelated or shared-PID services", async () => {
    const { createAssistantBrainScheduler } =
      await import("../src/server/assistant-brain-scheduler");
    const { claimAssistantBrainAttemptExecutor } =
      await import("../src/domain/assistant-brain-runtime");
    const first = setupAssistant();
    const second = setupAssistant();
    const taskA = brain.enqueueAssistantBrainTask(first.dm.id, {
      brief: "stale lease A",
      context: [],
    });
    const claimA = brain.claimNextAssistantBrainTask(first.dm.id, new Date(), {
      model: taskA.model!,
      effort: taskA.effort!,
    })!;
    expect(claimA.task.id).toBe(taskA.id);
    expect(
      claimAssistantBrainAttemptExecutor(
        claimA.attempt.id,
        claimA.task.id,
        `sprout-brain:${process.pid}:stale`,
      ),
    ).toBe(true);
    sqlite
      .prepare("UPDATE assistant_brain_attempt SET executor_heartbeat_at=? WHERE id=?")
      .run(Date.now() - 60_000, claimA.attempt.id);

    const taskB = brain.enqueueAssistantBrainTask(second.dm.id, {
      brief: "fresh lease B",
      context: [],
    });
    const claimB = brain.claimNextAssistantBrainTask(second.dm.id, new Date(), {
      model: taskB.model!,
      effort: taskB.effort!,
    })!;
    const freshExecutor = `sprout-brain:${process.pid}:fresh`;
    expect(
      claimAssistantBrainAttemptExecutor(claimB.attempt.id, claimB.task.id, freshExecutor),
    ).toBe(true);
    const freshHeartbeat = Date.now();
    sqlite
      .prepare("UPDATE assistant_brain_attempt SET executor_heartbeat_at=? WHERE id=?")
      .run(freshHeartbeat, claimB.attempt.id);

    const s1 = createAssistantBrainScheduler({
      pollMs: 25,
      heartbeatMs: 1000,
      leaseStaleMs: 5000,
      onError: () => {},
    });
    const s2 = createAssistantBrainScheduler({
      pollMs: 25,
      heartbeatMs: 1000,
      leaseStaleMs: 5000,
      onError: () => {},
    });
    s1.start();
    s2.start();
    try {
      const recovered = await until(() => {
        const t = taskById(taskA.id);
        return t.status === "retrying" ? t : undefined;
      }, "stale attempt recovered");
      expect(recovered.errorCode).toBe("runner_interrupted");
      expect(() => process.kill(process.pid, 0)).not.toThrow();
      const attemptA = brain.listAssistantBrainAttempts(taskA.id)[0]!;
      expect(attemptA.status).toBe("failed");
      expect(attemptA.errorCode).toBe("runner_interrupted");
      expect(taskById(taskB.id).status).toBe("running");
      const attemptB = sqlite
        .prepare(
          "SELECT status, executor_id, executor_heartbeat_at FROM assistant_brain_attempt WHERE id=?",
        )
        .get(claimB.attempt.id) as any;
      expect(attemptB.status).toBe("running");
      expect(attemptB.executor_id).toBe(freshExecutor);
      expect(attemptB.executor_heartbeat_at).toBe(freshHeartbeat);
    } finally {
      await Promise.all([s1.stop(), s2.stop()]);
      try {
        brain.cancelAssistantBrainTask(taskA.id, "user");
      } catch {}
      try {
        brain.cancelAssistantBrainTask(taskB.id, "user");
      } catch {}
    }
  });

  it("re-resolves after queue head changes during async model resolution and applies the new snapshot to the new task", async () => {
    const { createAssistantBrainScheduler } =
      await import("../src/server/assistant-brain-scheduler");
    let calls = 0;
    let trackedProfileId = "";
    let releaseFirst!: (value: { model: string; effort: string }) => void;
    const resolvedInputs: string[] = [];
    const scheduler = createAssistantBrainScheduler({
      pollMs: 600_000,
      onError: () => {},
      resolveHostModel: async (input) => {
        if (input.profile.id !== trackedProfileId) {
          return { model: input.model ?? "resolved/other", effort: input.effort ?? "low" };
        }
        calls += 1;
        resolvedInputs.push(`${input.model ?? "null"}/${input.effort ?? "null"}`);
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { model: "resolved/model-b", effort: "high" };
      },
    });
    try {
      const { dm, profile } = setupAssistant({ model: null, effort: null });
      trackedProfileId = profile.id;
      const taskA = brain.enqueueAssistantBrainTask(dm.id, {
        brief: "cancelled while resolving A",
        context: [],
      });
      void scheduler.tick().catch(() => {});
      expect(calls).toBe(1);
      brain.cancelAssistantBrainTask(taskA.id, "user");
      const taskB = brain.enqueueAssistantBrainTask(dm.id, {
        brief: "must use B resolution",
        context: [],
      });
      releaseFirst({ model: "resolved/model-a", effort: "low" });
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      expect(calls).toBeGreaterThanOrEqual(2);
      const attemptB = await until(
        () => brain.listAssistantBrainAttempts(taskB.id)[0],
        "task B attempt",
      );
      expect(attemptB.model).toBe("resolved/model-b");
      expect(attemptB.effort).toBe("high");
      expect(brain.listAssistantBrainAttempts(taskA.id)).toHaveLength(0);
      expect(taskById(taskA.id).status).toBe("cancelled");
      expect(resolvedInputs).toHaveLength(2);
      const done = await until(() => {
        const t = taskById(taskB.id);
        return t.status === "completed" || t.status === "failed" ? t : undefined;
      }, "task B completed");
      expect(done.status).toBe("completed");
      expect(done.model).toBe("resolved/model-b");
      expect(done.effort).toBe("high");
    } finally {
      await scheduler.stop();
    }
  });

  it("fails attempts on invalid runner protocol messages without leaving the queue blocked", async () => {
    const { dm } = setupAssistant();
    for (const brief of ["BAD_JSON", "BAD_SCHEMA", "DUPLICATE_READY", "PARTIAL_FRAME"]) {
      const bad = brain.enqueueAssistantBrainTask(dm.id, { brief, context: [] });
      const failed = await until(
        () => {
          const t = taskById(bad.id);
          return t.status === "failed" || t.status === "completed" ? t : undefined;
        },
        `${brief} finalized`,
        20_000,
      );
      expect(failed.status).toBe("failed");
      expect(failed.errorCode).toBe("runner_protocol_error");
      const attempt = brain.listAssistantBrainAttempts(bad.id)[0]!;
      expect(attempt.status).toBe("failed");
      expect(attempt.errorCode).toBe("runner_protocol_error");
    }
    const healthy = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "healthy after protocol errors",
      context: [],
    });
    const done = await until(() => {
      const t = taskById(healthy.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "healthy task completed");
    expect(done.status).toBe("completed");
  });

  it("replays persisted assistant usage after a failed receipt write and terminal cancellation exactly once", async () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "CANCEL_TEST" });
    const opened = await until(
      () => logEntries().find((e) => e.type === "open" && e.config.brainTaskId === task.id),
      "persistent usage session opened",
    );
    const attempt = await until(
      () => brain.listAssistantBrainAttempts(task.id)[0],
      "usage attempt started",
    );
    const session = await until(
      () =>
        sqlite
          .prepare(
            "SELECT session_file, session_id FROM assistant_brain_session WHERE brain_id=? AND session_file IS NOT NULL",
          )
          .get(task.brainId) as { session_file: string; session_id: string } | undefined,
      "usage session persisted",
    );
    await until(
      () => logEntries().some((e) => e.type === "prompt" && e.attemptId === attempt.id),
      "runner prompting",
    );
    const receiptId = `${session.session_id}:durable-assistant`;
    sqlite.exec(
      `CREATE TRIGGER test_usage_insert_failure BEFORE INSERT ON assistant_brain_usage_receipt WHEN NEW.receipt_id='${receiptId}' BEGIN SELECT RAISE(ABORT, 'fixture receipt write failure'); END;`,
    );
    try {
      const raw = readFileSync(session.session_file, "utf8");
      // This is the SDK entry shape verified by the real runner regression. Simulate
      // the crash window after durable persistence but before any stdout receipt.
      writeFileSync(
        session.session_file,
        raw +
          JSON.stringify({
            id: "durable-assistant",
            type: "message",
            sproutBrainAttemptId: attempt.id,
            message: {
              role: "assistant",
              usage: { input: 8, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
            },
          }) +
          "\n",
      );
      brain.cancelAssistantBrainTask(task.id, "user");
      await until(
        () => taskById(task.id).status === "cancelled",
        "attempt terminal while receipt blocked",
      );
      expect(taskById(task.id).usage.totalTokens).toBe(0);
      expect(
        (
          sqlite
            .prepare("SELECT count(*) n FROM assistant_brain_usage_receipt WHERE attempt_id=?")
            .get(attempt.id) as { n: number }
        ).n,
      ).toBe(0);
      expect(opened.config.sessionId).toBe(session.session_id);
    } finally {
      sqlite.exec("DROP TRIGGER test_usage_insert_failure");
    }
    await until(
      () => taskById(task.id).usage.totalTokens === 10,
      "durable usage recovered after terminal transition",
    );
    const { recordAssistantBrainUsageReceipt } =
      await import("../src/domain/assistant-brain-runtime");
    const usage = {
      inputTokens: 8,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 10,
    };
    expect(
      recordAssistantBrainUsageReceipt(attempt.id, receiptId, usage, new Date())?.totalTokens,
    ).toBe(10);
    expect(() =>
      recordAssistantBrainUsageReceipt(
        attempt.id,
        receiptId,
        { ...usage, totalTokens: 11 },
        new Date(),
      ),
    ).toThrow(/不一致/);
    expect(taskById(task.id).usage.totalTokens).toBe(10);
    expect(brain.listAssistantBrainAttempts(task.id)[0]!.usage.totalTokens).toBe(10);
    expect(
      (
        sqlite
          .prepare("SELECT count(*) n FROM assistant_brain_usage_receipt WHERE attempt_id=?")
          .get(attempt.id) as { n: number }
      ).n,
    ).toBe(1);
  });

  it("persists usage receipts durably across cancel, retry and runner crash without double counting", async () => {
    updateRunnerState({ usageTwoRuns: 0, usageCrashRuns: 0 });
    const cancelCase = setupAssistant();
    const cancelTask = brain.enqueueAssistantBrainTask(cancelCase.dm.id, {
      brief: "USAGE_CANCEL",
      context: [],
    });
    await until(() => {
      const a = brain.listAssistantBrainAttempts(cancelTask.id)[0];
      return a && a.status === "running" && a.usage.totalTokens === 11 ? a : undefined;
    }, "usage receipt persisted");
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(brain.listAssistantBrainAttempts(cancelTask.id)[0]!.usage.totalTokens).toBe(11);
    brain.cancelAssistantBrainTask(cancelTask.id, "user");
    await until(
      () => taskById(cancelTask.id).status === "cancelled",
      "usage cancel task cancelled",
    );
    expect(taskById(cancelTask.id).usage.totalTokens).toBe(11);
    expect(brain.listAssistantBrainAttempts(cancelTask.id)[0]!.usage.totalTokens).toBe(11);

    const retryCase = setupAssistant();
    const retryTask = brain.enqueueAssistantBrainTask(retryCase.dm.id, {
      brief: "USAGE_TWO",
      context: [],
    });
    await until(() => taskById(retryTask.id).status === "retrying", "usage retry scheduled");
    expect(taskById(retryTask.id).usage.totalTokens).toBe(7);
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, retryTask.id);
    await until(() => {
      const attempts = brain.listAssistantBrainAttempts(retryTask.id);
      return attempts.length === 2 && attempts[1]!.usage.totalTokens === 5
        ? attempts[1]
        : undefined;
    }, "second attempt usage persisted");
    expect(brain.listAssistantBrainAttempts(retryTask.id)[0]!.usage.totalTokens).toBe(7);
    brain.cancelAssistantBrainTask(retryTask.id, "user");
    await until(() => taskById(retryTask.id).status === "cancelled", "usage retry cancelled");
    expect(taskById(retryTask.id).usage.totalTokens).toBe(12);
    const retryAttempts = brain.listAssistantBrainAttempts(retryTask.id);
    expect(retryAttempts[0]!.usage.totalTokens).toBe(7);
    expect(retryAttempts[1]!.usage.totalTokens).toBe(5);

    const crashCase = setupAssistant();
    const crashTask = brain.enqueueAssistantBrainTask(crashCase.dm.id, {
      brief: "USAGE_CRASH",
      context: [],
    });
    await until(() => {
      const a = brain.listAssistantBrainAttempts(crashTask.id)[0];
      return a && a.status === "running" && a.usage.totalTokens === 13 ? a : undefined;
    }, "crash case first usage persisted");
    const crashLog = logEntries().find((e) => e.type === "usage_crash_pid");
    expect(crashLog).toBeTruthy();
    process.kill(Number(crashLog.pid), "SIGKILL");
    await until(() => taskById(crashTask.id).status === "retrying", "usage crash retrying");
    expect(taskById(crashTask.id).usage.totalTokens).toBe(13);
    const crashAttempts1 = brain.listAssistantBrainAttempts(crashTask.id);
    expect(crashAttempts1).toHaveLength(1);
    expect(crashAttempts1[0]!.usage.totalTokens).toBe(13);
    sqlite
      .prepare("UPDATE assistant_brain_task SET next_attempt_at=? WHERE id=?")
      .run(Date.now() - 1000, crashTask.id);
    const crashDone = await until(() => {
      const t = taskById(crashTask.id);
      return t.status === "completed" || t.status === "failed" ? t : undefined;
    }, "usage crash completed");
    expect(crashDone.status).toBe("completed");
    expect(crashDone.usage.totalTokens).toBe(17);
    const crashAttempts2 = brain.listAssistantBrainAttempts(crashTask.id);
    expect(crashAttempts2).toHaveLength(2);
    expect(crashAttempts2[0]!.usage.totalTokens).toBe(13);
    expect(crashAttempts2[1]!.usage.totalTokens).toBe(4);
  });
});
