import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "assistant-brain-m3-"));
process.env.DATABASE_URL = join(directory, "brain-m3.sqlite");
process.env.SPROUT_PI_ENABLED = "true";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_TEST_BRAIN_LOG = join(directory, "runner.log");
process.env.PORT = String(40000 + Math.floor(Math.random() * 1000));

const runnerPath = join(directory, "fake-m3-runner.mjs");
writeFileSync(
  runnerPath,
  String.raw`
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const logPath = process.env.SPROUT_TEST_BRAIN_LOG;
function log(entry) { appendFileSync(logPath, JSON.stringify(entry) + "\n"); }
function out(value) { process.stdout.write(JSON.stringify(value) + "\n"); }
function appendSession(file, entry) {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ type: "session", id: entry.id ?? "session" }) + "\n");
  appendFileSync(file, JSON.stringify(entry) + "\n");
}
let config;
let sessionFile;
let holdingBrain = false;
let holdingForeground = false;

async function gateway(type, input) {
  const body = { version: 2, call: { type, input: { projectId: config.remote.projectId, ...input } } };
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
    log({ type: "gateway_fetch_error", brain: !!config.brain, profileId: config.profile.id, call: type, action: input.action, error: String(error) });
    return { ok: false };
  }
  const json = await response.json().catch(() => ({}));
  log({ type: "gateway", brain: !!config.brain, profileId: config.profile.id, call: type, action: input.action, status: response.status, json });
  return json;
}

async function submit(kind, text) {
  const json = await gateway("assistant_brain_submit", { kind, text });
  log({ type: "submit_response", kind, text, json });
  return json;
}

async function control(action, extra) {
  return gateway("assistant_brain_control", { action, ...(extra ?? {}) });
}

function settled(reply) {
  out({ type: "settled", id: config.id, text: reply, stopReason: "stop", usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 7 } });
}

async function handleBrainPrompt(text) {
  if (text.includes("M3_HOLD_FOREVER")) {
    holdingBrain = true;
    return;
  }
  if (text.includes("M3_HOLD_STEER")) {
    holdingBrain = true;
    return;
  }
  if (text.includes("M3_FAIL_PERMANENT")) {
    out({ type: "failure", id: config.id, code: "provider_unavailable", message: "fixture permanent brain failure" });
    return;
  }
  if (text.includes("M3_QUESTION")) {
    await submit("question", "need human input");
    settled("ok");
    return;
  }
  const marker = text.split("\n").find((line) => line.startsWith("任务 ID")) ?? "task";
  await submit("message", "brain-result:" + marker);
  settled("ok");
}

async function handleForegroundWake(text) {
  const status = await control("status");
  if (!status.ok) {
    settled("无法读取后台状态。");
    return;
  }
  if (text.includes("最终失败")) {
    const failure = status.data.recentFailures[0];
    settled("抱歉，这次没有拿到结论（" + (failure ? failure.errorCode : "unknown") + "）。");
    return;
  }
  const pending = status.data.pendingResults[0];
  if (!pending) {
    settled("目前没有待处理的后台结果。");
    return;
  }
  if (pending.stale) {
    await control("claim", { resultId: pending.result.id, mode: "summarize" });
    settled("补充说明：后台结果已经落后于最新对话（" + pending.result.id + "）。");
    return;
  }
  const claim = await control("claim", { resultId: pending.result.id, mode: "deliver" });
  if (claim.ok && claim.data.claimed) {
    await control("acknowledge", { resultId: pending.result.id });
  }
  const kind = pending.result.result.kind;
  settled("前台转述：" + (kind === "question" ? "需要你补充：" + pending.result.result.text : pending.result.result.text));
}

async function handleForeground(text) {
  if (text.includes("内部唤醒")) {
    await handleForegroundWake(text);
    return;
  }
  if (text.includes("M3_FOREGROUND_HOLD")) {
    holdingForeground = true;
    return;
  }
  if (text.includes("M3_FOREGROUND_DISPATCH_HOLD")) {
    holdingForeground = true;
    await control("dispatch", { brief: "M3_HOLD_STEER" });
    return;
  }
  if (text.includes("M3_FOREGROUND_DISPATCH")) {
    const first = await control("dispatch", { brief: "M3_EXPLICIT_FG_TASK" });
    const second = await control("dispatch", { brief: "M3_EXPLICIT_FG_TASK" });
    log({ type: "foreground_dispatch_pair", first, second });
    settled("已交给后台：" + (first.ok ? first.data.task.sequence : "失败"));
    return;
  }
  if (text.includes("M3_FOREGROUND_ANSWER_QUESTION")) {
    const status = await control("status");
    const question = status.ok ? status.data.waitingQuestions[0] : undefined;
    if (!question) {
      settled("没有待回答的问题。");
      return;
    }
    const dispatched = await control("dispatch", { brief: text, replyToResultId: question.id });
    log({ type: "question_dispatch", questionId: question.id, dispatched });
    settled("已转达你的补充信息。");
    return;
  }
  if (text.includes("直接回答")) {
    settled("直接回答：好的。");
    return;
  }
  settled("前台回复：" + text.split("\n")[0]);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === "open") {
    config = cmd;
    log({ type: "open", config });
    mkdirSync(cmd.sessionDirectory, { recursive: true });
    sessionFile = cmd.sessionFile ?? join(cmd.sessionDirectory, cmd.sessionId + ".jsonl");
    if (!existsSync(sessionFile)) appendSession(sessionFile, { type: "session", id: cmd.sessionId });
    for (const item of cmd.brainHistory?.entries ?? []) {
      appendSession(sessionFile, { type: "history", messageId: item.messageId, role: item.role, text: item.text });
    }
    const tools = cmd.brain
      ? ["sprout_status", "sprout_brain_submit"]
      : ["sprout_status", "sprout_assistant_brain"];
    out({
      type: "ready",
      id: cmd.id,
      snapshot: {
        purpose: cmd.purpose,
        model: cmd.profile.model ?? "fixture/model",
        provider: "fixture",
        thinking: cmd.profile.effort ?? "medium",
        tools,
        extensions: [],
        sessionId: cmd.sessionId,
        sessionFile,
        cwd: cmd.cwd,
        sdkVersion: "test",
        brainHistorySeeded: true,
        profile: cmd.profile,
      },
    });
    log({ type: "ready", brain: !!cmd.brain, profileId: cmd.profile.id, tools, sessionFile });
  } else if (cmd.type === "prompt") {
    const delivered = { type: "input_delivered", id: config.id, messageId: cmd.messageId };
    if (cmd.assistantContext && cmd.assistantContext.contentHash) delivered.assistantContextHash = cmd.assistantContext.contentHash;
    out(delivered);
    log({ type: "prompt", brain: !!config.brain, profileId: config.profile.id, id: cmd.id, messageId: cmd.messageId, text: cmd.text });
    if (config.brain) {
      void handleBrainPrompt(cmd.text).catch((error) => log({ type: "prompt_error", brain: true, error: String(error) }));
    } else {
      void handleForeground(cmd.text).catch((error) => log({ type: "prompt_error", brain: false, error: String(error) }));
    }
  } else if (cmd.type === "steer") {
    log({ type: "steer", brain: !!config.brain, profileId: config.profile.id, id: cmd.id, messageId: cmd.messageId, text: cmd.text });
    const delivered = { type: "input_delivered", id: config.id, messageId: cmd.messageId };
    if (cmd.assistantContext && cmd.assistantContext.contentHash) delivered.assistantContextHash = cmd.assistantContext.contentHash;
    out(delivered);
    if (config.brain && holdingBrain && !cmd.text.includes("M3_HOLD_FOREVER")) {
      holdingBrain = false;
      void (async () => {
        await submit("message", "updated:" + cmd.text);
        settled("ok");
      })();
    }
  } else if (cmd.type === "close") {
    process.exit(0);
  } else if (cmd.type === "abort") {
    log({ type: "abort", brain: !!config.brain, profileId: config.profile.id });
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
const { sqlite } = await import("../src/db");
const { createProject, setProjectLead } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const brain = await import("../src/domain/assistant-brain");
const { registerAssistantTools } = await import("../src/extension/assistant-tools");
const { ASSISTANT_BRAIN_CONTROL_TOOL } = await import("../src/contracts/assistant-brain");
const { classifyAssistantBrainHumanIntent } = await import("../src/domain/assistant-brain-foreground");

const ctx = { userId: "m3-human", requestId: "req_m3_0001" };
let counter = 0;

function logEntries(): any[] {
  if (!existsSync(process.env.SPROUT_TEST_BRAIN_LOG!)) return [];
  return readFileSync(process.env.SPROUT_TEST_BRAIN_LOG!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function invoke(secret: string, type: string, input: unknown) {
  const request = new Request("http://127.0.0.1/api/remote/agent", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ version: 2, call: { type, input } }),
  });
  initializeRequestContext(request);
  const response = await remoteAgentResponse(request);
  return { status: response.status, body: await response.json() };
}

const secretProjects = new Map<string, string>();
async function control(secret: string, input: Record<string, unknown>) {
  const projectId = (input.projectId as string | undefined) ?? secretProjects.get(secret);
  return invoke(secret, "assistant_brain_control", { projectId, ...input });
}

function setupAssistant(project = createProject({ name: `M3 project ${++counter}` }, ctx)) {
  const suffix = ++counter;
  const profile = createAgentProfile(
    {
      name: `M3 assistant ${suffix}`,
      purpose: "assistant",
      model: "magpie/auto/deepseek-v4.1-flash",
      effort: "medium",
    },
    ctx,
  );
  const worker = createAgentProfile({ name: `M3 worker ${suffix}` }, ctx);
  addProjectMember(project.id, worker.id, ctx);
  addProjectMember(project.id, profile.id, ctx);
  if (!project.leadProfileId) setProjectLead(project.id, worker.id, ctx);
  const dm = chats.createDirectChat(project.id, profile.id, ctx).chat;
  return { project, profile, worker, dm };
}

async function until<T>(read: () => T | undefined | null, label: string, timeoutMs = 20_000): Promise<T> {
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

function openCount(profileId: string) {
  return logEntries().filter((e) => e.type === "open" && !e.config.brain && e.config.profile.id === profileId).length;
}

async function startHeldForeground(profileId: string, dmId: string, marker: string) {
  const before = openCount(profileId);
  chats.sendMessage(dmId, { senderKind: "human", senderId: ctx.userId, body: marker }, ctx);
  const open = await until(() => {
    const opens = logEntries().filter((e) => e.type === "open" && !e.config.brain && e.config.profile.id === profileId);
    return opens.length > before ? opens[opens.length - 1] : undefined;
  }, `foreground hold open ${marker}`);
  const secret = open.config.remote.secret as string;
  secretProjects.set(secret, open.config.remote.projectId as string);
  return secret;
}

function publicMessages(dmId: string) {
  return chats.listMessages(dmId, ctx);
}

beforeAll(async () => {
  sqlite
    .prepare("INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)")
    .run(ctx.userId, "M3 Human", "m3@test.example");
  await new Promise<void>((resolve) => server.listen(config.PORT, "127.0.0.1", resolve));
  await startRuntime();
});

afterAll(async () => {
  await shutdownRuntime("m3-test-done");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("assistant brain M3 foreground coordination", () => {
  it("classifies explicit brain phrases deterministically and leaves ambiguous messages to the foreground", async () => {
    expect(classifyAssistantBrainHumanIntent("让大脑：帮我查一下")).toEqual({
      kind: "dispatch",
      brief: "让大脑：帮我查一下",
    });
    expect(classifyAssistantBrainHumanIntent("ask the brain to summarize")).toEqual({
      kind: "dispatch",
      brief: "ask the brain to summarize",
    });
    expect(classifyAssistantBrainHumanIntent("取消大脑任务")).toEqual({ kind: "cancel_active" });
    expect(classifyAssistantBrainHumanIntent("算了")).toEqual({ kind: "cancel_active" });
    expect(classifyAssistantBrainHumanIntent("帮我查一下")).toBeNull();

    const { dm, profile } = setupAssistant();
    const openBefore = openCount(profile.id);
    const normal = chats.sendMessage(dm.id, { senderKind: "human", senderId: ctx.userId, body: "直接回答 你好" }, ctx);
    expect(normal.id).toBeTruthy();
    await until(
      () => logEntries().find((e) => e.type === "prompt" && !e.brain && e.profileId === profile.id && e.messageId === normal.id),
      "normal foreground prompt",
    );
    expect(brain.listAssistantBrainTasks(dm.id)).toHaveLength(0);
    expect(openCount(profile.id)).toBeGreaterThan(openBefore);

    const explicit = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "让大脑：整理测试" },
      ctx,
    );
    const tasks = brain.listAssistantBrainTasks(dm.id);
    expect(tasks).toHaveLength(1);
    const explicitRow = sqlite
      .prepare("SELECT source_message_id FROM assistant_brain_task WHERE id=?")
      .get(tasks[0]!.id) as { source_message_id: string };
    expect(explicitRow.source_message_id).toBe(explicit.id);
    const done = await until(() => {
      const task = taskById(tasks[0]!.id);
      return task.status === "completed" ? task : undefined;
    }, "explicit brain completed");
    const result = brain.listAssistantBrainResults(dm.id)[0]!;
    expect(result.taskId).toBe(done.id);
    await until(() => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged", "explicit result acknowledged");
    await until(
      () => publicMessages(dm.id).some((m) => m.senderKind === "agent" && m.body.includes("前台转述：")),
      "explicit result surfaced by foreground",
    );
  });

  it("dispatches from the foreground tool with per-run dedup, queues while busy, steers, and cancels active or queued tasks independently", async () => {
    const { dm, profile, project } = setupAssistant();
    const secret = await startHeldForeground(profile.id, dm.id, "M3_FOREGROUND_DISPATCH_HOLD");
    const first = await until(() => {
      const task = brain.listAssistantBrainTasks(dm.id).find((t) => t.status === "running");
      return task ? taskById(task.id) : undefined;
    }, "foreground dispatched task running");
    expect(first.brief).toContain("M3_HOLD_STEER");

    const dispatched = await control(secret, { action: "dispatch", brief: "M3_HOLD_STEER" });
    expect(dispatched.body.ok).toBe(true);
    expect(dispatched.body.data.deduplicated).toBe(true);
    expect(dispatched.body.data.task.id).toBe(first.id);

    const steer = await control(secret, { action: "steer", body: "把范围缩小到测试" });
    expect(steer.body.ok).toBe(true);
    expect(steer.body.data.taskId).toBe(first.id);
    const steered = await until(() => {
      const t = taskById(first.id);
      return t.status === "completed" ? t : undefined;
    }, "steered task completed");
    expect(steered.sequence).toBe(1);
    const steeredResult = brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === first.id)!;
    expect(steeredResult.result.kind).toBe("message");
    expect(steeredResult.result.text).toContain("把范围缩小到测试");
    const claim = await control(secret, { action: "claim", resultId: steeredResult.id });
    expect(claim.body.ok).toBe(true);
    expect(claim.body.data.claimed).toBe(true);
    const ack = await control(secret, { action: "acknowledge", resultId: steeredResult.id });
    expect(ack.body.ok).toBe(true);
    expect(ack.body.data.result.deliveryStatus).toBe("acknowledged");

    // Fresh DM: busy queue + steer + cancel queued + cancel active leaves remaining queue untouched.
    const busy = setupAssistant(project);
    const busySecret = await startHeldForeground(busy.profile.id, busy.dm.id, "M3_FOREGROUND_HOLD_BUSY");
    const active = brain.enqueueAssistantBrainTask(busy.dm.id, { brief: "M3_HOLD_FOREVER", context: [] });
    await until(() => taskById(active.id).status === "running", "hold forever active");
    const q2 = await control(busySecret, { action: "dispatch", brief: "M3_AFTER_CANCEL_1" });
    const q3 = brain.enqueueAssistantBrainTask(busy.dm.id, { brief: "M3_AFTER_CANCEL_2", context: [] });
    expect(q2.body.ok).toBe(true);
    expect(q2.body.data.task.id).not.toBe(active.id);
    expect(q3.id).not.toBe(q2.body.data.task.id);
    const steerActive = await control(busySecret, { action: "steer", body: "仍在监听" });
    expect(steerActive.body.ok).toBe(true);
    expect(steerActive.body.data.taskId).toBe(active.id);
    expect(taskById(active.id).status).toBe("running");

    const cancelQueued = await control(busySecret, { action: "cancel", taskId: q3.id });
    expect(cancelQueued.body.ok).toBe(true);
    expect(cancelQueued.body.data.task.status).toBe("cancelled");
    expect(taskById(active.id).status).toBe("running");
    expect(taskById(q2.body.data.task.id).status).toBe("queued");

    const cancelActive = await control(busySecret, { action: "cancel" });
    expect(cancelActive.body.ok).toBe(true);
    expect(cancelActive.body.data.changed).toBe(true);
    expect(cancelActive.body.data.task.id).toBe(active.id);
    expect(cancelActive.body.data.task.status).toBe("cancelled");
    const q2Done = await until(() => {
      const t = taskById(q2.body.data.task.id);
      return t.status === "completed" ? t : undefined;
    }, "queued task completed after active cancel");
    expect(q2Done.status).toBe("completed");
    expect(taskById(q3.id).status).toBe("cancelled");
    expect(brain.listAssistantBrainResults(busy.dm.id).map((r) => r.taskId)).toEqual([q2.body.data.task.id]);
    expect(brain.listAssistantBrainResults(busy.dm.id)[0]!.taskId).not.toBe(active.id);
    for (const cancelledId of [active.id, q3.id]) {
      const wakes = sqlite
        .prepare("SELECT count(*) n FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?")
        .get(busy.dm.id, cancelledId) as { n: number };
      expect(wakes.n).toBe(0);
    }
    const busyOpens = logEntries().filter((e) => e.type === "open" && e.config.brain && e.config.profile.id === busy.profile.id);
    expect(busyOpens.length).toBeGreaterThanOrEqual(2);
  });

  it("wakes the foreground for completed results, keeps brain output private, and continues the same brain session for a question", async () => {
    const { dm } = setupAssistant();
    const before = publicMessages(dm.id).length;
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_NORMAL_TASK", context: [] });
    const done = await until(() => {
      const t = taskById(task.id);
      return t.status === "completed" ? t : undefined;
    }, "normal brain completed");
    const result = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === done.id),
      "normal brain result",
    );
    await until(() => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged", "normal result acknowledged");
    await until(
      () => publicMessages(dm.id).some((m) => m.senderKind === "agent" && m.body.includes("前台转述：")),
      "normal result surfaced by foreground",
    );
    const wake = sqlite
      .prepare("SELECT sender_kind, sender_id, body FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?")
      .get(dm.id, done.id) as any;
    expect(wake.sender_kind).toBe("assistant_brain_wake");
    expect(wake.body).toContain("内部唤醒");
    const visible = publicMessages(dm.id);
    expect(visible).toHaveLength(before + 1);
    expect(visible[visible.length - 1]!.body).toContain("前台转述：");
    expect(visible.some((m) => m.body === result.result.text)).toBe(false);
    const events = sqlite
      .prepare("SELECT json_extract(payload, '$.kind') AS kind FROM assistant_brain_event WHERE brain_id=? AND task_id=? ORDER BY sequence")
      .all(done.brainId, done.id) as { kind: string }[];
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["result_delivered", "result_acknowledged"]));
    // Brain run never writes a public message via send_message: only structured submit is accepted for its principal.
    const brainOpen = logEntries().find((e) => e.type === "open" && e.config.brain && e.config.instanceId === done.brainId);
    expect(brainOpen).toBeTruthy();
    const brainToken = brainOpen.config.remote.secret as string;
    const brainChatWrite = await invoke(brainToken, "chat_send", {
      projectId: dm.projectId,
      chatId: dm.id,
      body: "brain should not speak publicly",
    });
    expect(brainChatWrite.body.ok).toBe(false);
    expect(publicMessages(dm.id).some((m) => m.body === "brain should not speak publicly")).toBe(false);

    // Question is delivered by foreground, then answer continues the same brain and session.
    const taskQ = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_QUESTION_TASK", context: [] });
    const questionTask = await until(() => {
      const t = taskById(taskQ.id);
      return t.status === "completed" ? t : undefined;
    }, "question task completed");
    const questionResult = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === questionTask.id),
      "question result",
    );
    expect(questionResult.result.kind).toBe("question");
    await until(
      () => publicMessages(dm.id).some((m) => m.senderKind === "agent" && m.body.includes("需要你补充：need human input")),
      "question surfaced by foreground",
    );
    const brainCountBefore = (sqlite.prepare("SELECT count(*) n FROM assistant_brain").get() as { n: number }).n;
    const sessionsBefore = (
      sqlite.prepare("SELECT count(*) n FROM assistant_brain_session").get() as { n: number }
    ).n;
    const answer = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "M3_FOREGROUND_ANSWER_QUESTION 我的补充答案" },
      ctx,
    );
    expect(answer.id).toBeTruthy();
    const secondTask = await until(
      () => brain.listAssistantBrainTasks(dm.id).find((t) => t.sequence > questionTask.sequence && t.status === "completed"),
      "question answer task completed",
    );
    expect(secondTask.brainId).toBe(questionTask.brainId);
    expect(secondTask.brief).toContain("我的补充答案");
    expect(brain.getAssistantBrainResult(questionResult.id).answeredByTaskId).toBe(secondTask.id);
    expect((sqlite.prepare("SELECT count(*) n FROM assistant_brain").get() as { n: number }).n).toBe(brainCountBefore);
    expect((sqlite.prepare("SELECT count(*) n FROM assistant_brain_session").get() as { n: number }).n).toBe(
      sessionsBefore,
    );
    const dispatchLog = logEntries().find((e) => e.type === "question_dispatch" && e.questionId === questionResult.id);
    expect(dispatchLog?.dispatched.ok).toBe(true);
  });

  it("wakes the foreground on final failure so the user gets an explicit failure explanation", async () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_FAIL_PERMANENT", context: [] });
    const bumped = new Set<number>();
    const failed = await until(() => {
      const t = taskById(task.id);
      if (t.status === "failed") return t;
      if (t.status === "retrying" && !bumped.has(t.attemptCount)) {
        bumped.add(t.attemptCount);
        sqlite
          .prepare("UPDATE assistant_brain_task SET next_attempt_at = ? WHERE id = ? AND status = 'retrying'")
          .run(Date.now() - 1000, task.id);
      }
      return undefined;
    }, "brain failed", 20_000);
    expect(failed.errorCode).toBe("provider_unavailable");
    await until(
      () => publicMessages(dm.id).some((m) => m.senderKind === "agent" && m.body.includes("没有拿到结论")),
      "failure explained by foreground",
    );
    const wake = sqlite
      .prepare("SELECT body FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?")
      .get(dm.id, task.id) as { body: string };
    expect(wake.body).toContain("最终失败");
    expect(wake.body).toContain("provider_unavailable");
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
  });

  it("treats a pending result as stale when newer human input arrives, rejects direct delivery, supports summarize/supersede, and never delivers expired output", async () => {
    const { dm, profile } = setupAssistant();
    const secret = await startHeldForeground(profile.id, dm.id, "M3_FOREGROUND_HOLD_RACE");
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_STALE_RESULT", context: [] });
    const done = await until(() => {
      const t = taskById(task.id);
      return t.status === "completed" ? t : undefined;
    }, "stale candidate completed");
    const result = brain.listAssistantBrainResults(dm.id)[0]!;
    // Ensure the wake row exists first; then a new user message arrives while the foreground
    // is still busy with the old turn.
    await until(
      () =>
        sqlite
          .prepare("SELECT id FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?")
          .get(dm.id, done.id),
      "stale candidate wake inserted",
    );
    const newer = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "直接回答 更新后的新问题" },
      ctx,
    );

    const status = await control(secret, { action: "status" });
    expect(status.body.ok).toBe(true);
    expect(status.body.data.activeTask).toBeNull();
    const pending = status.body.data.pendingResults.find((p: any) => p.result.id === result.id);
    expect(pending.stale).toBe(true);
    expect(pending.staleReasons).toContain("newer_human_message");
    expect(pending.staleSinceMessageId).toBe(newer.id);

    const direct = await control(secret, { action: "claim", resultId: result.id, mode: "deliver" });
    expect(direct.body.ok).toBe(false);
    expect(brain.getAssistantBrainResult(result.id).deliveryStatus).toBe("pending");

    const summarized = await control(secret, { action: "claim", resultId: result.id, mode: "summarize" });
    expect(summarized.body.ok).toBe(true);
    expect(summarized.body.data.claimed).toBe(false);
    expect(summarized.body.data.result.stale).toBe(true);
    expect(brain.getAssistantBrainResult(result.id).deliveryStatus).toBe("pending");

    const superseded = await control(secret, { action: "supersede", resultId: result.id, reason: "已被新用户消息取代" });
    expect(superseded.body.ok).toBe(true);
    expect(superseded.body.data.result.deliveryStatus).toBe("superseded");
    expect(brain.getAssistantBrainResult(result.id).deliveryStatus).toBe("superseded");
    const wakes = sqlite
      .prepare("SELECT count(*) n FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?")
      .get(dm.id, done.id) as { n: number };
    expect(wakes.n).toBe(1);
    const publicRows = publicMessages(dm.id);
    expect(publicRows.some((m) => (m.senderKind as string) === "assistant_brain_wake")).toBe(false);
    expect(publicRows.some((m) => m.body.includes(result.result.text))).toBe(false);
    expect(publicRows.filter((m) => m.senderKind === "human").map((m) => m.id)).toEqual(
      expect.arrayContaining([newer.id]),
    );
  });

  it("scopes the control gateway to the current assistant DM/run and rejects brain or cross-DM callers", async () => {
    const project = createProject({ name: `M3 isolation project ${++counter}` }, ctx);
    const a = setupAssistant(project);
    const b = setupAssistant(project);
    const aSecret = await startHeldForeground(a.profile.id, a.dm.id, "M3_FOREGROUND_HOLD_ISOLATION_A");
    const bSecret = await startHeldForeground(b.profile.id, b.dm.id, "M3_FOREGROUND_HOLD_ISOLATION_B");

    const bTask = brain.enqueueAssistantBrainTask(b.dm.id, { brief: "M3_ISOLATION_B_TASK", context: [] });
    const bResult = await until(() => {
      const t = taskById(bTask.id);
      return t.status === "completed" ? brain.listAssistantBrainResults(b.dm.id)[0] : undefined;
    }, "b result pending");
    const bActive = brain.enqueueAssistantBrainTask(b.dm.id, { brief: "M3_HOLD_FOREVER_B", context: [] });
    await until(() => taskById(bActive.id).status === "running", "b active running");

    const aStatus = await control(aSecret, { action: "status" });
    expect(aStatus.body.ok).toBe(true);
    expect(aStatus.body.data.pendingResults).toEqual([]);
    expect(aStatus.body.data.queuedTasks).toEqual([]);
    expect(aStatus.body.data.activeTask).toBeNull();

    const wrongProject = await control(aSecret, { action: "status", projectId: "proj_not_mine" });
    expect(wrongProject.body.ok).toBe(false);

    const crossSteer = await control(aSecret, { action: "steer", taskId: bActive.id, body: "cross" });
    expect(crossSteer.body.ok).toBe(false);
    const crossCancel = await control(aSecret, { action: "cancel", taskId: bActive.id });
    expect(crossCancel.body.ok).toBe(false);
    for (const [action, extra] of [
      ["claim", { resultId: bResult.id, mode: "deliver" }],
      ["acknowledge", { resultId: bResult.id }],
      ["supersede", { resultId: bResult.id, reason: "cross" }],
    ] as const) {
      const response = await control(aSecret, { action, ...extra });
      expect(response.body.ok).toBe(false);
    }
    expect(taskById(bActive.id).status).toBe("running");

    // B's own foreground run can read its state (isolation check is not a global lockout).
    const bStatus = await control(bSecret, { action: "status" });
    expect(bStatus.body.ok).toBe(true);
    expect(bStatus.body.data.activeTask.id).toBe(bActive.id);
    expect(bStatus.body.data.pendingResults.map((p: any) => p.result.id)).toContain(bResult.id);

    // Brain principal and forged secrets cannot call the foreground control tool.
    const bBrainOpen = await until(
      () => logEntries().find((e) => e.type === "open" && e.config.brain && e.config.profile.id === b.profile.id),
      "b brain open",
    );
    const brainCall = await control(bBrainOpen.config.remote.secret, { action: "status", projectId: project.id });
    expect(brainCall.body.ok).toBe(false);
    const forged = await control("B".repeat(43), { action: "status", projectId: project.id });
    expect(forged.body.ok).toBe(false);

    // The foreground tool is registered for the foreground assistant and excluded from the brain allowlist.
    const foregroundRegistered: string[] = [];
    registerAssistantTools(
      { registerTool: (tool: { name: string }) => foregroundRegistered.push(tool.name) } as any,
      {} as any,
    );
    expect(foregroundRegistered).toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
    const brainRegistered: string[] = [];
    registerAssistantTools(
      { registerTool: (tool: { name: string }) => brainRegistered.push(tool.name) } as any,
      {} as any,
      { exclude: new Set([ASSISTANT_BRAIN_CONTROL_TOOL]) },
    );
    expect(brainRegistered).not.toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
    expect(brainRegistered).toContain("sprout_assistant_observe");
    const foregroundReady = logEntries().find(
      (e) => e.type === "ready" && !e.brain && e.profileId === a.profile.id,
    );
    const brainReady = logEntries().find((e) => e.type === "ready" && e.brain && e.profileId === b.profile.id);
    expect(foregroundReady?.tools).toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
    expect(brainReady?.tools).not.toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
  });
});
