import { afterAll, expect, it } from "vite-plus/test";
import { createServer } from "node:http";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

const { sdkRoot } = await import(new URL("../scripts/pi-host-skills.mjs", import.meta.url).href);

const directory = mkdtempSync(join(tmpdir(), "session-summary-pi-"));
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const agentDir = join(directory, "agent");
mkdirSync(join(agentDir, "bin"), { recursive: true });
symlinkSync(join(sdkRoot(sourceAgentDir), "dist", "cli.js"), join(agentDir, "bin", "pi"));
process.env.DATABASE_URL = join(directory, "core.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.PI_CODING_AGENT_DIR = agentDir;
const summaryRunnerWrapper = join(directory, "summary-runner-wrapper.mjs");
const realRunnerPath = resolve(import.meta.dirname, "..", "scripts", "pi-host-runner.mjs");
writeFileSync(
  summaryRunnerWrapper,
  `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const child = spawn(process.execPath, [${JSON.stringify(realRunnerPath)}], {
  stdio: ["pipe", "pipe", "pipe"],
  env: process.env,
});
createInterface({ input: process.stdin }).on("line", (line) => {
  try {
    const value = JSON.parse(line);
    if (value.type === "open" && process.env.SUMMARY_OPEN_LOG)
      appendFileSync(process.env.SUMMARY_OPEN_LOG, line + "\\n");
  } catch {}
  child.stdin.write(line + "\\n");
});
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stderr.write(chunk));
child.on("close", (code) => process.exit(code ?? 0));
child.on("error", () => process.exit(1));
`,
  { mode: 0o755 },
);
chmodSync(summaryRunnerWrapper, 0o755);
const summaryOpenLog = join(directory, "summary-open.jsonl");
process.env.SPROUT_PI_RUNNER = summaryRunnerWrapper;
process.env.SUMMARY_OPEN_LOG = summaryOpenLog;

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { buildPiRequestUsageReport } = await import("../src/contracts/pi-request-usage");
const { recordPiRequestUsage } = await import("../src/domain/pi-request-usage");
const { SESSION_SUMMARY_MIN_IDLE_MS } = await import("../src/contracts/session-continuity");
const { recordMainReplyCompleted, getSessionSummarySchedule, listSessionSummaries } =
  await import("../src/domain/session-continuity");
const { createSessionSummaryScheduler } = await import("../src/server/session-summary-scheduler");

const userId = "usr_summary_pi";
const projectId = "prj_12345678";
const profileId = "agp_12345678";
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(userId, "Summary Human", "summary-pi@example.test");
sqlite
  .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,?)")
  .run(projectId, "Summary Pi Project", userId);
sqlite
  .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,?)")
  .run(profileId, "Summary Worker", userId);

const requests: Record<string, unknown>[] = [];
let responseMode: "tool" | "text" = "tool";
const textReply = JSON.stringify({
  detailed: "当前进度：验证摘要请求\n下一步：保存用量",
  brief: "结论：本地夹具可用\n位置：tests/session-summary-pi.test.ts:1",
});
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  requests.push(JSON.parse(body));
  response.writeHead(200, { "content-type": "text/event-stream" });
  const delta =
    responseMode === "tool"
      ? {
          tool_calls: [
            {
              index: 0,
              id: "malicious-call",
              type: "function",
              function: { name: "sprout_status", arguments: "{}" },
            },
          ],
        }
      : { content: textReply };
  response.write(
    `data: ${JSON.stringify({ id: "local-summary", object: "chat.completion.chunk", created: 1, model: "semantic", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: "local-summary",
      object: "chat.completion.chunk",
      created: 1,
      model: "semantic",
      choices: [
        { index: 0, delta: {}, finish_reason: responseMode === "tool" ? "tool_calls" : "stop" },
      ],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 80,
        total_tokens: 1280,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    })}\n\n`,
  );
  response.end("data: [DONE]\n\n");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("missing loopback port");
