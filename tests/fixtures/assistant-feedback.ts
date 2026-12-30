import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { startModelFixture } from "../../scripts/verify/lib/model-fixture.mjs";

const directory =
  process.env.ASSISTANT_FEEDBACK_DIR ?? mkdtempSync(join(tmpdir(), "assistant-feedback-"));
mkdirSync(directory, { recursive: true });
const fixture = await startModelFixture({ privateDir: directory });
let dispatch: (request: Request) => Promise<Response>;
let initialize: (request: Request) => unknown;
const server = createServer(async (incoming, outgoing) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const request = new Request(`http://127.0.0.1${incoming.url}`, {
      method: incoming.method,
      headers: incoming.headers as HeadersInit,
      body: Buffer.concat(chunks),
    });
    initialize(request);
    const response = await dispatch(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  } catch (error) {
    outgoing.writeHead(500);
    outgoing.end(String(error));
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
Object.assign(process.env, {
  DATABASE_URL: join(directory, "app.sqlite"),
  PI_CODING_AGENT_DIR: fixture.agentDir,
  PI_TELEMETRY: "0",
  SPROUT_PI_ENABLED: "true",
  SPROUT_PI_DATA_DIR: join(directory, "pi"),
  SPROUT_REPO_DIR: join(directory, "repos"),
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  PORT: String(address.port),
  APP_ORIGIN: `http://127.0.0.1:${address.port}`,
});
const { migrateDatabase } = await import("../../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../../src/db");
const { startRuntime, shutdownRuntime } = await import("../../src/server/runtime");
({ remoteAgentResponse: dispatch } = await import("../../src/server/remote-agent-gateway"));
({ initializeRequestContext: initialize } = await import("../../src/server/request-context"));
const { createProject } = await import("../../src/domain/project");
const { createAgentProfile, getAgentProfile, addProjectMember } =
  await import("../../src/domain/agent");
const chats = await import("../../src/domain/chat");
const ctx = { userId: "feedback-human", requestId: "req_11111111" };
const until = async <T>(read: () => T | undefined, label: string) => {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    fixture.assertHealthy();
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timeout: ${label}`);
};
type FinishedRun = {
  id: string;
  config_snapshot: string;
  status: string;
  error_message: string | null;
};
const finished = (chatId: string) =>
  until(
    () =>
      sqlite
        .prepare(
          "SELECT * FROM agent_run WHERE chat_id=? AND status IN ('completed','failed') ORDER BY rowid DESC",
        )
        .get(chatId) as FinishedRun | undefined,
    "actual installed Pi run",
  );
function toolResults(run: FinishedRun) {
  assert.equal(run.status, "completed", run.error_message ?? "completed model turn");
  const snapshot = JSON.parse(run.config_snapshot);
  return {
    snapshot,
    tools: readFileSync(snapshot.sessionFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.message?.role === "toolResult")
      .map((entry) => entry.message),
  };
}
try {
  await startRuntime();
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(ctx.userId, "Human", "feedback@example.test");
  const project = createProject({ name: "Feedback native assistant" }, ctx);
  fixture.materializeProvider(
    join(process.env.SPROUT_PI_DATA_DIR!, "users", ctx.userId, "provider"),
  );
  fixture.materializeProfile(
    join(process.env.SPROUT_PI_DATA_DIR!, "projects", project.id, "profile"),
  );
  const helper = getAgentProfile(project.leadProfileId!, ctx);
  const worker = createAgentProfile(
    { name: "Amenda", model: fixture.model("chatMentioned"), effort: "off" },
    ctx,
  );
  addProjectMember(project.id, worker.id, ctx);
  const source = chats.createDirectChat(project.id, helper.id, ctx).chat;
  const targetChat = chats.createDirectChat(project.id, worker.id, ctx).chat;
  const initialDmCount = sqlite
    .prepare("SELECT count(*) n FROM chat WHERE project_id=? AND kind='dm'")
    .get(project.id) as { n: number };
  const prompt = "Observe Project workers and set a 60 second watch on Amenda";
  fixture.arm("status", {
    expectedUserText: prompt,
    steps: [
      { name: "sprout_status", arguments: {} },
      { name: "sprout_observe", arguments: { view: "project" } },
      { name: "sprout_observe", arguments: { view: "chat", chatId: targetChat.id } },
      { name: "sprout_watch", arguments: { chatId: targetChat.id, intervalSeconds: 60 } },
    ],
    reply: "已读取 Project，并开启 Amenda DM 的 60 秒关注。",
  });
  chats.sendMessage(source.id, { senderKind: "human", senderId: ctx.userId, body: prompt }, ctx);
  const first = await finished(source.id);
  const actual = toolResults(first);
  assert.equal(actual.tools.length, 4);
  for (const tool of actual.tools) assert.equal(tool.isError, false, JSON.stringify(tool));
  const observe = actual.tools.find((tool) => tool.toolName === "sprout_observe" && !tool.isError);
  assert(observe);
  const observeText = JSON.stringify(observe);
  assert(observeText.includes(worker.id));
  assert.equal(
    (
      sqlite
        .prepare("SELECT count(*) n FROM chat WHERE project_id=? AND kind='dm'")
        .get(project.id) as { n: number }
    ).n,
    initialDmCount.n,
    "observe creates no chats",
  );
  const watch = actual.tools.find((tool) => tool.toolName === "sprout_watch" && !tool.isError);
  assert(watch, JSON.stringify(actual.tools));
  const watchRow = sqlite
    .prepare(
      "SELECT interval_seconds FROM assistant_watch WHERE assistant_chat_id=? AND target_chat_id=? AND revoked_at IS NULL",
    )
    .get(source.id, targetChat.id) as { interval_seconds: number } | undefined;
  assert(watchRow && watchRow.interval_seconds === 60, JSON.stringify(watchRow));
  const stopPrompt = "Stop watching Amenda in this DM";
  fixture.arm("status", {
    expectedUserText: stopPrompt,
    steps: [{ name: "sprout_watch", arguments: { chatId: targetChat.id, active: false } }],
    reply: "已停止关注 Amenda；不会取消正在执行的工作。",
  });
  chats.sendMessage(
    source.id,
    { senderKind: "human", senderId: ctx.userId, body: stopPrompt },
    ctx,
  );
  const stopped = await until(
    () =>
      sqlite
        .prepare(
          "SELECT * FROM agent_run WHERE chat_id=? AND id<>? AND status IN ('completed','failed') ORDER BY rowid DESC",
        )
        .get(source.id, first.id) as FinishedRun | undefined,
    "actual installed Pi stop watch roundtrip",
  );
  const stopTools = toolResults(stopped).tools.slice(actual.tools.length);
  assert.equal(stopTools.length, 1);
  assert.equal(stopTools[0].toolName, "sprout_watch");
  assert.equal(stopTools[0].isError, false, JSON.stringify(stopTools));
  const stoppedRow = sqlite
    .prepare(
      "SELECT revoked_at FROM assistant_watch WHERE assistant_chat_id=? AND target_chat_id=?",
    )
    .get(source.id, targetChat.id) as { revoked_at: string | null } | undefined;
  assert(stoppedRow?.revoked_at, JSON.stringify(stoppedRow));
  fixture.assertDrained();
  const evidence = {
    directory,
    assistantRunId: first.id,
    stopRunId: stopped.id,
    stopResult: stopTools[0],
    sdkVersion: actual.snapshot.sdkVersion,
    declaredTools: actual.snapshot.tools,
    observe,
    targetChatId: targetChat.id,
    fixture: fixture.metadata(),
  };
  writeFileSync(join(directory, "evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(
    `PASS installed Pi observe→watch start/stop without extra confirmation; evidence=${join(directory, "evidence.json")}`,
  );
} finally {
  await shutdownRuntime("assistant-feedback-done");
  await fixture.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sqlite.close();
}
