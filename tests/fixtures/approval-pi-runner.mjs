import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { startModelFixture } from "../../scripts/verify/lib/model-fixture.mjs";

const directory = mkdtempSync(join(tmpdir(), "approval-pi-runner-"));
const fixture = await startModelFixture({ privateDir: directory });
let handleRequest;
let resolveAwait;
let resumeAwait;
const waiting = new Promise((resolve) => {
  resolveAwait = resolve;
});
const awaitAdmission = new Promise((resolve) => {
  resumeAwait = resolve;
});
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const request = new Request(`http://127.0.0.1:${server.address().port}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body,
    });
    const action = JSON.parse(body.toString()).call?.input?.action;
    if (action === "await") {
      resolveAwait();
      await awaitAdmission;
    }
    const response = await handleRequest(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
Object.assign(process.env, {
  DATABASE_URL: join(directory, "approval.sqlite"),
  SPROUT_PI_DATA_DIR: join(directory, "pi"),
  SPROUT_PI_ENABLED: "false",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  PORT: String(server.address().port),
  APP_ORIGIN: `http://127.0.0.1:${server.address().port}`,
  PI_CODING_AGENT_DIR: fixture.agentDir,
});
delete process.env.SPROUT_PI_RUNNER;
const { startRuntime, shutdownRuntime } = await import("../../src/server/runtime.ts");
const { initializeRequestContext } = await import("../../src/server/request-context.ts");
const { remoteAgentResponse } = await import("../../src/server/remote-agent-gateway.ts");
const { PiSessionProcess } = await import("../../src/server/pi-host/process.ts");
const { executeRun } = await import("../../src/server/pi-host/run.ts");
const { sqlite } = await import("../../src/db/index.ts");
const { createProject } = await import("../../src/domain/project.ts");
const { createAgentProfile, addProjectMember } = await import("../../src/domain/agent.ts");
const chats = await import("../../src/domain/chat.ts");
const runs = await import("../../src/domain/agent-run.ts");
const approval = await import("../../src/domain/approval-card.ts");
handleRequest = (request) => {
  initializeRequestContext(request);
  return remoteAgentResponse(request);
};
const ctx = { userId: "approval-sdk-human", requestId: "req_11111111" };
let processHandle;
let runPromise;
let timer;
try {
  await startRuntime();
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(ctx.userId, ctx.userId, `${ctx.userId}@example.test`);
  const project = createProject({ name: "Approval SDK" }, ctx);
  fixture.materializeProvider(
    join(process.env.SPROUT_PI_DATA_DIR, "users", ctx.userId, "provider"),
  );
  fixture.materializeProfile(
    join(process.env.SPROUT_PI_DATA_DIR, "projects", project.id, "profile"),
  );
  const profile = createAgentProfile(
    { name: "Worker", model: fixture.model("status"), effort: "off" },
    ctx,
  );
  addProjectMember(project.id, profile.id, ctx);
  const chat = chats.createDirectChat(project.id, profile.id, ctx).chat;
  fixture.arm("status", {
    expectedUserText: "Request a decision",
    steps: [
      {
        name: "sprout_approval_create",
        arguments: {
          kind: "blocking",
          title: "SDK blocking approval",
          questions: [{ id: "q1", type: "short_text", html: "<p>Decision</p>", required: true }],
        },
      },
    ],
    reply: "SDK continued after approval",
  });
  chats.sendMessage(
    chat.id,
    { senderKind: "human", senderId: ctx.userId, body: "Request a decision" },
    ctx,
  );
  const work = runs.queuedRunWork().find((item) => item.run.chatId === chat.id);
  assert(work);
  processHandle = new PiSessionProcess(work.run.id);
  runPromise = Effect.runPromise(executeRun(work, processHandle, { isStopping: () => false }));
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("SDK approval scenario timed out")), 45000);
  });
  await Promise.race([
    waiting,
    timeout,
    runPromise.then(() => {
      throw new Error(
        `Run ended before waiting: ${JSON.stringify(runs.getAgentRun(work.run.id, ctx))}`,
      );
    }),
  ]);
  const card = sqlite
    .prepare("SELECT id, anchor_message_id, status FROM approval_card WHERE chat_id=?")
    .get(chat.id);
  assert.equal(card?.status, "waiting");
  assert.equal(runs.getAgentRun(work.run.id, ctx).status, "running");
  assert(chats.listMessages(chat.id, ctx).some((message) => message.id === card.anchor_message_id));
  approval.submitApprovalAnswer(
    {
      cardId: card.id,
      expectedRevision: 0,
      answers: [{ questionId: "q1", value: "SDK-answer-proof" }],
    },
    ctx,
  );
  resumeAwait();
  await Promise.race([runPromise, timeout]);
  const responses = fixture.receivedRequests();
  fixture.assertDrained();
  const result = responses.at(-1).messages.findLast((message) => message.role === "tool");
  const content =
    typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  assert(
    content.includes("SDK-answer-proof"),
    "Human answer must reach the real model as a tool result",
  );
  assert(content.includes('"resolution":"answered"'));
  assert(content.includes('"deliveredVia":"tool_result"'));
  assert.equal(runs.getAgentRun(work.run.id, ctx).status, "completed");
  assert(
    chats
      .listMessages(chat.id, ctx)
      .some((message) => message.body === "SDK continued after approval"),
  );
  assert.equal(
    runs.listAgentRuns(chat.id, ctx).length,
    1,
    "healthy blocking completion must not create a duplicate run",
  );
  console.log(
    "PASS real Pi SDK: blocking tool waits, source anchor persists, answer reaches the original run as a tool result, run succeeds without duplicate run",
  );
} finally {
  clearTimeout(timer);
  resumeAwait();
  await processHandle?.close().catch(() => {});
  await runPromise?.catch(() => {});
  await shutdownRuntime("approval-pi-runner-done");
  sqlite.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fixture.close();
  rmSync(directory, { recursive: true, force: true });
}