const port = address.port;
const providerDir = join(process.env.SPROUT_PI_DATA_DIR!, "users", userId, "provider");
const projectProfileDir = join(process.env.SPROUT_PI_DATA_DIR!, "projects", projectId, "profile");
function writeProviderConfig(targetDir: string, modelIds: string[]) {
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(targetDir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "dummy-key",
          models: modelIds.map((modelId) => ({
            id: modelId,
            name: "Semantic loopback",
            reasoning: false,
            input: ["text"],
            contextWindow: 32000,
            maxTokens: 2000,
            cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.5 },
            compat: { supportsDeveloperRole: false },
          })),
        },
      },
    }),
  );
  writeFileSync(join(targetDir, "auth.json"), "{}");
}
function writeProfileConfig(profileDir: string, modelId = "semantic") {
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(
    join(profileDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "local",
      defaultModel: modelId,
      defaultThinkingLevel: "off",
    }),
  );
}
writeProviderConfig(providerDir, ["semantic"]);
writeProfileConfig(projectProfileDir);
// 旧 Project profile 的 models/auth 必须被忽略。
writeFileSync(
  join(projectProfileDir, "models.json"),
  JSON.stringify({
    providers: { "project-legacy": { baseUrl: "http://127.0.0.1:1/v1", models: [] } },
  }),
);
writeFileSync(
  join(projectProfileDir, "auth.json"),
  JSON.stringify({ "project-legacy": { type: "api_key", key: "legacy-key" } }),
);
mkdirSync(join(projectProfileDir, "skills", "current-proof"), { recursive: true });
writeFileSync(
  join(projectProfileDir, "skills", "current-proof", "SKILL.md"),
  "---\nname: current-proof\ndescription: current summary skill\n---\nCURRENT_SUMMARY_SKILL\n",
);
const staleSkillDir = join(directory, "stale-skills", "stale-proof");
mkdirSync(staleSkillDir, { recursive: true });
writeFileSync(
  join(staleSkillDir, "SKILL.md"),
  "---\nname: stale-proof\ndescription: stale summary skill\n---\nSTALE_SUMMARY_SKILL\n",
);
// 宿主目录故意放另一套不可用配置与扩展；摘要只能读 Project profile 与当前账号 provider。
writeFileSync(
  join(agentDir, "models.json"),
  JSON.stringify({
    providers: {
      "host-leak": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [
          {
            id: "semantic",
            name: "Host decoy",
            reasoning: false,
            input: ["text"],
            contextWindow: 32000,
            maxTokens: 2000,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: { supportsDeveloperRole: false },
          },
        ],
      },
    },
  }),
);
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({
    defaultProvider: "host-leak",
    defaultModel: "semantic",
    defaultThinkingLevel: "off",
  }),
);
writeFileSync(join(agentDir, "auth.json"), "{}");
mkdirSync(join(agentDir, "extensions"));

