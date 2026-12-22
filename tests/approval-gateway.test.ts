import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "approval-gateway-"));
process.env.DATABASE_URL = join(directory, "gateway.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { startRuntime, shutdownRuntime, machineRuntimeContext } =
  await import("../src/server/runtime");
await startRuntime();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const approval = await import("../src/domain/approval-card");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { issueRemoteToolGrant, remoteAgentResponse, revokeRemoteToolGrant } =
  await import("../src/server/remote-agent-gateway");
const { initializeRequestContext } = await import("../src/server/request-context");

const ctx = { userId: "approval-gateway-human", requestId: "req_11111111" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, ctx.userId, `${ctx.userId}@example.test`);
const project = createProject({ name: "Approval Gateway" }, ctx);
const foreign = createProject({ name: "Other" }, ctx);
const profile = createAgentProfile({ name: "Worker" }, ctx);
addProjectMember(project.id, profile.id, ctx);
addProjectMember(foreign.id, profile.id, ctx);
const chat = chats.createDirectChat(project.id, profile.id, ctx).chat;
chats.sendMessage(chat.id, { senderKind: "human", senderId: ctx.userId, body: "Start" }, ctx);
const run = runs.listAgentRuns(chat.id, ctx)[0]!;
const runnerPath = join(directory, "transport.mjs");
writeFileSync(
  runnerPath,
  "import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type==='close')process.exit(0)});",
);
const piProcess = new PiSessionProcess(run.id, runnerPath);
const runtime = { ...(await machineRuntimeContext()), requestId: ctx.requestId };
const grant = issueRemoteToolGrant(run.id, piProcess, runtime);
runs.transitionAgentRun(
  run.id,
  "running",
  {
    configSnapshot: {
      purpose: "worker",
      provider: "transport",
      model: "none",
      thinking: "off",
      tools: [],
      extensions: [],
      sessionId: run.sessionId,
      sessionFile: join(directory, `${run.id}.jsonl`),
      cwd: directory,
      sdkVersion: "transport",
      profile: {
        purpose: "worker",
        id: profile.id,
        name: profile.name,
        persona: "",
        harness: "pi",
        updatedAt: profile.updatedAt,
      },
    },
  },
  ctx,
);
const activeRun = runs.getAgentRun(run.id, ctx);

async function invoke(input: unknown, secret = grant.secret) {
  const request = new Request("http://127.0.0.1/api/remote/agent", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ version: 2, call: { type: "approval_mutate", input } }),
  });
  initializeRequestContext(request);
  const response = await remoteAgentResponse(request);
  return { status: response.status, body: (await response.json()) as any };
}

afterAll(async () => {
  revokeRemoteToolGrant(activeRun.id, runtime);
  await piProcess.close();
  await shutdownRuntime("approval-gateway-done");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("approval_mutate remote gateway with real grant identity", () => {
  it("binds project from grant, rejects cross-project, and serves create/await/get/cancel", async () => {
    const questions = [
      {
        id: "q1",
        type: "single_choice",
        html: "<p>选一个</p>",
        required: true,
        options: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      },
    ];
    const cross = await invoke({
      projectId: foreign.id,
      action: "create",
      kind: "report",
      title: "越权项目",
    });
    expect(cross.status).toBe(200);
    expect(cross.body.ok).toBe(false);
    expect(cross.body.error.code).toBe("not_found");

    const created = await invoke({
      projectId: project.id,
      action: "create",
      kind: "blocking",
      title: "网关发卡",
      questions,
    });
    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);
    const cardId = created.body.data.cardId as string;
    expect(created.body.data.anchorMessageId).toMatch(/^msg_/);
    expect(created.body.data.status).toBe("waiting");

    // An active approval wait can outlive the original grant's 15-minute lifetime.
    const shortExpiry = Date.now() + 5_000;
    sqlite
      .prepare("UPDATE remote_tool_grant SET expires_at = ? WHERE run_id = ?")
      .run(shortExpiry, run.id);
    const waiting = await invoke({ projectId: project.id, cardId, action: "await", waitMs: 0 });
    expect(waiting.body.data).toMatchObject({ waiting: true, outcome: null });
    const expiresAt = () =>
      (
        sqlite.prepare("SELECT expires_at FROM remote_tool_grant WHERE run_id = ?").get(run.id) as {
          expires_at: number;
        }
      ).expires_at;
    expect(expiresAt()).toBeGreaterThan(shortExpiry + 60_000);

    // real post-transaction await while Human submits; healthy original run receives tool result
    const pendingAwait = invoke({
      projectId: project.id,
      cardId,
      action: "await",
      waitMs: 1000,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    approval.submitApprovalAnswer(
      { cardId, expectedRevision: 0, answers: [{ questionId: "q1", value: "a" }] },
      ctx,
    );
    const awaited = await pendingAwait;
    expect(awaited.body.ok).toBe(true);
    expect(awaited.body.data).toMatchObject({
      waiting: false,
      outcome: { resolution: "answered", deliveredVia: "tool_result", deduplicated: false },
    });
    const repeated = await invoke({ projectId: project.id, cardId, action: "await", waitMs: 0 });
    expect(repeated.body.data).toMatchObject({
      waiting: false,
      outcome: { resolution: "answered", deduplicated: true },
    });
    const got = await invoke({ projectId: project.id, cardId, action: "get" });
    expect(got.body.ok).toBe(true);
    expect(got.body.data.view.latestAnswerRevision).toBe(1);

    const second = await invoke({
      projectId: project.id,
      action: "create",
      kind: "report",
      title: "待取消报告",
    });
    const canceled = await invoke({
      projectId: project.id,
      cardId: second.body.data.cardId,
      action: "cancel",
      reason: "取消",
    });
    expect(canceled.body.ok).toBe(true);
    expect(canceled.body.data.status).toBe("canceled");
    expect(canceled.body.data.hiddenFromDashboard).toBe(true);

    // invalid grant is rejected before touching the card
    const invalid = await invoke({ projectId: project.id, cardId, action: "get" }, "A".repeat(43));
    expect(invalid.status).toBe(401);
    expect(invalid.body.error.code).toBe("remote_grant_invalid");
    const expired = Date.now() - 1;
    sqlite
      .prepare("UPDATE remote_tool_grant SET issued_at = ?, expires_at = ? WHERE run_id = ?")
      .run(expired - 60_000, expired, run.id);
    const expiredAwait = await invoke({
      projectId: project.id,
      cardId,
      action: "await",
      waitMs: 0,
    });
    expect(expiredAwait.status).toBe(401);
    expect(expiresAt()).toBe(expired);
  });
});
