import { afterAll, describe, expect, it } from "vite-plus/test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "retrospect-test-"));
process.env.DATABASE_URL = join(directory, "retrospect.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { RETROSPECT_TOKEN_BUDGET, RETROSPECT_PROMPT_GUIDE, retrospectInputSchema } =
  await import("../src/contracts/retrospect");
const { retrospect, estimateTokens } = await import("../src/domain/retrospect");
const { startRuntime, shutdownRuntime, machineRuntimeContext } =
  await import("../src/server/runtime");
await startRuntime();
const { sqlite } = await import("../src/db");
const { remoteAgentRequestSchema, remoteToolInputSchemas, retrospectCall } =
  await import("../src/contracts/remote");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { issueRemoteToolGrant, remoteAgentResponse, revokeRemoteToolGrant } =
  await import("../src/server/remote-agent-gateway");
const { initializeRequestContext } = await import("../src/server/request-context");
const { createRemoteClient } = await import("../src/extension/remote-client");
const { registerAssistantTools } = await import("../src/extension/assistant-tools");
const { registerRemoteTools } = await import("../src/extension/remote-tools");
const { composeChatSidePrompt } = await import("../src/extension/chat-side-prompt");
const { composeSystemPrompt } = await import("../src/extension/agent-prompt");

const sessionHeader = (id: string, timestamp = "2026-12-25T10:00:00.000Z") =>
  JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/tmp" });
const message = (
  id: string,
  timestamp: string,
  text: string,
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    type: "message",
    id,
    timestamp,
    message: { role: "assistant", content: [{ type: "text", text }] },
    ...extra,
  });
const fixture = [
  sessionHeader("session-target"),
  message("a0000001", "2026-12-25T10:01:00.000Z", "alpha bravo hazard"),
  message("a0000002", "2026-12-25T10:02:00.000Z", "before context"),
  message("a0000003", "2026-12-25T10:03:00.000Z", "needle phrase appears here"),
  message("a0000004", "2026-12-25T10:04:00.000Z", "after context"),
  JSON.stringify({
    type: "custom",
    id: "a0000005",
    timestamp: "2026-12-25T10:05:00.000Z",
    customType: "note",
    data: "second needle",
  }),
  message("a0000006", "2026-12-25T10:06:00.000Z", "other words later"),
].join("\n");

const longText = `prefix-${"x".repeat(5000)}-NEEDLE-in-middle-${"y".repeat(5000)}-tail`;
const longFixture = [
  sessionHeader("session-long"),
  message("b0000001", "2026-12-25T11:00:00.000Z", longText),
].join("\n");