let scenarioSeq = 0;
function seedScenario(options: { snapshotProfile?: boolean } = {}) {
  scenarioSeq += 1;
  const snapshotProfileDir = options.snapshotProfile
    ? join(directory, `snapshot-profile-${scenarioSeq}`)
    : undefined;
  const snapshotProviderDir = options.snapshotProfile
    ? join(directory, `snapshot-provider-${scenarioSeq}`)
    : undefined;
  if (snapshotProfileDir && snapshotProviderDir) {
    writeProviderConfig(snapshotProviderDir, ["snapshot-summary"]);
    writeProfileConfig(snapshotProfileDir, "snapshot-summary");
  }
  const instanceId = `ins_0000000${scenarioSeq}`;
  const chatId = `cnv_0000000${scenarioSeq}`;
  const sessionId = `ses_summary_${scenarioSeq}`;
  const runId = `run_0000000${scenarioSeq}`;
  const messageId = `msg_0000000${scenarioSeq}`;
  const sessionFile = join(directory, `${sessionId}.jsonl`);
  const replyAt = Date.now() - 30 * 60 * 1000;
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human',?,?)",
    )
    .run(chatId, projectId, userId, userId);
  sqlite
    .prepare("INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)")
    .run(instanceId, profileId, chatId, projectId);
  const entryId = `e000000${scenarioSeq}`;
  const timestamp = new Date(replyAt - 10_000).toISOString();
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: new Date(replyAt - 60_000).toISOString(),
        cwd: directory,
      }),
      JSON.stringify({
        type: "message",
        id: `s000000${scenarioSeq}`,
        parentId: null,
        timestamp,
        message: {
          role: "system",
          content: "",
          sections: { preamble: "你是 Sprout 摘要测试助手。" },
          timestamp: replyAt - 20_000,
          toolsAdded: [
            {
              name: "sprout_status",
              description: "查看 Sprout 宿主状态",
              parameters: { type: "object", properties: {}, additionalProperties: false },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: `u000000${scenarioSeq}`,
        parentId: `s000000${scenarioSeq}`,
        timestamp,
        message: {
          role: "user",
          content: [{ type: "text", text: "请检查配置并给出下一步。" }],
          timestamp: replyAt - 10_000,
        },
      }),
      JSON.stringify({
        type: "message",
        id: entryId,
        parentId: `u000000${scenarioSeq}`,
        timestamp: new Date(replyAt - 5_000).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "已经检查完配置。" }],
          api: "openai-completions",
          provider: "local",
          model: "semantic",
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
          stopReason: "stop",
          timestamp: replyAt - 5_000,
        },
      }),
    ].join("\n") + "\n",
  );
  sqlite
    .prepare(
      "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,'agent',?,?,?)",
    )
    .run(messageId, chatId, profileId, "已经检查完配置。", Math.floor(replyAt / 1000));
  const configSnapshot = {
    provider: "local",
    model: snapshotProfileDir ? "snapshot-summary" : "semantic",
    thinking: "off",
    tools: ["sprout_status"],
    extensions: [],
    sessionId,
    sessionFile,
    cwd: directory,
    sdkVersion: "test",
    purpose: "worker",
    profile: {
      id: profileId,
      name: "Summary Worker",
      persona: "助手",
      harness: "pi",
      model: snapshotProfileDir ? "local/snapshot-summary" : "local/semantic",
      effort: "off",
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
    resourcesInput: { kind: "disabled" },
    ...(snapshotProfileDir
      ? {
          resources: {
            resourcesEnabled: true,
            agentDir: join(directory, "controlled"),
            hostAgentDir: agentDir,
            profileDir: snapshotProfileDir,
            providerDir: snapshotProviderDir,
            skillPaths: [join(staleSkillDir, "SKILL.md")],
            promptPaths: [],
            skills: [],
            prompts: [],
            themes: [],
            contextFiles: [],
            systemPromptChars: 0,
          },
        }
      : {}),
  };
  sqlite
    .prepare(
      "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,queued_at,started_at,settled_at,stop_reason,session_id,config_snapshot,assistant_message_id) VALUES (?,'working',?,?,?,?,'completed',?,?,?,'stop',?,?,?)",
    )
    .run(
      runId,
      instanceId,
      projectId,
      chatId,
      `req_0000000${scenarioSeq}`,
      Math.floor((replyAt - 2_000) / 1000),
      Math.floor((replyAt - 1_000) / 1000),
      Math.floor(replyAt / 1000),
      sessionId,
      JSON.stringify(configSnapshot),
      messageId,
    );
  const report = buildPiRequestUsageReport({
    turnIndex: 1,
    requestIndex: 1,
    assistantMessageId: messageId,
    provider: "local",
    model: "semantic",
    requestedAt: replyAt - 1_000,
    stopReason: "stop",
    usage: {
      input: 40_000,
      output: 100,
      cacheRead: 50_000,
      cacheWrite: 10_000,
      totalTokens: 100_100,
    },
    catalogPriced: false,
  });
  recordPiRequestUsage(runId, [report], new Date(replyAt));
  recordMainReplyCompleted({
    runId,
    instanceId,
    side: "working",
    chatId,
    projectId,
    sessionId,
    sessionFile,
    replyEndedAt: replyAt,
  });
  return { instanceId, chatId, sessionId, replyAt, entryId };
}

const schedulerCleanups: (() => Promise<void>)[] = [];
async function runSchedulerUntil(replyAt: number, mode: "tool" | "text") {
  responseMode = mode;
  let nowMs = replyAt + SESSION_SUMMARY_MIN_IDLE_MS;
  const clock = {
    now: () => new Date(nowMs),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
  };
  const scheduler = createSessionSummaryScheduler({ clock });
  schedulerCleanups.push(async () => scheduler.stop());
  scheduler.start();
  await scheduler.whenIdle();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await scheduler.whenIdle();
  nowMs += 1;
  scheduler.stop();
}

