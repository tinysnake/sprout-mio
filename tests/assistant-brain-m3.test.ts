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
function appendSession(file, entry) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(entry) + "\n");
}
let config;
let sessionFile;
let holdingBrain = false;
let holdBrainForever = false;
let holdingChatSide = false;
let currentInputId;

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

let consumedIds = [];
async function submit(kind, text) {
  const json = await gateway("assistant_brain_submit", { kind, text, contextSteerMessageIds: consumedIds });
  log({ type: "submit_response", kind, text, json });
  return json;
}

async function control(action, extra) {
  return gateway("assistant_brain_control", { action, ...(extra ?? {}) });
}

function settled(reply) {
  const declaration = /\n\s*<!-- sprout-brain-results: (\[[^\n]*\]) -->\s*$/.exec(reply);
  const resultIds = declaration ? JSON.parse(declaration[1]) : undefined;
  out({ type: "settled", id: config.id, text: reply, stopReason: "stop", ...(resultIds ? { resultIds } : {}), usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 7 } });
}

async function handleBrainPrompt(text) {
  if (text.includes("M3_HOLD_FOREVER")) {
    holdBrainForever = true;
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
  if (text.includes("M3_PENDING_QUESTION_FORGE")) {
    await submit("question", "M3_PENDING_QUESTION_FORGE");
    settled("ok");
    return;
  }
  if (text.includes("M3_CLAIM_FAIL_RESULT")) {
    await submit("message", "M3_CLAIM_FAIL_RESULT");
    settled("ok");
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

async function handleChatSideWake(text) {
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
  if (pending.result.result.text.includes("M3_PENDING_QUESTION_FORGE")) {
    const forged = await control("dispatch", {
      brief: "M3_FORGED_ANSWER",
      replyToResultId: pending.result.id,
    });
    log({ type: "pending_question_forge", pending, forged });
    settled("伪造回答被拒绝");
    return;
  }
  if (pending.result.result.text.includes("M3_CLAIM_FAIL_RESULT")) {
    const claim = await control("claim", { resultId: pending.result.id, mode: "deliver" });
    const ack = await control("acknowledge", { resultId: pending.result.id });
    log({ type: "claim_fail_attempt", pending, claim, ack });
    const failCountFile = join(process.env.SPROUT_PI_DATA_DIR, "claim-fail-count");
    let failCount = 0;
    try { failCount = Number(readFileSync(failCountFile, "utf8")) || 0; } catch {}
    writeFileSync(failCountFile, String(failCount + 1));
    if (failCount === 0) {
      out({ type: "failure", id: config.id, code: "provider_unavailable", message: "fixture chat-side failure after claim" });
      return;
    }
  }
  if (pending.stale) {
    await control("claim", { resultId: pending.result.id, mode: "summarize" });
    settled("补充说明：后台结果已经落后于最新对话（" + pending.result.id + "）。");
    return;
  }
  const claim = await control("claim", { resultId: pending.result.id, mode: "deliver" });
  if (!claim.ok) {
    settled("领取后台结果失败。");
    return;
  }
  const kind = pending.result.result.kind;
  settled("前台转述：" + (kind === "question" ? "需要你补充：" + pending.result.result.text : pending.result.result.text) + "\n<!-- sprout-brain-results: " + JSON.stringify([pending.result.id]) + " -->");
}

async function handleChatSide(text) {
  if (text.includes("内部唤醒")) {
    await handleChatSideWake(text);
    return;
  }
  if (text.includes("M3_FAIL_WAKE_DELAY")) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    out({ type: "failure", id: config.id, code: "provider_unavailable", message: "fixture chat-side failed before wake delivery" });
    return;
  }
  if (text.includes("取消大脑任务")) {
    let active = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const status = await control("status");
      if (status.ok && status.data.activeTask) {
        active = status.data.activeTask;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const cancel = await control("cancel", { sourceMessageId: currentInputId });
    log({ type: "cancel_race", active, cancel });
    settled("取消已处理");
    return;
  }
  if (text.includes("M3_FOREGROUND_STEER_SUPPLEMENT")) {
    const status = await control("status");
    const active = status.ok ? status.data.activeTask : null;
    const steered = active
      ? await control("steer", { taskId: active.id, body: "补充要求：采用新范围 M3_STEER_APPLIED" })
      : null;
    log({ type: "chat-side_steer_supplement", active, steered });
    settled("已把补充要求交给后台。");
    return;
  }
  if (text.includes("M3_FOREGROUND_DISPATCH_SETTLE")) {
    const dispatched = await control("dispatch", { brief: "M3_HOLD_STEER" });
    log({ type: "chat-side_dispatch_settle", dispatched });
    settled("已交给后台处理。");
    return;
  }
  if (text.includes("M3_FOREGROUND_HOLD")) {
    holdingChatSide = true;
    return;
  }
  if (text.includes("M3_FOREGROUND_DISPATCH_HOLD")) {
    holdingChatSide = true;
    await control("dispatch", { brief: "M3_HOLD_STEER" });
    return;
  }
  if (text.includes("M3_FOREGROUND_DISPATCH")) {
    const first = await control("dispatch", { brief: "M3_EXPLICIT_FG_TASK" });
    const second = await control("dispatch", { brief: "M3_EXPLICIT_FG_TASK" });
    log({ type: "chat-side_dispatch_pair", first, second });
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
    const dispatched = await control("dispatch", { brief: "forged continuation from model", replyToResultId: question.id });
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
    if (cmd.brainHistory?.seed) appendSession(sessionFile, { type: "custom", customType: "sprout_brain_seed" });
    for (const item of cmd.brainHistory?.entries ?? []) {
      appendSession(sessionFile, { type: "custom_message", customType: "sprout_brain_history", details: { messageId: item.messageId, role: item.role }, content: item.text });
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
    currentInputId = cmd.messageId;
    const delivered = { type: "input_delivered", id: config.id, messageId: cmd.messageId };
    if (cmd.assistantContext && cmd.assistantContext.contentHash) delivered.assistantContextHash = cmd.assistantContext.contentHash;
    out(delivered);
    log({ type: "prompt", brain: !!config.brain, profileId: config.profile.id, id: cmd.id, messageId: cmd.messageId, text: cmd.text });
    if (config.brain) {
      void handleBrainPrompt(cmd.text).catch((error) => log({ type: "prompt_error", brain: true, error: String(error) }));
    } else {
      void handleChatSide(cmd.text).catch((error) => log({ type: "prompt_error", brain: false, error: String(error) }));
    }
  } else if (cmd.type === "steer") {
    log({ type: "steer", brain: !!config.brain, profileId: config.profile.id, id: cmd.id, messageId: cmd.messageId, text: cmd.text });
    const delivered = { type: "input_delivered", id: config.id, messageId: cmd.messageId };
    if (cmd.assistantContext && cmd.assistantContext.contentHash) delivered.assistantContextHash = cmd.assistantContext.contentHash;
    if (config.brain) {
      consumedIds.push(cmd.messageId);
      appendSession(sessionFile, { type: "custom_message", customType: "sprout_brain_steer", details: { taskId: config.brainTaskId, messageId: cmd.messageId }, content: cmd.text });
      appendSession(sessionFile, { type: "custom", customType: "sprout_brain_context", data: { taskId: config.brainTaskId, messageIds: consumedIds } });
      out({ type: "input_consumed", id: config.id, messageId: cmd.messageId });
    } else out(delivered);
    if (config.brain && holdingBrain && !holdBrainForever) {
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
const { classifyAssistantBrainHumanIntent } =
  await import("../src/domain/assistant-brain-chat-side");
const {
  listAgentRunInputs,
  completeAgentRun,
  settleAgentRun,
  reattachMessageToRun,
  transitionAgentRun,
  getAgentRun,
  interruptActiveAgentRuns,
  abortAgentRun,
} = await import("../src/domain/agent-run");
const { wakeAssistantBrainChatSideForChat } = await import("../src/domain/assistant-brain-wake");
const { markChatRead } = await import("../src/domain/chat-read");
const { createThread, getThread } = await import("../src/domain/thread");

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

async function until<T>(
  read: () => T | undefined | null,
  label: string,
  timeoutMs = 20_000,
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

function openCount(profileId: string) {
  return logEntries().filter(
    (e) => e.type === "open" && !e.config.brain && e.config.profile.id === profileId,
  ).length;
}

async function startHeldChatSide(profileId: string, dmId: string, marker: string) {
  const before = openCount(profileId);
  chats.sendMessage(dmId, { senderKind: "human", senderId: ctx.userId, body: marker }, ctx);
  const open = await until(() => {
    const opens = logEntries().filter(
      (e) => e.type === "open" && !e.config.brain && e.config.profile.id === profileId,
    );
    return opens.length > before ? opens[opens.length - 1] : undefined;
  }, `chat-side hold open ${marker}`);
  const secret = open.config.remote.secret as string;
  secretProjects.set(secret, open.config.remote.projectId as string);
  return secret;
}

function publicMessages(dmId: string) {
  return chats.listMessages(dmId, ctx);
}

beforeAll(async () => {
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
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

describe("assistant brain M3 chat-side coordination", () => {
  it("classifies explicit brain phrases deterministically and leaves ambiguous messages to the chat-side", async () => {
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
    // 肯定命令的大小写、空白、标点变体仍命中。
    expect(classifyAssistantBrainHumanIntent(" 请使用 大脑：整理这个 ")?.kind).toBe("dispatch");
    expect(classifyAssistantBrainHumanIntent("CANCEL THE BRAIN!")?.kind).toBe("cancel_active");
    expect(classifyAssistantBrainHumanIntent("Stop   the   brain.")?.kind).toBe("cancel_active");
    expect(classifyAssistantBrainHumanIntent("Ask the BRAIN to summarize.")?.kind).toBe("dispatch");
    expect(classifyAssistantBrainHumanIntent("请让大脑帮我查怎么配置")?.kind).toBe("dispatch");
    // 否定、引用、疑问、假设和讨论不能触发确定性副作用。
    for (const text of [
      "使用大脑思考的人需要休息。",
      "【使用大脑思考的人】需要休息。",
      "请使用大脑思考这个问题。",
      "让大脑休息。",
      "请问大脑怎么记住这么多东西。",
      "用大脑同时想两件事有多难。",
      "不要用大脑，直接回答",
      "不要取消大脑任务",
      "解释一下「取消大脑任务」是什么意思",
      "如果停止大脑任务会怎么样？",
      "讨论一下取消大脑任务的利弊",
      "Don't use the brain for this",
      "What does cancel the brain task mean?",
      "I would cancel the brain task",
      "They told me to cancel the brain",
      "Brain cannot stop working",
      "我已经取消大脑任务了",
      "我们正在评估取消大脑任务的影响",
      "I can ask the brain to summarize",
    ]) {
      expect(classifyAssistantBrainHumanIntent(text), text).toBeNull();
    }

    const { dm, profile } = setupAssistant();
    const openBefore = openCount(profile.id);
    const normal = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "直接回答 你好" },
      ctx,
    );
    expect(normal.id).toBeTruthy();
    await until(
      () =>
        logEntries().find(
          (e) =>
            e.type === "prompt" &&
            !e.brain &&
            e.profileId === profile.id &&
            e.messageId === normal.id,
        ),
      "normal chat-side prompt",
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
    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "explicit result acknowledged",
    );
    await until(
      () =>
        publicMessages(dm.id).some(
          (m) => m.senderKind === "agent" && m.body.includes("前台转述："),
        ),
      "explicit result surfaced by chat-side",
    );
  });

  it("dispatches from the chat-side tool with per-run dedup, queues while busy, steers, and cancels active or queued tasks independently", async () => {
    const { dm, profile, project } = setupAssistant();
    const secret = await startHeldChatSide(profile.id, dm.id, "M3_FOREGROUND_DISPATCH_HOLD");
    const first = await until(() => {
      const task = brain.listAssistantBrainTasks(dm.id).find((t) => t.status === "running");
      return task ? taskById(task.id) : undefined;
    }, "chat-side dispatched task running");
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
    const steeredResult = brain
      .listAssistantBrainResults(dm.id)
      .find((r) => r.taskId === first.id)!;
    expect(steeredResult.result.kind).toBe("message");
    expect(steeredResult.result.text).toContain("把范围缩小到测试");
    const claim = await control(secret, { action: "claim", resultId: steeredResult.id });
    expect(claim.body.ok).toBe(true);
    expect(claim.body.data.claimed).toBe(true);
    const ack = await control(secret, { action: "acknowledge", resultId: steeredResult.id });
    expect(ack.body.ok).toBe(true);
    // 当前 run 尚未正常公开回复，acknowledge 是幂等检查，不能提前确认投递。
    expect(ack.body.data.result.deliveryStatus).toBe("pending");
    expect(brain.getAssistantBrainResult(steeredResult.id).deliveryStatus).toBe("pending");

    // Fresh DM: busy queue + steer + cancel queued + cancel active leaves remaining queue untouched.
    const busy = setupAssistant(project);
    const busySecret = await startHeldChatSide(
      busy.profile.id,
      busy.dm.id,
      "M3_FOREGROUND_HOLD_BUSY",
    );
    const active = brain.enqueueAssistantBrainTask(busy.dm.id, {
      brief: "M3_HOLD_FOREVER",
      context: [],
    });
    await until(
      () =>
        logEntries().some(
          (entry) => entry.type === "open" && entry.config.brainTaskId === active.id,
        ),
      "hold-forever runner opened",
    );
    expect(taskById(active.id).status).toBe("running");
    const q2 = await control(busySecret, { action: "dispatch", brief: "M3_AFTER_CANCEL_1" });
    const q3 = brain.enqueueAssistantBrainTask(busy.dm.id, {
      brief: "M3_AFTER_CANCEL_2",
      context: [],
    });
    expect(q2.body.ok).toBe(true);
    expect(q2.body.data.task.id).not.toBe(active.id);
    expect(q3.id).not.toBe(q2.body.data.task.id);
    const steerActive = await control(busySecret, { action: "steer", body: "仍在监听" });
    expect(steerActive.body.ok).toBe(true);
    expect(steerActive.body.data.taskId).toBe(active.id);
    expect(taskById(active.id).status).toBe("running");

    const queuedSource = chats.sendMessage(
      busy.dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "请处理队列中第三项的取消" },
      ctx,
    );
    await until(
      () =>
        sqlite
          .prepare("SELECT 1 FROM agent_run_input WHERE message_id=? AND disposition='delivered'")
          .get(queuedSource.id),
      "queued cancellation source delivered",
    );
    const cancelQueued = await control(busySecret, {
      action: "cancel",
      taskId: q3.id,
      sourceMessageId: queuedSource.id,
    });
    expect(cancelQueued.body.ok).toBe(true);
    expect(cancelQueued.body.data.task.status).toBe("cancelled");
    expect(taskById(active.id).status).toBe("running");
    expect(taskById(q2.body.data.task.id).status).toBe("queued");

    const activeSource = chats.sendMessage(
      busy.dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "请处理第一项的取消" },
      ctx,
    );
    await until(
      () =>
        sqlite
          .prepare("SELECT 1 FROM agent_run_input WHERE message_id=? AND disposition='delivered'")
          .get(activeSource.id),
      "active cancellation source delivered",
    );
    const cancelActive = await control(busySecret, {
      action: "cancel",
      sourceMessageId: activeSource.id,
      taskId: active.id,
    });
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
    expect(brain.listAssistantBrainResults(busy.dm.id).map((r) => r.taskId)).toEqual([
      q2.body.data.task.id,
    ]);
    expect(brain.listAssistantBrainResults(busy.dm.id)[0]!.taskId).not.toBe(active.id);
    for (const cancelledId of [active.id, q3.id]) {
      const wakes = sqlite
        .prepare(
          "SELECT count(*) n FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
        )
        .get(busy.dm.id, cancelledId) as { n: number };
      expect(wakes.n).toBe(0);
    }
    const busyOpens = logEntries().filter(
      (e) => e.type === "open" && e.config.brain && e.config.profile.id === busy.profile.id,
    );
    expect(busyOpens.length).toBeGreaterThanOrEqual(2);
  });

  it("wakes the chat-side for completed results, keeps brain output private, and continues the same brain session for a question", async () => {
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
    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "normal result acknowledged",
    );
    await until(
      () =>
        publicMessages(dm.id).some(
          (m) => m.senderKind === "agent" && m.body.includes("前台转述："),
        ),
      "normal result surfaced by chat-side",
    );
    const wake = sqlite
      .prepare(
        "SELECT sender_kind, sender_id, body FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
      )
      .get(dm.id, done.id) as any;
    expect(wake.sender_kind).toBe("assistant_brain_wake");
    expect(wake.body).toContain("内部唤醒");
    const visible = publicMessages(dm.id);
    expect(visible).toHaveLength(before + 1);
    expect(visible[visible.length - 1]!.body).toContain("前台转述：");
    expect(visible.some((m) => m.body === result.result.text)).toBe(false);
    const events = sqlite
      .prepare(
        "SELECT json_extract(payload, '$.kind') AS kind FROM assistant_brain_event WHERE brain_id=? AND task_id=? ORDER BY sequence",
      )
      .all(done.brainId, done.id) as { kind: string }[];
    expect(events.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["result_delivered", "result_acknowledged"]),
    );
    // Brain run never writes a public message via send_message: only structured submit is accepted for its principal.
    const brainOpen = logEntries().find(
      (e) => e.type === "open" && e.config.brain && e.config.instanceId === done.brainId,
    );
    expect(brainOpen).toBeTruthy();
    const brainToken = brainOpen.config.remote.secret as string;
    const brainChatWrite = await invoke(brainToken, "chat_send", {
      projectId: dm.projectId,
      chatId: dm.id,
      body: "brain should not speak publicly",
    });
    expect(brainChatWrite.body.ok).toBe(false);
    expect(publicMessages(dm.id).some((m) => m.body === "brain should not speak publicly")).toBe(
      false,
    );

    // Question is delivered by chat-side, then answer continues the same brain and session.
    const taskQ = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "M3_QUESTION_TASK",
      context: [],
    });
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
      () =>
        publicMessages(dm.id).some(
          (m) => m.senderKind === "agent" && m.body.includes("需要你补充：need human input"),
        ),
      "question surfaced by chat-side",
    );
    const brainCountBefore = (
      sqlite.prepare("SELECT count(*) n FROM assistant_brain").get() as { n: number }
    ).n;
    const sessionsBefore = (
      sqlite.prepare("SELECT count(*) n FROM assistant_brain_session").get() as { n: number }
    ).n;
    const answer = chats.sendMessage(
      dm.id,
      {
        senderKind: "human",
        senderId: ctx.userId,
        body: "M3_FOREGROUND_ANSWER_QUESTION 我的补充答案",
      },
      ctx,
    );
    expect(answer.id).toBeTruthy();
    const secondTask = await until(
      () =>
        brain
          .listAssistantBrainTasks(dm.id)
          .find((t) => t.sequence > questionTask.sequence && t.status === "completed"),
      "question answer task completed",
    );
    expect(secondTask.brainId).toBe(questionTask.brainId);
    expect(secondTask.brief).toBe(answer.body);
    expect(brain.getAssistantBrainResult(questionResult.id).answeredByTaskId).toBe(secondTask.id);
    expect(
      (sqlite.prepare("SELECT count(*) n FROM assistant_brain").get() as { n: number }).n,
    ).toBe(brainCountBefore);
    expect(
      (sqlite.prepare("SELECT count(*) n FROM assistant_brain_session").get() as { n: number }).n,
    ).toBe(sessionsBefore);
    const dispatchLog = logEntries().find(
      (e) => e.type === "question_dispatch" && e.questionId === questionResult.id,
    );
    expect(dispatchLog?.dispatched.ok).toBe(true);
  });

  it("wakes the chat-side on final failure so the user gets an explicit failure explanation", async () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "M3_FAIL_PERMANENT",
      context: [],
    });
    const bumped = new Set<number>();
    const failed = await until(
      () => {
        const t = taskById(task.id);
        if (t.status === "failed") return t;
        if (t.status === "retrying" && !bumped.has(t.attemptCount)) {
          bumped.add(t.attemptCount);
          sqlite
            .prepare(
              "UPDATE assistant_brain_task SET next_attempt_at = ? WHERE id = ? AND status = 'retrying'",
            )
            .run(Date.now() - 1000, task.id);
        }
        return undefined;
      },
      "brain failed",
      20_000,
    );
    expect(failed.errorCode).toBe("provider_unavailable");
    await until(
      () =>
        publicMessages(dm.id).some(
          (m) => m.senderKind === "agent" && m.body.includes("没有拿到结论"),
        ),
      "failure explained by chat-side",
    );
    const wake = sqlite
      .prepare(
        "SELECT body FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
      )
      .get(dm.id, task.id) as { body: string };
    expect(wake.body).toContain("最终失败");
    expect(wake.body).toContain("provider_unavailable");
    expect(brain.listAssistantBrainResults(dm.id)).toHaveLength(0);
  });

  it("treats a pending result as stale when newer human input arrives, rejects direct delivery, supports summarize/supersede, and never delivers expired output", async () => {
    const { dm, profile } = setupAssistant();
    const secret = await startHeldChatSide(profile.id, dm.id, "M3_FOREGROUND_HOLD_RACE");
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_STALE_RESULT", context: [] });
    const done = await until(() => {
      const t = taskById(task.id);
      return t.status === "completed" ? t : undefined;
    }, "stale candidate completed");
    const result = brain.listAssistantBrainResults(dm.id)[0]!;
    // Ensure the wake row exists first; then a new user message arrives while the chat-side
    // is still busy with the old turn.
    await until(
      () =>
        sqlite
          .prepare(
            "SELECT id FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
          )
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

    const summarized = await control(secret, {
      action: "claim",
      resultId: result.id,
      mode: "summarize",
    });
    expect(summarized.body.ok).toBe(true);
    expect(summarized.body.data.claimed).toBe(false);
    expect(summarized.body.data.result.stale).toBe(true);
    expect(brain.getAssistantBrainResult(result.id).deliveryStatus).toBe("pending");

    const superseded = await control(secret, {
      action: "supersede",
      resultId: result.id,
      reason: "已被新用户消息取代",
    });
    expect(superseded.body.ok).toBe(true);
    expect(superseded.body.data.result.deliveryStatus).toBe("superseded");
    expect(brain.getAssistantBrainResult(result.id).deliveryStatus).toBe("superseded");
    const wakes = sqlite
      .prepare(
        "SELECT count(*) n FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
      )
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
    const aSecret = await startHeldChatSide(
      a.profile.id,
      a.dm.id,
      "M3_FOREGROUND_HOLD_ISOLATION_A",
    );
    const bSecret = await startHeldChatSide(
      b.profile.id,
      b.dm.id,
      "M3_FOREGROUND_HOLD_ISOLATION_B",
    );

    const bTask = brain.enqueueAssistantBrainTask(b.dm.id, {
      brief: "M3_ISOLATION_B_TASK",
      context: [],
    });
    const bResult = await until(() => {
      const t = taskById(bTask.id);
      return t.status === "completed" ? brain.listAssistantBrainResults(b.dm.id)[0] : undefined;
    }, "b result pending");
    const bActive = brain.enqueueAssistantBrainTask(b.dm.id, {
      brief: "M3_HOLD_FOREVER_B",
      context: [],
    });
    await until(() => taskById(bActive.id).status === "running", "b active running");

    const aStatus = await control(aSecret, { action: "status" });
    expect(aStatus.body.ok).toBe(true);
    expect(aStatus.body.data.pendingResults).toEqual([]);
    expect(aStatus.body.data.queuedTasks).toEqual([]);
    expect(aStatus.body.data.activeTask).toBeNull();

    const wrongProject = await control(aSecret, { action: "status", projectId: "proj_not_mine" });
    expect(wrongProject.body.ok).toBe(false);

    const crossSteer = await control(aSecret, {
      action: "steer",
      taskId: bActive.id,
      body: "cross",
    });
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

    // B's own chat-side run can read its state (isolation check is not a global lockout).
    const bStatus = await control(bSecret, { action: "status" });
    expect(bStatus.body.ok).toBe(true);
    expect(bStatus.body.data.activeTask.id).toBe(bActive.id);
    expect(bStatus.body.data.pendingResults.map((p: any) => p.result.id)).toContain(bResult.id);

    // Brain principal and forged secrets cannot call the chat-side control tool.
    const bBrainOpen = await until(
      () =>
        logEntries().find(
          (e) => e.type === "open" && e.config.brain && e.config.profile.id === b.profile.id,
        ),
      "b brain open",
    );
    const brainCall = await control(bBrainOpen.config.remote.secret, {
      action: "status",
      projectId: project.id,
    });
    expect(brainCall.body.ok).toBe(false);
    const forged = await control("B".repeat(43), { action: "status", projectId: project.id });
    expect(forged.body.ok).toBe(false);

    // The chat-side tool is registered for the chat-side assistant and excluded from the brain allowlist.
    const chatSideRegistered: string[] = [];
    registerAssistantTools(
      { registerTool: (tool: { name: string }) => chatSideRegistered.push(tool.name) } as any,
      {} as any,
    );
    expect(chatSideRegistered).toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
    const brainRegistered: string[] = [];
    registerAssistantTools(
      { registerTool: (tool: { name: string }) => brainRegistered.push(tool.name) } as any,
      {} as any,
      { exclude: new Set([ASSISTANT_BRAIN_CONTROL_TOOL]) },
    );
    expect(brainRegistered).not.toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
    expect(brainRegistered).toContain("sprout_observe");
    const chatSideReady = logEntries().find(
      (e) => e.type === "ready" && !e.brain && e.profileId === a.profile.id,
    );
    const brainReady = logEntries().find(
      (e) => e.type === "ready" && e.brain && e.profileId === b.profile.id,
    );
    expect(chatSideReady?.tools).toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
    const chatSide = logEntries().find(
      (entry) =>
        entry.type === "open" && !entry.config.brain && entry.config.profile.id === b.profile.id,
    )?.config;
    const workingSide = logEntries().find(
      (entry) =>
        entry.type === "open" && entry.config.brain && entry.config.profile.id === b.profile.id,
    )?.config;
    expect(chatSide).toMatchObject({
      side: "chat",
      resources: { kind: "disabled" },
    });
    expect(workingSide).toMatchObject({ side: "working" });
    expect(workingSide.sessionId).not.toBe(chatSide.sessionId);
    expect(brainReady?.tools).not.toContain(ASSISTANT_BRAIN_CONTROL_TOOL);
  });

  it("does not lose a result when claim/acknowledge happens before the public reply and the run fails", async () => {
    const { dm, profile } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "M3_CLAIM_FAIL_RESULT",
      context: [],
    });
    await until(() => taskById(task.id).status === "completed", "claim-failure task completed");
    const result = await until(
      () => brain.listAssistantBrainResults(dm.id)[0],
      "claim-failure result record",
    );
    const attempt = await until(
      () => logEntries().find((e) => e.type === "claim_fail_attempt"),
      "claim-failure logged attempt",
    );
    expect(attempt.claim.ok).toBe(true);
    expect(attempt.claim.data.claimed).toBe(true);
    expect(attempt.claim.data.result.result.deliveryStatus).toBe("pending");
    expect(attempt.ack.ok).toBe(true);
    expect(attempt.ack.data.result.deliveryStatus).toBe("pending");

    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "claim-failure result recovered and acknowledged",
    );
    const recovered = brain.getAssistantBrainResult(result.id);
    const deliveredRow = sqlite
      .prepare("SELECT delivered_message_id FROM assistant_brain_result WHERE id=?")
      .get(result.id) as { delivered_message_id: string | null };
    expect(deliveredRow.delivered_message_id).toBeTruthy();
    const publicAgent = publicMessages(dm.id).filter((m) => m.senderKind === "agent");
    expect(
      publicAgent.filter((m) => m.body.includes("前台转述：M3_CLAIM_FAIL_RESULT")),
    ).toHaveLength(1);
    expect(deliveredRow.delivered_message_id).toBe(publicAgent[0]!.id);
    expect(recovered.deliveryStatus).toBe("acknowledged");
    const wakeMessage = sqlite
      .prepare(
        "SELECT id, body FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
      )
      .get(dm.id, task.id) as { id: string; body: string };
    expect(wakeMessage.id).toBeTruthy();
    const wakeTrack = await until(() => {
      const row = sqlite
        .prepare("SELECT state, attempts FROM assistant_brain_wake WHERE task_id=?")
        .get(task.id) as { state: string; attempts: number } | undefined;
      return row?.state === "consumed" ? row : undefined;
    }, "claim-failure wake consumed");
    expect(wakeTrack.attempts).toBeGreaterThanOrEqual(2);
    expect(wakeTrack.state).toBe("consumed");
    const maybe = await until(
      () =>
        logEntries().find(
          (e) => e.type === "open" && !e.config.brain && e.config.profile.id === profile.id,
        ),
      "chat-side runner opened",
    );
    expect(maybe).toBeTruthy();
    // 重复 tick 不重复公开或重复唤醒。
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(
      publicMessages(dm.id).filter(
        (m) => m.senderKind === "agent" && m.body.includes("前台转述：M3_CLAIM_FAIL_RESULT"),
      ).length,
    ).toBe(1);
    expect(
      (
        sqlite
          .prepare(
            "SELECT count(*) n FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
          )
          .get(dm.id, task.id) as { n: number }
      ).n,
    ).toBe(1);
  });

  it("recovers a wake attached to a failing run and re-delivers the result once without duplicate wakes", async () => {
    const { dm } = setupAssistant();
    const trigger = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "M3_FAIL_WAKE_DELAY 先处理这个" },
      ctx,
    );
    await until(
      () => logEntries().find((e) => e.type === "prompt" && !e.brain && e.messageId === trigger.id),
      "failing chat-side prompt",
    );
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_WAKE_RECOVER", context: [] });
    await until(() => taskById(task.id).status === "completed", "wake recovery task completed");
    const result = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === task.id),
      "wake recovery result",
    );
    const wake = await until(
      () =>
        sqlite
          .prepare(
            "SELECT id FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
          )
          .get(dm.id, task.id) as { id: string } | undefined,
      "recovery wake inserted",
    );
    const linkedRun = await until(
      () =>
        sqlite.prepare("SELECT run_id FROM agent_run_input WHERE message_id=?").get(wake.id) as
          | { run_id: string }
          | undefined,
      "wake linked to failing run",
    );
    expect(linkedRun.run_id).toBeTruthy();
    const failedRun = await until(() => {
      const row = sqlite
        .prepare("SELECT status FROM agent_run WHERE id=?")
        .get(linkedRun.run_id) as { status: string } | undefined;
      return row?.status === "failed" ? row : undefined;
    }, "wake-linked chat-side run failed");
    expect(failedRun.status).toBe("failed");
    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "recovered wake result acknowledged",
    );
    const delivered = brain.getAssistantBrainResult(result.id);
    const deliveredRow = sqlite
      .prepare("SELECT delivered_message_id FROM assistant_brain_result WHERE id=?")
      .get(result.id) as { delivered_message_id: string | null };
    expect(deliveredRow.delivered_message_id).toBeTruthy();
    const publicAgent = publicMessages(dm.id).filter((m) => m.senderKind === "agent");
    expect(publicAgent.filter((m) => m.body.includes("前台转述：brain-result:"))).toHaveLength(1);
    expect(deliveredRow.delivered_message_id).toBe(
      publicAgent.find((m) => m.body.includes("前台转述：brain-result:"))!.id,
    );
    expect(delivered.deliveryStatus).toBe("acknowledged");
    const track = await until(() => {
      const row = sqlite
        .prepare("SELECT state, attempts FROM assistant_brain_wake WHERE task_id=?")
        .get(task.id) as { state: string; attempts: number } | undefined;
      return row?.state === "consumed" ? row : undefined;
    }, "recovered wake consumed");
    expect(track.state).toBe("consumed");
    expect(track.attempts).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(
      (
        sqlite
          .prepare(
            "SELECT count(*) n FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
          )
          .get(dm.id, task.id) as { n: number }
      ).n,
    ).toBe(1);
    expect(publicAgent.filter((m) => m.body.includes("前台转述：brain-result:"))).toHaveLength(1);
    expect(
      (
        sqlite
          .prepare("SELECT count(*) n FROM agent_run_input WHERE message_id=?")
          .get(wake.id) as { n: number }
      ).n,
    ).toBe(1);
  });

  it("keeps a source-message cancel intent idempotent after the next queued task becomes active", async () => {
    const { dm } = setupAssistant();
    const a = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_HOLD_FOREVER", context: [] });
    await until(() => taskById(a.id).status === "running", "cancel race A running");
    const b = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_HOLD_STEER", context: [] });
    expect(taskById(b.id).status).toBe("queued");
    const human = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "取消大脑任务" },
      ctx,
    );
    expect(taskById(a.id).status).toBe("cancelled");
    const intent = sqlite
      .prepare("SELECT target_task_id FROM assistant_brain_human_intent WHERE source_message_id=?")
      .get(human.id) as { target_task_id: string | null };
    expect(intent.target_task_id).toBe(a.id);
    const race = await until(
      () => logEntries().find((e) => e.type === "cancel_race"),
      "chat-side cancel race executed",
    );
    expect(race.active.id).toBe(b.id);
    expect(race.cancel.ok).toBe(true);
    expect(race.cancel.data.changed).toBe(false);
    expect(race.cancel.data.task.id).toBe(a.id);
    expect(taskById(b.id).status).toBe("running");
    expect(taskById(a.id).status).toBe("cancelled");
  });

  it("rejects forged answers to pending questions from wake-only runs but continues delivered questions from real Human replies", async () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, {
      brief: "M3_PENDING_QUESTION_FORGE",
      context: [],
    });
    await until(() => taskById(task.id).status === "completed", "pending question task completed");
    const result = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === task.id),
      "pending question result",
    );
    expect(result.result.kind).toBe("question");
    const forge = await until(
      () => logEntries().find((e) => e.type === "pending_question_forge"),
      "wake-only forge attempted",
    );
    expect(forge.pending.result.deliveryStatus).toBe("pending");
    expect(forge.pending.stale).toBe(false);
    expect(forge.forged.ok).toBe(false);
    const stillPending = brain.getAssistantBrainResult(result.id);
    expect(stillPending.deliveryStatus).toBe("pending");
    expect(stillPending.answeredByTaskId).toBeNull();
    expect(
      (
        sqlite
          .prepare("SELECT delivered_message_id AS id FROM assistant_brain_result WHERE id=?")
          .get(result.id) as { id: string | null }
      ).id,
    ).toBeNull();
    expect(brain.listAssistantBrainTasks(dm.id)).toHaveLength(1);
    await until(
      () => publicMessages(dm.id).some((m) => m.body.includes("伪造回答被拒绝")),
      "forge rejection reply surfaced",
    );

    // Real Human reply cannot answer a question that was never publicly presented.
    const reply = chats.sendMessage(
      dm.id,
      {
        senderKind: "human",
        senderId: ctx.userId,
        body: "M3_FOREGROUND_ANSWER_QUESTION 但问题还没公开",
      },
      ctx,
    );
    const rejected = await until(
      () => logEntries().find((e) => e.type === "question_dispatch" && e.questionId === result.id),
      "pending question Human answer attempted",
    );
    expect(rejected.dispatched.ok).toBe(false);
    expect(taskById(task.id).status).toBe("completed");
    expect(brain.listAssistantBrainTasks(dm.id)).toHaveLength(1);
    expect(brain.getAssistantBrainResult(result.id).answeredByTaskId).toBeNull();
    expect(publicMessages(dm.id).some((m) => m.id === reply.id)).toBe(true);
  });

  it("delivers a result after a consumed real-Human steer supplement, while unconsumed newer Human input stays stale", async () => {
    const { dm } = setupAssistant();
    const trigger = chats.sendMessage(
      dm.id,
      {
        senderKind: "human",
        senderId: ctx.userId,
        body: "M3_FOREGROUND_DISPATCH_SETTLE 先开始后台任务",
      },
      ctx,
    );
    const active = await until(
      () => brain.listAssistantBrainTasks(dm.id).find((t) => t.status === "running"),
      "steer task started",
    );
    const supplement = chats.sendMessage(
      dm.id,
      {
        senderKind: "human",
        senderId: ctx.userId,
        body: "M3_FOREGROUND_STEER_SUPPLEMENT 补充真实要求",
      },
      ctx,
    );
    await until(
      () => logEntries().find((e) => e.type === "chat-side_steer_supplement"),
      "chat-side steered real Human supplement",
    );
    const done = await until(() => {
      const t = taskById(active.id);
      return t.status === "completed" ? t : undefined;
    }, "consumed-steer task completed");
    expect(done.status).toBe("completed");
    const steerRow = sqlite
      .prepare(
        "SELECT source_message_id FROM assistant_brain_steer WHERE task_id=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(done.id) as { source_message_id: string | null };
    expect(steerRow.source_message_id).toBe(supplement.id);
    const result = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === done.id),
      "consumed-steer result",
    );
    expect(result.result.text).toContain("updated:");
    expect(result.result.text).toContain("补充要求：采用新范围 M3_STEER_APPLIED");
    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "consumed-steer result delivered",
    );
    expect(
      publicMessages(dm.id).some(
        (m) =>
          m.senderKind === "agent" &&
          m.body.includes("前台转述：updated:") &&
          m.body.includes("补充要求：采用新范围 M3_STEER_APPLIED"),
      ),
    ).toBe(true);
    expect(publicMessages(dm.id).some((m) => m.body.includes("补充说明：后台结果已经落后"))).toBe(
      false,
    );
    const taskRow = sqlite
      .prepare("SELECT source_message_id FROM assistant_brain_task WHERE id=?")
      .get(done.id) as { source_message_id: string | null };
    expect(taskRow.source_message_id).toBe(trigger.id);

    // 未消费的新 Human 消息仍使结果 stale，不因支持已消费 steer 而放宽。
    const second = setupAssistant();
    const secondSecret = await startHeldChatSide(
      second.profile.id,
      second.dm.id,
      "M3_FOREGROUND_HOLD_UNCONSUMED_STEER",
    );
    const staleTask = brain.enqueueAssistantBrainTask(second.dm.id, {
      brief: "M3_STALE_AFTER_STEER_EXTENSION",
      context: [],
    });
    await until(
      () => taskById(staleTask.id).status === "completed",
      "unconsumed-stale task completed",
    );
    const staleResult = await until(
      () => brain.listAssistantBrainResults(second.dm.id)[0],
      "unconsumed-stale result",
    );
    await until(
      () =>
        sqlite
          .prepare(
            "SELECT id FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
          )
          .get(second.dm.id, staleTask.id),
      "unconsumed-stale wake inserted",
    );
    const newer = chats.sendMessage(
      second.dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "直接回答 新的未消费补充" },
      ctx,
    );
    const status = await control(secondSecret, { action: "status" });
    expect(status.body.ok).toBe(true);
    const pending = status.body.data.pendingResults.find(
      (p: any) => p.result.id === staleResult.id,
    );
    expect(pending?.stale).toBe(true);
    expect(pending?.staleSinceMessageId).toBe(newer.id);
  });

  it("filters hidden brain wake messages from observe, run inputs, read markers, and thread anchors", async () => {
    const { dm, profile, project, worker } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_WAKE_PRIVACY", context: [] });
    await until(() => taskById(task.id).status === "completed", "privacy task completed");
    const result = await until(() => brain.listAssistantBrainResults(dm.id)[0], "privacy result");
    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "privacy result delivered",
    );
    const wake = await until(
      () =>
        sqlite
          .prepare(
            "SELECT id, body, sender_id FROM message WHERE chat_id=? AND sender_kind='assistant_brain_wake' AND sender_id=?",
          )
          .get(dm.id, task.id) as { id: string; body: string; sender_id: string } | undefined,
      "privacy wake row",
    );
    const secret = await startHeldChatSide(profile.id, dm.id, "M3_FOREGROUND_HOLD_PRIVACY");
    const observed = await invoke(secret, "observe", {
      view: "chat",
      chatId: dm.id,
    });
    expect(observed.status).toBe(200);
    expect(observed.body.ok).toBe(true);
    const observedText = JSON.stringify(observed.body);
    expect(observedText).not.toContain(wake.id);
    expect(observedText).not.toContain(wake.body);
    expect(observedText).not.toContain("assistant_brain_wake");

    const inputRow = await until(
      () =>
        sqlite.prepare("SELECT run_id FROM agent_run_input WHERE message_id=?").get(wake.id) as
          | { run_id: string }
          | undefined,
      "wake input linked run",
    );
    expect(inputRow.run_id).toBeTruthy();
    expect(listAgentRunInputs(inputRow.run_id, ctx).map((i) => i.messageId)).not.toContain(wake.id);

    let markError: any;
    try {
      markChatRead(dm.id, wake.id, ctx);
    } catch (error) {
      markError = error;
    }
    expect(markError?.code).toBe("not_found");
    let threadError: any;
    try {
      createThread({ parentChatId: dm.id, anchorMessageId: wake.id, body: "伪造话题" }, ctx);
    } catch (error) {
      threadError = error;
    }
    expect(threadError?.code).toBe("conflict");
    expect(publicMessages(dm.id).some((m) => m.id === wake.id)).toBe(false);
    const normalDm = chats.createDirectChat(project.id, worker.id, ctx).chat;
    const thread = createThread({ parentChatId: normalDm.id }, ctx);
    const hiddenAnchorId = `${wake.id}_thread_copy`;
    sqlite
      .prepare(
        "INSERT INTO message (id, chat_id, sender_kind, sender_id, body) VALUES (?, ?, 'assistant_brain_wake', ?, ?)",
      )
      .run(hiddenAnchorId, thread.chat.id, task.id, wake.body);
    sqlite
      .prepare("UPDATE chat_thread SET anchor_message_id=? WHERE chat_id=?")
      .run(hiddenAnchorId, thread.chat.id);
    expect(getThread(thread.chat.id).anchorMessageId).toBeUndefined();
    expect(chats.getChat(thread.chat.id, ctx).thread?.anchorMessageId).toBeUndefined();
    const firstMessage = chats.sendMessage(
      thread.chat.id,
      { senderKind: "human", senderId: ctx.userId, body: "legacy thread input" },
      ctx,
      {},
      [],
      { wake: false },
    );
    const { preparePiMessage } = await import("../src/server/message-skills");
    const prepared = await preparePiMessage(
      { projectId: project.id, chatId: thread.chat.id, messageId: firstMessage.id },
      { kind: "disabled" },
      ctx,
    );
    expect(prepared.text).not.toContain(hiddenAnchorId);
    expect(prepared.text).not.toContain(wake.body);
  });

  it("commits only explicitly presented result claims and keeps unrelated replies pending", async () => {
    const { dm, profile } = setupAssistant();
    const secret = await startHeldChatSide(profile.id, dm.id, "M3_FOREGROUND_HOLD_MULTI_CLAIM");
    const runId = (
      await until(
        () =>
          sqlite
            .prepare("SELECT id FROM agent_run WHERE chat_id=? AND status='running'")
            .get(dm.id) as { id: string } | undefined,
        "chat-side running",
      )
    ).id;
    const firstTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_MULTI_FIRST" });
    const first = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === firstTask.id),
      "first pending result",
    );
    expect((await control(secret, { action: "claim", resultId: first.id })).body.ok).toBe(true);
    const secondTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_MULTI_SECOND" });
    const second = await until(
      () => brain.listAssistantBrainResults(dm.id).find((r) => r.taskId === secondTask.id),
      "second pending result",
    );
    expect((await control(secret, { action: "claim", resultId: second.id })).body.ok).toBe(true);
    completeAgentRun(runId, "Only second result", "stop", ctx, [second.id]);
    expect(brain.getAssistantBrainResult(first.id).deliveryStatus).toBe("pending");
    expect(brain.getAssistantBrainResult(second.id).deliveryStatus).toBe("acknowledged");
    expect(publicMessages(dm.id).filter((m) => m.body === "Only second result")).toHaveLength(1);
    expect(publicMessages(dm.id).some((m) => m.body.includes("sprout-brain-results"))).toBe(false);
    const storedActivity = JSON.parse(
      (
        sqlite.prepare("SELECT activity FROM agent_run WHERE id=?").get(runId) as {
          activity: string;
        }
      ).activity,
    );
    expect(JSON.stringify(storedActivity)).not.toContain("sprout-brain-results");

    const activity = await import("../src/server/pi-host/run-activity");
    const markerRunId = "run-marker-sanitize";
    activity.recordRunActivity(
      markerRunId,
      { type: "progress", id: markerRunId, kind: "text_delta", text: "公开说明" },
      Date.now(),
    );
    activity.recordRunActivity(
      markerRunId,
      {
        type: "progress",
        id: markerRunId,
        kind: "text_delta",
        text: "\n<!-- sprout-brain-results:",
      },
      Date.now(),
    );
    expect(activity.readRunReplyText(markerRunId)).toBe("公开说明");
    activity.recordRunActivity(
      markerRunId,
      { type: "progress", id: markerRunId, kind: "text_delta", text: ' ["res_1"] -->' },
      Date.now(),
    );
    expect(activity.readRunReplyText(markerRunId)).toBe("公开说明");
    activity.recordRunActivity(
      markerRunId,
      {
        type: "progress",
        id: markerRunId,
        kind: "text_end",
        text: '公开说明\n<!-- sprout-brain-results: ["res_1"] -->',
      },
      Date.now(),
    );
    expect(activity.readRunActivity(markerRunId)?.entries).toEqual([]);
    expect(activity.readRunActivity(markerRunId)?.responseStream?.text).toBe("公开说明");
    expect(activity.readRunActivity(markerRunId)?.latestKind).toBe("response_stream");
    expect(activity.readRunReplyText(markerRunId)).toBe("公开说明");
    activity.clearRunActivity(markerRunId);

    const separate = setupAssistant();
    const unrelatedSecret = await startHeldChatSide(
      separate.profile.id,
      separate.dm.id,
      "M3_FOREGROUND_HOLD_UNRELATED",
    );
    const unrelatedRun = (
      await until(
        () =>
          sqlite
            .prepare("SELECT id FROM agent_run WHERE chat_id=? AND status='running'")
            .get(separate.dm.id) as { id: string } | undefined,
        "unrelated chat-side running",
      )
    ).id;
    brain.enqueueAssistantBrainTask(separate.dm.id, { brief: "M3_UNRELATED_RESULT" });
    const unpresented = await until(
      () => brain.listAssistantBrainResults(separate.dm.id)[0],
      "unpresented result",
    );
    expect(
      (await control(unrelatedSecret, { action: "claim", resultId: unpresented.id })).body.ok,
    ).toBe(true);
    completeAgentRun(unrelatedRun, "好的", "stop", ctx);
    expect(brain.getAssistantBrainResult(unpresented.id).deliveryStatus).toBe("pending");
    expect(publicMessages(separate.dm.id).some((m) => m.body === "好的")).toBe(true);
  });

  it("rolls back a stale claimed reply and preserves no-source freshness before the wake", async () => {
    const { dm, profile } = setupAssistant();
    const secret = await startHeldChatSide(profile.id, dm.id, "M3_FOREGROUND_HOLD_STALE_COMMIT");
    const runId = (
      await until(
        () =>
          sqlite
            .prepare("SELECT id FROM agent_run WHERE chat_id=? AND status='running'")
            .get(dm.id) as { id: string } | undefined,
        "chat-side running",
      )
    ).id;
    brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_STALE_CLAIM" });
    const result = await until(
      () => brain.listAssistantBrainResults(dm.id)[0],
      "claimed candidate",
    );
    expect((await control(secret, { action: "claim", resultId: result.id })).body.ok).toBe(true);
    const newer = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "更新需求" },
      ctx,
    );
    expect(() => completeAgentRun(runId, "Stale result text", "stop", ctx, [result.id])).toThrow(
      /过期/,
    );
    expect(publicMessages(dm.id).every((m) => !m.body.includes("Stale result text"))).toBe(true);
    expect(brain.getAssistantBrainResult(result.id).deliveryStatus).toBe("pending");
    expect(brain.assistantBrainResultFreshnessView(dm.id, result).staleSinceMessageId).toBe(
      newer.id,
    );
    settleAgentRun(
      runId,
      {
        status: "failed",
        errorCode: "test_failure",
        errorMessage: "test",
        reply: "Stale result text",
      },
      ctx,
    );
    expect(publicMessages(dm.id).every((m) => !m.body.includes("Stale result text"))).toBe(true);

    const other = setupAssistant();
    await startHeldChatSide(other.profile.id, other.dm.id, "M3_FOREGROUND_HOLD_NO_SOURCE");
    const task = brain.enqueueAssistantBrainTask(other.dm.id, { brief: "M3_HOLD_STEER no source" });
    await until(() => taskById(task.id).status === "running", "no-source brain active");
    const newerDuringTask = chats.sendMessage(
      other.dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "任务执行期间新要求" },
      ctx,
    );
    brain.appendAssistantBrainSteer(task.id, "internal steer");
    const after = await until(
      () => brain.listAssistantBrainResults(other.dm.id).find((r) => r.taskId === task.id),
      "result after new Human before wake",
    );
    expect(brain.assistantBrainResultFreshnessView(other.dm.id, after).staleSinceMessageId).toBe(
      newerDuringTask.id,
    );
  });

  it("does not consume a failed wake while another run temporarily owns the result claim", async () => {
    const { dm, profile } = setupAssistant();
    const originalHuman = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "M3_FOREGROUND_HOLD_WAKE_A" },
      ctx,
      {},
      [],
      { wake: false },
    );
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "M3_WAKE_ACROSS_CLAIMS" });
    brain.claimNextAssistantBrainTask(dm.id);
    const result = brain.completeAssistantBrainAttempt(task.id, {
      attemptNumber: 1,
      consumedSteerSequence: 0,
      result: { kind: "message", text: "wake across claims" },
    }).result;
    wakeAssistantBrainChatSideForChat(dm.id);
    const a = sqlite
      .prepare("SELECT id, instance_id FROM agent_run WHERE chat_id=? AND status='queued'")
      .get(dm.id) as { id: string; instance_id: string };
    transitionAgentRun(
      a.id,
      "failed",
      { errorCode: "test", errorMessage: "A failed before open" },
      ctx,
    );
    const b = reattachMessageToRun(originalHuman.id, dm, { id: a.instance_id }, ctx).runId;
    const bRun = getAgentRun(b, ctx);
    transitionAgentRun(
      b,
      "running",
      {
        configSnapshot: {
          purpose: "assistant",
          provider: "fixture",
          model: "fixture/model",
          thinking: "medium",
          tools: [],
          extensions: [],
          sessionId: bRun.sessionId,
          sessionFile: "/tmp/test-brain-claim.jsonl",
          cwd: "/tmp",
          sdkVersion: "test",
          profile: {
            id: profile.id,
            name: profile.name,
            persona: profile.persona,
            harness: "pi",
            model: profile.model!,
            effort: profile.effort!,
            updatedAt: profile.updatedAt,
          },
        },
      },
      ctx,
    );
    expect(brain.claimAssistantBrainResultForRun(result.id, b).claimed).toBe(true);
    expect(
      (
        sqlite
          .prepare(
            "SELECT run_id FROM agent_run_input i JOIN message m ON m.id=i.message_id WHERE m.sender_kind='assistant_brain_wake' AND m.sender_id=?",
          )
          .get(task.id) as { run_id: string }
      ).run_id,
    ).toBe(a.id);
    wakeAssistantBrainChatSideForChat(dm.id);
    expect(
      (
        sqlite.prepare("SELECT state FROM assistant_brain_wake WHERE task_id=?").get(task.id) as {
          state: string;
        }
      ).state,
    ).toBe("active");
    settleAgentRun(b, { status: "failed", errorCode: "test", errorMessage: "B failed" }, ctx);
    wakeAssistantBrainChatSideForChat(dm.id);
    await until(
      () => brain.getAssistantBrainResult(result.id).deliveryStatus === "acknowledged",
      "C delivers exactly once",
    );
    expect(
      brain
        .listAssistantBrainEvents(dm.id)
        .filter(
          (e) => e.payload.kind === "result_acknowledged" && e.payload.resultId === result.id,
        ),
    ).toHaveLength(1);
    expect(publicMessages(dm.id).filter((m) => m.body.includes(result.result.text))).toHaveLength(
      1,
    );
  });

  it("deduplicates identical dispatches from one source message but creates independent tasks for different briefs, and validates expected task ids", async () => {
    const { dm, profile } = setupAssistant();
    const secret = await startHeldChatSide(profile.id, dm.id, "M3_FOREGROUND_HOLD_SOURCE_DEDUP");
    const source = sqlite
      .prepare(
        "SELECT id FROM message WHERE chat_id=? AND sender_kind='human' ORDER BY rowid DESC LIMIT 1",
      )
      .get(dm.id) as { id: string };
    await until(() => {
      const row = sqlite
        .prepare("SELECT disposition FROM agent_run_input WHERE message_id=?")
        .get(source.id) as { disposition: string } | undefined;
      return row?.disposition === "delivered";
    }, "source human message delivered to held chat-side");
    const first = await control(secret, { action: "dispatch", brief: "M3_HOLD_STEER" });
    expect(first.body.ok).toBe(true);
    expect(first.body.data.deduplicated).toBe(false);
    const duplicate = await control(secret, { action: "dispatch", brief: "M3_HOLD_STEER" });
    expect(duplicate.body.ok).toBe(true);
    expect(duplicate.body.data.deduplicated).toBe(true);
    expect(duplicate.body.data.task.id).toBe(first.body.data.task.id);
    const other = await control(secret, {
      action: "dispatch",
      brief: "M3_SECOND_BRIEF_SAME_SOURCE",
    });
    expect(other.body.ok).toBe(true);
    expect(other.body.data.deduplicated).toBe(false);
    expect(other.body.data.task.id).not.toBe(first.body.data.task.id);
    const taskRows = sqlite
      .prepare("SELECT id, source_message_id FROM assistant_brain_task WHERE source_message_id=?")
      .all(source.id) as { id: string; source_message_id: string }[];
    expect(taskRows).toHaveLength(2);
    expect(taskRows.map((r) => r.id).sort()).toEqual(
      [first.body.data.task.id, other.body.data.task.id].sort(),
    );

    await until(
      () => taskById(first.body.data.task.id).status === "running",
      "first same-source task starts",
    );
    const wrongSteer = await control(secret, {
      action: "steer",
      taskId: "task_wrong",
      body: "不应应用",
    });
    expect(wrongSteer.body.ok).toBe(false);
    const wrongCancel = await control(secret, { action: "cancel", taskId: "task_wrong" });
    expect(wrongCancel.body.ok).toBe(false);
    expect(taskById(first.body.data.task.id).status).toBe("running");
    expect(taskById(other.body.data.task.id).status).toBe("queued");
  });

  it("binds deterministic dispatch and cancellation to the explicit Human source across later messages", async () => {
    const { dm, profile } = setupAssistant();
    const secret = await startHeldChatSide(
      profile.id,
      dm.id,
      "请让大脑执行 M3_HOLD_FOREVER M3_FOREGROUND_HOLD_DETERMINISTIC",
    );
    const source = publicMessages(dm.id).find((m) => m.senderKind === "human")!;
    const a = await until(() => brain.listAssistantBrainTasks(dm.id)[0], "deterministic dispatch");
    await until(() => taskById(a.id).status === "running", "deterministic A running");
    await until(
      () =>
        sqlite
          .prepare("SELECT 1 FROM agent_run_input WHERE message_id=? AND disposition='delivered'")
          .get(source.id),
      "dispatch Human delivered",
    );
    const reuse = await control(secret, {
      action: "dispatch",
      sourceMessageId: source.id,
      brief: "refined brief",
    });
    expect(reuse.body.data.task.id).toBe(a.id);
    expect(reuse.body.data.deduplicated).toBe(true);
    const independentInput = {
      action: "dispatch",
      sourceMessageId: source.id,
      independentRequest: true,
      brief: "M3_HOLD_STEER independent",
    };
    const independent = await control(secret, independentInput);
    const b = independent.body.data.task;
    expect(b.id).not.toBe(a.id);
    expect((await control(secret, independentInput)).body.data.task.id).toBe(b.id);
    const cancelSource = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "取消大脑任务" },
      ctx,
    );
    expect(taskById(a.id).status).toBe("cancelled");
    await until(() => taskById(b.id).status === "running", "next task B active");
    const thanks = chats.sendMessage(
      dm.id,
      { senderKind: "human", senderId: ctx.userId, body: "谢谢" },
      ctx,
    );
    await until(
      () =>
        sqlite
          .prepare("SELECT 1 FROM agent_run_input WHERE message_id=? AND disposition='delivered'")
          .get(thanks.id),
      "later Human delivered",
    );
    const replay = await control(secret, {
      action: "cancel",
      sourceMessageId: cancelSource.id,
      taskId: a.id,
    });
    expect(replay.body.data.task.id).toBe(a.id);
    expect(replay.body.data.changed).toBe(false);
    expect((await control(secret, { action: "cancel" })).body.ok).toBe(false);
    expect(
      (await control(secret, { action: "cancel", sourceMessageId: cancelSource.id, taskId: b.id }))
        .body.ok,
    ).toBe(false);
    expect(taskById(b.id).status).toBe("running");
  });

  it("recovers queued wakes interrupted by host shutdown while preserving explicit user stops", async () => {
    function createQueuedWake() {
      const { dm } = setupAssistant();
      const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "queue wake" });
      brain.claimNextAssistantBrainTask(dm.id);
      const result = brain.completeAssistantBrainAttempt(task.id, {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "wake result" },
      }).result;
      wakeAssistantBrainChatSideForChat(dm.id);
      const run = sqlite
        .prepare("SELECT id, status FROM agent_run WHERE chat_id=? AND status='queued'")
        .get(dm.id) as { id: string; status: string };
      expect(run.status).toBe("queued");
      return { dm, task, result, run };
    }
    const system = createQueuedWake();
    const user = createQueuedWake();
    abortAgentRun(user.run.id, ctx);
    interruptActiveAgentRuns();
    expect(
      (
        sqlite.prepare("SELECT status FROM agent_run WHERE id=?").get(system.run.id) as {
          status: string;
        }
      ).status,
    ).toBe("interrupted");
    wakeAssistantBrainChatSideForChat(user.dm.id);
    expect(
      (
        sqlite
          .prepare("SELECT state FROM assistant_brain_wake WHERE task_id=?")
          .get(user.task.id) as { state: string }
      ).state,
    ).toBe("stopped");
    wakeAssistantBrainChatSideForChat(system.dm.id);
    await until(
      () => brain.getAssistantBrainResult(system.result.id).deliveryStatus === "acknowledged",
      "system interruption recovered",
    );
    wakeAssistantBrainChatSideForChat(user.dm.id);
    wakeAssistantBrainChatSideForChat(user.dm.id);
    expect(brain.getAssistantBrainResult(user.result.id).deliveryStatus).toBe("pending");
    expect(
      (
        sqlite.prepare("SELECT count(*) n FROM agent_run WHERE chat_id=?").get(user.dm.id) as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });
});
