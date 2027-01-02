import { afterAll, describe, expect, it } from "vite-plus/test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRemoteClient } from "../src/extension/remote-client";
import { registerAssistantTools } from "../src/extension/assistant-tools";
import type { SproutExtensionAPI } from "../src/extension/types";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = mkdtempSync(join(tmpdir(), "assistant-gateway-"));
process.env.DATABASE_URL = join(directory, "gateway.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
const { startRuntime, shutdownRuntime, machineRuntimeContext } =
  await import("../src/server/runtime");
await startRuntime();
const { sqlite } = await import("../src/db");
const { remoteAgentRequestSchema } = await import("../src/contracts/remote");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { issueRemoteToolGrant, remoteAgentResponse, revokeRemoteToolGrant } =
  await import("../src/server/remote-agent-gateway");
const { initializeRequestContext } = await import("../src/server/request-context");
const ctx = { userId: "gateway-human", requestId: "req_11111111" };
for (const human of [ctx.userId, "other-human"])
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(human, human, `${human}@example.test`);
const project = createProject({ name: "Source" }, ctx);
const authorized = createProject({ name: "Human other Project" }, ctx);
const foreign = createProject({ name: "Other Human" }, { ...ctx, userId: "other-human" });
const profiles = [
  createAgentProfile({ name: "Chat-capable worker" }, ctx),
  createAgentProfile({ name: "Worker" }, ctx),
];
sqlite
  .prepare("UPDATE agent_profile SET chat_side_enabled=1, chat_side_assistant=1 WHERE id=?")
  .run(profiles[0].id);
addProjectMember(authorized.id, profiles[0].id, ctx);
const authorizedChat = chats.createDirectChat(authorized.id, profiles[0].id, ctx).chat;
const runnerPath = join(directory, "transport.mjs");
writeFileSync(
  runnerPath,
  "import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type==='close')process.exit(0)});",
);
const processes: InstanceType<typeof PiSessionProcess>[] = [];
const grants: ReturnType<typeof issueRemoteToolGrant>[] = [];
const active: ReturnType<typeof runs.getAgentRun>[] = [];
const runtime = { ...(await machineRuntimeContext()), requestId: ctx.requestId };
for (const profile of profiles) {
  addProjectMember(project.id, profile.id, ctx);
  const chat = chats.createDirectChat(project.id, profile.id, ctx).chat;
  chats.sendMessage(chat.id, { senderKind: "human", senderId: ctx.userId, body: "Start" }, ctx);
  const run = runs.listAgentRuns(chat.id, ctx)[0];
  const process = new PiSessionProcess(run.id, runnerPath);
  processes.push(process);
  grants.push(issueRemoteToolGrant(run.id, process, runtime));
  runs.transitionAgentRun(
    run.id,
    "running",
    {
      configSnapshot: {
        // Preset metadata does not decide tool authorization.
        purpose: "worker",
        side: run.side,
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
          purpose: profile.purpose,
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
  active.push(runs.getAgentRun(run.id, ctx));
}
async function invoke(index: number, type: string, input: unknown, secret = grants[index].secret) {
  const request = new Request("http://127.0.0.1/api/remote/agent", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ version: 2, call: { type, input } }),
  });
  initializeRequestContext(request);
  const response = await remoteAgentResponse(request);
  return { status: response.status, body: await response.json() };
}
afterAll(async () => {
  for (const run of active) revokeRemoteToolGrant(run.id, runtime);
  await Promise.all(processes.map((process) => process.close()));
  await shutdownRuntime("assistant-gateway-done");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});
describe("Agent gateway side and Human authority matrix", () => {
  it("persists each run and grant side and rejects a grant when the run side changes", async () => {
    expect(active.map((run) => run.side)).toEqual(["chat", "working"]);
    expect(active.map((run) => run.configSnapshot?.side)).toEqual(["chat", "working"]);
    expect(
      sqlite.prepare("SELECT side FROM remote_tool_grant WHERE run_id = ?").get(active[1].id),
    ).toEqual({ side: "working" });
    const setSide = sqlite.prepare("UPDATE agent_run SET side = ? WHERE id = ?");
    setSide.run("chat", active[1].id);
    try {
      expect((await invoke(1, "chat_get", { projectId: project.id })).body.ok).toBe(false);
    } finally {
      setSide.run("working", active[1].id);
    }
    expect((await invoke(1, "chat_get", { projectId: project.id })).body.ok).toBe(true);
  });
  it("stops via the registered tool, real HTTP grant and gateway without creating a confirmation or cancelling work", async () => {
    const observer = await import("../src/domain/assistant-observer");
    const assistant = await import("../src/domain/assistant");
    const dm = active[0].chatId;
    const target = active[1].chatId;
    observer.setAssistantWatch(dm, project.id, target, true, ctx, new Date(), 60);
    const before = sqlite
      .prepare("SELECT count(*) n FROM assistant_event WHERE assistant_chat_id=?")
      .get(dm);
    const server = createServer((incoming, outgoing) => {
      let body = "";
      incoming.on("data", (chunk) => {
        body += chunk;
      });
      incoming.on("end", async () => {
        const request = new Request("http://127.0.0.1/api/remote/agent", {
          method: "POST",
          headers: {
            authorization: incoming.headers.authorization ?? "",
            "content-type": "application/json",
          },
          body,
        });
        initializeRequestContext(request);
        const response = await remoteAgentResponse(request);
        outgoing.statusCode = response.status;
        outgoing.end(await response.text());
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
      const registered = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
      registerAssistantTools(
        {
          registerTool: (tool) => {
            registered.set(tool.name, tool);
          },
        },
        createRemoteClient({ ...grants[0], endpoint: `http://127.0.0.1:${port}/api/remote/agent` }),
      );
      const tool = registered.get("sprout_watch")!;
      expect(tool.description).toContain("active:false");
      for (let attempt = 0; attempt < 2; attempt++)
        expect(
          await tool.execute("stop", {
            chatId: target,
            active: false,
          }),
        ).toMatchObject({
          isError: false,
          details: {
            outcome: "response",
            result: {
              ok: true,
              data: { active: false, action: "stopped", target: { chatId: target } },
            },
          },
        });
      expect(assistant.assistantPanel(dm, ctx).watches).toEqual([]);
      expect(
        sqlite.prepare("SELECT count(*) n FROM assistant_event WHERE assistant_chat_id=?").get(dm),
      ).toEqual(before);
      expect(runs.getAgentRun(active[1].id, ctx).status).toBe("running");
      expect(
        (
          await invoke(1, "watch", {
            chatId: target,
            active: false,
          })
        ).body.ok,
      ).toBe(false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  it("observes only the run Project within the granting Human read permissions and rejects legacy selection fields", async () => {
    const first = await invoke(0, "observe", { view: "project" });
    expect(first.body).toMatchObject({ ok: true });
    expect(first.body.data).toMatchObject({ view: "project", projectId: project.id });
    expect(typeof first.body.data.observedAt).toBe("string");
    expect((await invoke(0, "observe", { view: "attention" })).body).toMatchObject({ ok: true });
    expect((await invoke(0, "observe", { view: "chat", chatId: authorizedChat.id })).body.ok).toBe(
      false,
    );
    for (const input of [
      { projectId: project.id, view: "project" },
      { view: "project", targetProjectId: foreign.id },
      { view: "project", userId: "other-human" },
      { view: "chat", chatId: active[0].chatId, runId: active[1].id },
      { view: "chat", chatId: authorizedChat.id },
      { view: "project", agentCursor: "foreign" },
    ])
      expect((await invoke(0, "observe", input)).body.ok).toBe(false);
    expect((await invoke(0, "observe", { view: "project" }, "wrong-secret")).status).toBe(401);
    expect((await invoke(1, "observe", { view: "project" })).body.ok).toBe(false);
  });
  it("denies every worker call with chat-side grants and assistant calls with working-side grants", async () => {
    const projectScope = { projectId: project.id };
    const leaseScope = { ...projectScope, environmentId: "env_1111111111111111" };
    const executionScope = { ...leaseScope, executionId: "exe_11111111" };
    const mcpScope = { ...leaseScope, authorizationGeneration: 1 };
    const forbidden: Record<string, unknown> = {
      browser: { projectId: project.id, tool: "browser_status", input: {} },
      chat_get: projectScope,
      chat_send: { ...projectScope, body: "Forged" },
      collab_mutate: {
        ...projectScope,
        action: "create",
        target: { kind: "agent", agentProfileId: "agp_11111111" },
        body: "Forged",
      },
      collab_system_report: {
        ...projectScope,
        category: "lease_contention",
        scopeKey: "env_1111111111111111",
        impact: "Forged",
        summary: "Forged",
      },
      read_chat: { ...projectScope, chatId: active[1].chatId },
      thread_create: projectScope,
      thread_send_back: { ...projectScope, body: "Forged" },
      approval_mutate: { ...projectScope, action: "get", cardId: "apc_11111111" },
      task_list: projectScope,
      task_get: { ...projectScope, taskId: "tsk_11111111" },
      task_mutate: {
        ...projectScope,
        taskId: "tsk_11111111",
        expectedRevision: 1,
        action: "update",
        title: "Forged",
      },
      delegation_mutate: {
        ...projectScope,
        action: "complete",
        delegationId: "dlg_11111111",
        summary: "Forged",
      },
      crew_mutate: {
        ...projectScope,
        action: "dispatch",
        workerProfileId: "agp_11111111",
        request: "Forged",
        clientRequestId: "forged-dispatch",
      },
      lease_get: leaseScope,
      lease_mutate: {
        ...leaseScope,
        action: "acquire",
        requestId: "req_11111111",
        expectedGeneration: 0,
      },
      execution_submit: {
        ...leaseScope,
        requestId: "req_11111111",
        authorizationGeneration: 1,
        operation: { kind: "shell", command: "true" },
      },
      crew_resource: {
        ...projectScope,
        command: { op: "release", input: { resourceRequestId: crypto.randomUUID() } },
      },
      execution_get: executionScope,
      execution_list: leaseScope,
      execution_cancel: {
        ...executionScope,
        requestId: "req_11111111",
        authorizationGeneration: 1,
      },
      execution_log_read: { ...executionScope, cursor: null },
      info_hub_get: { ...projectScope, view: "project", section: "chats" },
      lease_list: projectScope,
      mcp_catalog_get: mcpScope,
      mcp_session_open: {
        ...mcpScope,
        requestId: "req_11111111",
        registrationId: "mrg_11111111",
        registrationRevision: 1,
        processId: "mpr_11111111",
        expectedWorkerIncarnationId: "11111111-1111-4111-8111-111111111111",
      },
      mcp_session_exchange: {
        ...mcpScope,
        sessionId: "mcs_11111111",
        frames: [],
        ackServerSeq: 0,
        cancelClientSeqs: [],
        protocolVersion: null,
        confirmInitialized: false,
        holdMs: 0,
      },
      mcp_session_close: {
        ...mcpScope,
        sessionId: "mcs_11111111",
        requestId: "req_11111111",
        reason: "client_closed",
      },
    };
    const actualCalls = remoteAgentRequestSchema.shape.call.options
      .map((option) => option.shape.type.value)
      .filter(
        (type) =>
          !type.startsWith("assistant_") &&
          type !== "observe" &&
          type !== "watch" &&
          type !== "dispatch" &&
          type !== "retrospect" &&
          type !== "load_skill",
      );
    expect(Object.keys(forbidden).sort()).toEqual(actualCalls.sort());
    for (const [type, input] of Object.entries(forbidden)) {
      expect(
        remoteAgentRequestSchema.safeParse({ version: 2, call: { type, input } }).success,
        type,
      ).toBe(true);
      expect((await invoke(0, type, input)).body.ok, type).toBe(false);
    }
    const assistantInputs = {
      observe: { view: "project" },
      watch: { chatId: active[1].chatId, active: true },
      dispatch: { projectId: project.id, body: "Forged" },
      load_skill: { name: "ship" },
    };
    for (const [type, input] of Object.entries(assistantInputs)) {
      expect(
        remoteAgentRequestSchema.safeParse({ version: 2, call: { type, input } }).success,
        type,
      ).toBe(true);
      expect((await invoke(1, type, input)).body.ok, type).toBe(false);
    }
    for (const legacy of [
      "assistant_observe",
      "assistant_watch",
      "assistant_propose",
      "assistant_brain_control",
      "assistant_brain_submit",
    ])
      expect(
        remoteAgentRequestSchema.safeParse({
          version: 2,
          call: { type: legacy, input: { ...projectScope, body: "Forged" } },
        }).success,
        legacy,
      ).toBe(false);
    expect((await invoke(1, "chat_get", { projectId: authorized.id })).body.ok).toBe(false);
    expect((await invoke(1, "chat_get", { projectId: project.id })).body.ok).toBe(true);
  });
  it("revokes a live assistant grant when current Human source rights disappear", async () => {
    sqlite.prepare("UPDATE chat SET archived_at=1 WHERE id=?").run(active[0].chatId);
    expect((await invoke(0, "observe", { view: "project" })).body.ok).toBe(false);
    sqlite.prepare("UPDATE chat SET archived_at=NULL WHERE id=?").run(active[0].chatId);
  });
});