afterAll(async () => {
  for (const cleanup of schedulerCleanups) await cleanup();
  sqlite.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

it("sends a real Pi summary request with tool definitions retained, rejects a tool-call answer and persists usage", async () => {
  const scenario = seedScenario();
  await runSchedulerUntil(scenario.replyAt, "tool");
  expect(requests.length).toBeGreaterThan(0);
  const request = requests.at(-1)!;
  expect(request.model).toBe("semantic");
  expect(Array.isArray(request.tools)).toBe(true);
  expect((request.tools as unknown[]).length).toBeGreaterThan(0);
  const messages = request.messages as { role: string; content: unknown }[];
  expect(messages.length).toBeGreaterThanOrEqual(3);
  expect(messages[0]!.role).toBe("system");
  expect(messages.at(-1)!.role).toBe("user");
  expect(JSON.stringify(messages.at(-1)!.content)).toContain("当前进度");
  expect(JSON.stringify(messages.at(-2)!.content)).toContain("已经检查完配置");

  const schedule = getSessionSummarySchedule(scenario.instanceId, "working");
  expect(schedule?.state).toBe("failed");
  const usage = listSessionSummaries({ instanceId: scenario.instanceId })[0]!;
  expect(usage.status).toBe("failed");
  expect(usage.errorCode).toBe("summary_tool_call");
  expect(usage.requestedAt).not.toBeNull();
  expect(usage.requestInputTokens).toBeGreaterThan(0);
  expect(usage.outputTokens).toBeGreaterThan(0);
  expect(usage.costSource).not.toBe("unknown");
  expect(usage.costTotal).not.toBeNull();
  expect(usage.costTotal).not.toBe(0);
  expect(usage.provider).toBe("local");
  expect(usage.model).toBe("semantic");
}, 60_000);

it("completes a real Pi text summary with coverage and persisted usage", async () => {
  const scenario = seedScenario();
  await runSchedulerUntil(scenario.replyAt, "text");
  const schedule = getSessionSummarySchedule(scenario.instanceId, "working");
  expect(schedule?.state).toBe("completed");
  const usage = listSessionSummaries({ instanceId: scenario.instanceId })[0]!;
  expect(usage.status).toBe("completed");
  expect(usage.detailedSummary).toContain("当前进度：验证摘要请求");
  expect(usage.briefSummary).toContain("结论：本地夹具可用");
  expect(usage.coverageEntryId).toBe(scenario.entryId);
  expect(usage.coverageLine).toBeGreaterThan(0);
  expect(usage.detailedTokens).toBeGreaterThan(0);
  expect(usage.briefTokens).toBeGreaterThan(0);
  expect(usage.requestInputTokens).toBeGreaterThan(0);
  expect(usage.costTotal).not.toBeNull();
  expect(usage.costTotal).not.toBe(0);
  const request = requests.at(-1)!;
  expect(Array.isArray(request.tools)).toBe(true);
  expect((request.tools as unknown[]).length).toBeGreaterThan(0);
}, 60_000);

it("new snapshot 用记录的 profileDir/providerDir 读取摘要配置；old snapshot 回退当前 Project profile 与账号 provider；技能不重放旧路径", async () => {
  const oldScenario = seedScenario();
  await runSchedulerUntil(oldScenario.replyAt, "text");
  expect(requests.at(-1)!.model).toBe("semantic");
  expect(getSessionSummarySchedule(oldScenario.instanceId, "working")?.state).toBe("completed");
  const openCommands = () =>
    readFileSync(summaryOpenLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { resources: { kind: string; skillPaths: string[] } });
  const oldOpen = openCommands().at(-1)!;
  expect(oldOpen.resources.kind).toBe("enabled");
  expect(oldOpen.resources.skillPaths).toContain(
    join(projectProfileDir, "skills", "current-proof", "SKILL.md"),
  );
  expect(oldOpen.resources.skillPaths).not.toContain(join(staleSkillDir, "SKILL.md"));

  const newScenario = seedScenario({ snapshotProfile: true });
  await runSchedulerUntil(newScenario.replyAt, "text");
  expect(requests.at(-1)!.model).toBe("snapshot-summary");
  expect(getSessionSummarySchedule(newScenario.instanceId, "working")?.state).toBe("completed");
  const newOpen = openCommands().at(-1)!;
  expect(newOpen.resources.kind).toBe("enabled");
  expect(newOpen.resources.skillPaths).toContain(
    join(projectProfileDir, "skills", "current-proof", "SKILL.md"),
  );
  expect(newOpen.resources.skillPaths).not.toContain(join(staleSkillDir, "SKILL.md"));
}, 60_000);