describe("纯 JSONL 回查", () => {
  it("只给 sessionId 返回用法提示，不默认读末尾记录", () => {
    const result = retrospect(fixture, { sessionId: "session-target" });
    expect(result.records).toEqual([]);
    expect(result.hits).toEqual([]);
    expect(result.usageHint).toContain("query");
    expect(result.usageHint).toContain("sessionId");
    expect(retrospectInputSchema.safeParse({ sessionId: "session-target" }).success).toBe(true);
  });

  it("精确短语、多词任意顺序、任一词命中、类型与时间筛选", () => {
    const phrase = retrospect(fixture, {
      sessionId: "session-target",
      query: "needle phrase",
    });
    expect(phrase.hits.map((hit) => hit.line)).toEqual([4]);
    // 每处前后各 1 条，按原文顺序，包含相邻上下文。
    expect(phrase.records.map((record) => record.line)).toEqual([3, 4, 5]);
    expect(phrase.records[1]!.text).toContain("needle phrase");

    const allTerms = retrospect(fixture, {
      sessionId: "session-target",
      allTerms: ["hazard", "alpha"],
    });
    expect(allTerms.hits.map((hit) => hit.line)).toEqual([2]);
    expect(() =>
      retrospect(fixture, {
        sessionId: "session-target",
        allTerms: ["phrase", "missing"],
      }),
    ).toThrow(/未找到匹配记录/);

    const anyTerms = retrospect(fixture, {
      sessionId: "session-target",
      anyTerms: ["needle", "other"],
    });
    expect(anyTerms.hits.map((hit) => hit.line)).toEqual([4, 6, 7]);

    const typed = retrospect(fixture, {
      sessionId: "session-target",
      query: "needle",
      recordTypes: ["custom"],
    });
    expect(typed.hits.map((hit) => hit.line)).toEqual([6]);
    expect(typed.records.find((record) => record.line === 6)!.type).toBe("custom");

    const timed = retrospect(fixture, {
      sessionId: "session-target",
      anyTerms: ["needle", "hazard"],
      from: "2026-12-25T10:02:00.000Z",
      to: "2026-12-25T10:03:30.000Z",
    });
    expect(timed.hits.map((hit) => hit.line)).toEqual([4]);
  });

  it("默认取最近 5 处命中、去重、保留原顺序与时间，并给出往前翻续读参数", () => {
    const lines = [sessionHeader("session-many")];
    for (let i = 1; i <= 8; i += 1)
      lines.push(
        message(
          `c000000${i}`,
          `2026-12-25T12:0${i}:00.000Z`,
          i % 2 === 0 ? `hit ${i}` : i === 3 || i === 5 ? `hit ${i}` : `plain ${i}`,
        ),
      );
    const content = lines.join("\n");
    // 让第 3、4、5 条相邻命中，检查上下文去重。
    const result = retrospect(content, { sessionId: "session-many", query: "hit" });
    expect(result.matchedCount).toBe(6);
    expect(result.hits.length).toBe(5);
    expect(result.next).toMatchObject({ sessionId: "session-many", query: "hit", beforeLine: 4 });
    expect(result.hits[1]!.timestamp).toBe("2026-12-25T12:04:00.000Z");
    const recordLines = result.records.map((record) => record.line);
    expect(new Set(recordLines).size).toBe(recordLines.length);
    expect(recordLines).toEqual([...recordLines].sort((a, b) => a - b));
    // 原样回传 next 可继续翻到更早的命中。
    const earlier = retrospect(content, result.next!);
    expect(earlier.hits.length).toBeGreaterThan(0);
    expect(earlier.hits.every((hit) => hit.line < 4)).toBe(true);
  });

  it("单次返回保持在约 4K tokens 内，超出时裁剪并保留续读", () => {
    const lines = [sessionHeader("session-big")];
    for (let i = 1; i <= 6; i += 1)
      lines.push(
        message(`d000000${i}`, `2026-12-25T13:0${i}:00.000Z`, `BIGMATCH-${i} ${"大".repeat(3000)}`),
      );
    const content = lines.join("\n");
    const result = retrospect(content, { sessionId: "session-big", query: "BIGMATCH" });
    expect(result.truncated).toBe(true);
    expect(estimateTokens(JSON.stringify(result))).toBeLessThanOrEqual(
      RETROSPECT_TOKEN_BUDGET + 50,
    );
    expect(result.records.length).toBeGreaterThan(0);
    expect(result.records.every((record) => record.text.length < 3000)).toBe(true);
  });

  it("长行只返回命中附近片段并给出行内位置与可直接回传的续读参数", () => {
    const result = retrospect(longFixture, { sessionId: "session-long", query: "NEEDLE" });
    const record = result.records.find((item) => item.line === 2)!;
    expect(record.clipped).toBe(true);
    expect(record.lineLength).toBeGreaterThan(10000);
    expect(record.text).toContain("NEEDLE");
    expect(record.text.length).toBeLessThan(3000);
    expect(record.continuation).toMatchObject({
      sessionId: "session-long",
      line: 2,
      offset: record.clipStart + record.text.length,
    });
    const next = retrospect(longFixture, record.continuation!);
    expect(next.records[0]!.clipStart).toBe(record.continuation!.offset);
    expect(next.records[0]!.line).toBe(2);
  });

  it("按行号或已有记录 ID 读原始行范围，保留原顺序与时间", () => {
    const byLine = retrospect(fixture, { sessionId: "session-target", line: 3, endLine: 5 });
    expect(byLine.records.map((record) => record.line)).toEqual([3, 4, 5]);
    expect(byLine.records[0]!.timestamp).toBe("2026-12-25T10:02:00.000Z");
    expect(byLine.records[0]!.text).toContain("before context");

    const byRecordId = retrospect(fixture, {
      sessionId: "session-target",
      recordId: "a0000004",
    });
    expect(byRecordId.records.map((record) => record.line)).toEqual([5]);
    expect(byRecordId.records[0]!.text).toContain("after context");

    const withOffset = retrospect(longFixture, {
      sessionId: "session-long",
      line: 2,
      offset: 10,
    });
    expect(withOffset.records[0]!.clipStart).toBe(10);
  });

  it("无命中、空内容与只有会话头给出清楚错误", () => {
    expect(() =>
      retrospect(fixture, { sessionId: "session-target", query: "no-such-term" }),
    ).toThrow(/未找到匹配记录/);
    expect(() => retrospect("", { sessionId: "session-target", query: "x" })).toThrow(/无内容/);
    expect(() =>
      retrospect(sessionHeader("session-target"), { sessionId: "session-target", query: "x" }),
    ).toThrow(/只有会话头/);
    expect(() => retrospect(fixture, { sessionId: "session-target", line: 999 })).toThrow(
      /超出文件范围/,
    );
  });

  it("单 session ID 限制与路径穿越拒绝在契约层成立", () => {
    expect(retrospectInputSchema.safeParse({}).success).toBe(false);
    expect(retrospectInputSchema.safeParse({ sessionId: "../secret" }).success).toBe(false);
    expect(retrospectInputSchema.safeParse({ sessionId: "/etc/passwd" }).success).toBe(false);
    expect(retrospectInputSchema.safeParse({ sessionId: "a/b" }).success).toBe(false);
    expect(
      retrospectInputSchema.safeParse({ sessionId: "session-target", sessionIds: ["other"] })
        .success,
    ).toBe(false);
    expect(
      retrospectInputSchema.safeParse({ sessionId: "session-target", projectId: "prj_x" }).success,
    ).toBe(false);
    expect(remoteToolInputSchemas.sprout_retrospect.safeParse({}).success).toBe(false);
    expect(
      remoteToolInputSchemas.sprout_retrospect.safeParse({ sessionId: "session-target" }).success,
    ).toBe(true);
    expect(
      retrospectCall.safeParse({ type: "retrospect", input: { sessionId: "session-target" } })
        .success,
    ).toBe(false);
  });
});

const ctx = { userId: "retro-human", requestId: "req_retrospect" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, ctx.userId, "retro@example.test");
const project = createProject({ name: "Retro Project" }, ctx);
const foreignProject = createProject({ name: "Other Project" }, ctx);
const chatProfile = createAgentProfile({ name: "Chat worker" }, ctx);
const workingProfile = createAgentProfile({ name: "Worker" }, ctx);
sqlite
  .prepare("UPDATE agent_profile SET chat_side_enabled=1, chat_side_assistant=1 WHERE id=?")
  .run(chatProfile.id);
addProjectMember(project.id, chatProfile.id, ctx);
addProjectMember(project.id, workingProfile.id, ctx);
const runnerPath = join(directory, "transport.mjs");
writeFileSync(
  runnerPath,
  "import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type==='close')process.exit(0)});",
);
const processes: InstanceType<typeof PiSessionProcess>[] = [];
const grants: ReturnType<typeof issueRemoteToolGrant>[] = [];
const active: ReturnType<typeof runs.getAgentRun>[] = [];
const runtime = { ...(await machineRuntimeContext()), requestId: ctx.requestId };
for (const profile of [chatProfile, workingProfile]) {
  const chat = chats.createDirectChat(project.id, profile.id, ctx).chat;
  chats.sendMessage(chat.id, { senderKind: "human", senderId: ctx.userId, body: "Start" }, ctx);
  const run = runs.listAgentRuns(chat.id, ctx)[0]!;
  if (!run) throw new Error("run missing");
  const process = new PiSessionProcess(run.id, runnerPath);
  processes.push(process);
  grants.push(issueRemoteToolGrant(run.id, process, runtime));
  runs.transitionAgentRun(
    run.id,
    "running",
    {
      configSnapshot: {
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

function writeSession(instanceId: string, file: string, content: string) {
  const dir = join(directory, "pi", instanceId, "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), content);
}

writeSession("ins_target", "2026-12-25_session-target.jsonl", fixture);
writeSession("ins_long", "2026-12-25_session-long.jsonl", longFixture);
writeSession(
  "ins_foreign",
  "2026-12-25_session-foreign.jsonl",
  fixture.replaceAll("session-target", "session-foreign"),
);
const outside = join(directory, "secret-outside.jsonl");
writeFileSync(
  outside,
  `${sessionHeader("session-escape")}\n${message("z0000001", "2026-12-25T10:00:00.000Z", "outside secret")}`,
);
const escapeDir = join(directory, "pi", "ins_escape", "sessions");
mkdirSync(escapeDir, { recursive: true });
symlinkSync(outside, join(escapeDir, "escape.jsonl"));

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
  await shutdownRuntime("retrospect-done");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("sprout_retrospect 远端注册、授权与文件边界", () => {
  it("Chat 与 Working 两侧都注册，tool 面包含续查说明，输入不暴露 projectId", () => {
    const registered = new Map<string, any>();
    registerRemoteTools({ registerTool: (tool: any) => registered.set(tool.name, tool) } as any, {
      projectId: project.id,
      request: async () => ({ outcome: "unknown", reason: "transport_error" }),
    });
    expect([...registered.keys()]).toEqual(Object.keys(remoteToolInputSchemas));
    expect(registered.get("sprout_retrospect").description).toContain("sessionId");
    expect(registered.get("sprout_retrospect").description).toContain("next");
    expect(registered.get("sprout_retrospect").description).toContain("continuation");

    const assistantTools = new Map<string, any>();
    registerAssistantTools(
      { registerTool: (tool: any) => assistantTools.set(tool.name, tool) } as any,
      {
        projectId: project.id,
        request: async () => ({ outcome: "unknown", reason: "transport_error" }),
      },
    );
    expect(assistantTools.has("sprout_retrospect")).toBe(true);
    const props = (
      assistantTools.get("sprout_retrospect").parameters as { properties?: Record<string, unknown> }
    ).properties;
    expect(props).toHaveProperty("sessionId");
    expect(props).not.toHaveProperty("projectId");
  });

  it("两侧 grant 都可查任意 Sprout session（含跨 Project），并拒绝越界路径", async () => {
    for (const index of [0, 1]) {
      const ok = await invoke(index, "retrospect", {
        projectId: project.id,
        sessionId: "session-target",
        query: "needle",
      });
      expect(ok.body.ok, `side ${index}`).toBe(true);
      expect(ok.body.data.hits[0].line).toBe(4);

      // 跨 Project：调用者挂在外层项目，但目标 session 属于另一个项目/实例，同样可查。
      const foreign = await invoke(index, "retrospect", {
        projectId: project.id,
        sessionId: "session-foreign",
        query: "needle",
      });
      expect(foreign.body.ok, `side ${index} foreign`).toBe(true);

      const long = await invoke(index, "retrospect", {
        projectId: project.id,
        sessionId: "session-long",
        query: "NEEDLE",
      });
      const record = long.body.data.records.find((item: { line: number }) => item.line === 2);
      expect(record.clipped).toBe(true);
      expect(record.continuation.offset).toBeGreaterThan(0);

      const next = await invoke(index, "retrospect", {
        projectId: project.id,
        ...record.continuation,
      });
      expect(next.body.ok).toBe(true);
      expect(next.body.data.records[0].clipStart).toBe(record.continuation.offset);
    }
    // 先只给 sessionId 得到提示，不返回记录。
    const hint = await invoke(0, "retrospect", {
      projectId: project.id,
      sessionId: "session-target",
    });
    expect(hint.body.ok).toBe(true);
    expect(hint.body.data.records).toEqual([]);
    expect(hint.body.data.usageHint).toContain("query");

    for (const bad of [
      { projectId: project.id, sessionId: "../secret-outside", query: "secret" },
      { projectId: project.id, sessionId: "../../etc/passwd", query: "root" },
      { projectId: project.id, sessionId: "session-escape", query: "outside" },
      { projectId: project.id, sessionId: "session-missing", query: "x" },
    ]) {
      const denied = await invoke(0, "retrospect", bad);
      expect(denied.body.ok, JSON.stringify(bad)).toBe(false);
    }
    // 缺少授权或错误 secret 不能访问。
    expect(
      (
        await invoke(
          0,
          "retrospect",
          { projectId: project.id, sessionId: "session-target", query: "needle" },
          "wrong",
        )
      ).status,
    ).toBe(401);
    // 跨 Project 的 projectId 声明也不能越过 grant 本身。
    expect(
      (
        await invoke(0, "retrospect", {
          projectId: foreignProject.id,
          sessionId: "session-target",
          query: "needle",
        })
      ).body.ok,
    ).toBe(false);
  });

  it("通过真实 HTTP remote 注册工具执行端到端回查", async () => {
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
      const registered = new Map<string, any>();
      registerRemoteTools(
        { registerTool: (tool: any) => registered.set(tool.name, tool) } as any,
        createRemoteClient({ ...grants[1], endpoint: `http://127.0.0.1:${port}/api/remote/agent` }),
      );
      const result = await registered.get("sprout_retrospect").execute("probe", {
        sessionId: "session-target",
        query: "needle phrase",
      });
      expect(result.isError).toBe(false);
      expect(result.details.data.hits[0]).toMatchObject({ line: 4 });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("两侧 system prompt 都带三条例、续查参数与关联度含义", () => {
    const chatPrompt = composeChatSidePrompt({
      project: {
        id: project.id,
        name: project.name,
        kind: project.kind,
        description: null,
        agentPrompt: null,
      },
      agent: {
        id: chatProfile.id,
        name: chatProfile.name,
        jobTitle: null,
        description: null,
        persona: "",
      },
      assistantDm: false,
    } as any);
    const workingPrompt = composeSystemPrompt({
      situation: { kind: "delegation_worker", delegationId: "dlg_12345678", leadName: "Lead" },
      persona: "",
      htmlGuide: "",
    });
    for (const prompt of [chatPrompt, workingPrompt]) {
      expect(prompt).toContain("sprout_retrospect");
      expect(prompt).toContain("搜关键词");
      expect(prompt).toContain("翻较早命中");
      expect(prompt).toContain("按行号读原文");
      expect(prompt).toContain("关联度");
      expect(prompt).toContain("不是文字主题相似度");
      expect(prompt).toContain(RETROSPECT_PROMPT_GUIDE);
    }
    expect(
      remoteAgentRequestSchema.safeParse({
        version: 2,
        call: { type: "retrospect", input: { projectId: project.id, sessionId: "session-target" } },
      }).success,
    ).toBe(true);
  });
});
