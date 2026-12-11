import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { ProjectContext } from "../src/domain/access";
import { registerSproutMcp } from "../src/extension/mcp-extension";
import type { PiMcpModule } from "../src/extension/mcp-pi-types";
import type { RemoteToolClient } from "../src/extension/remote-client";
import { registerSproutStatus, sproutStatusPayload } from "../src/extension/status";
import type { SproutExtensionAPI } from "../src/extension/types";

/**
 * 继承开关的生产接线：`SPROUT_PI_INHERIT_HOST_RESOURCES` 在父进程解析，随 open 命令显式
 * 传给 runner，并在 ready 快照里落库。真实 Pi 侧的装载边界由 `p7-pi-inheritance` 门禁证明；
 * 这里只证明「开关到了 runner」与「快照不被协议丢掉」。
 */
const directory = mkdtempSync(join(tmpdir(), "pi-host-inheritance-"));
process.env.DATABASE_URL = join(directory, "inheritance.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { newId, ID_PREFIXES } = await import("../src/contracts/ids");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const { startRuntime, shutdownRuntime } = await import("../src/server/runtime");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { executeRun } = await import("../src/server/pi-host/run");

const ctx: ProjectContext = {
  userId: "inheritance-human",
  requestId: newId(ID_PREFIXES.request),
};
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, ctx.userId, "inheritance@test.example");
const project = createProject(
  { name: "Inheritance", kind: "work", agentPrompt: "[[STEP3-PROMPT-MARKER]]" },
  ctx,
);
const profile = createAgentProfile(
  { name: "Inheritance Agent", persona: "", description: "[[STEP3-DESC-MARKER]]", harness: "pi" },
  ctx,
);
addProjectMember(project.id, profile.id, ctx);

type ReplyEvent = { type: "settled" | "failure"; text: string };

/** 协议 stub：记录 open，返回带 resources 的 ready 与指定终态。 */
function writeRunner(reply?: ReplyEvent) {
  const trace = join(directory, "open.jsonl");
  const runnerPath = join(directory, "inheritance-runner.mjs");
  writeFileSync(
    runnerPath,
    `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'close') process.exit(0);
  if (command.type === 'open') {
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify(command) + '\\n');
    out({
      type: 'ready',
      id: command.id,
      snapshot: {
        provider: 'inheritance-test',
        model: 'none',
        thinking: 'off',
        tools: ['grep', 'read', 'sprout_status'],
        registeredTools: ['grep', 'read', 'sprout_status'],
        extensions: ['sprout-extension'],
        sessionId: command.sessionId,
        sessionFile: command.sessionDirectory + '/inheritance.jsonl',
        cwd: command.cwd,
        sdkVersion: 'inheritance-test',
        resources: {
          inheritHostResources: command.resources.kind === 'enabled',
          agentDir: command.cwd + '/.sprout-pi',
          hostAgentDir: command.agentDir,
          skillPaths: command.resources.kind === 'enabled' ? [command.agentDir + '/skills'] : [],
          promptPaths:
            command.resources.kind === 'enabled' ? [command.agentDir + '/prompts'] : [],
          skills: command.resources.kind === 'enabled' ? ['host-skill'] : [],
          prompts: command.resources.kind === 'enabled' ? ['host-prompt'] : [],
          themes: [],
          contextFiles: [],
          systemPromptChars: command.resources.kind === 'enabled' ? 512 : 128,
        },
        profile: command.profile,
        projectContext: command.projectContext,
      },
    });
  }
  if (command.type === 'prompt') {
    out({ type: 'input_delivered', id: command.id, messageId: command.messageId });
    out({ id: command.id, stopReason: 'stop', code: 'model_error', message: '模型失败', ...${JSON.stringify(reply ?? { type: "settled", text: "inheritance transport reply" })} });
  }
});
`,
  );
  return {
    runnerPath,
    opened: () =>
      readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

/** 在 DM 中新建一轮，执行后返回配置快照与消息计数。 */
async function runWithSwitch(inherit: boolean | "0" | undefined, reply?: ReplyEvent) {
  const { runnerPath, opened } = writeRunner(reply);
  const direct = chats.createDirectChat(project.id, profile.id, ctx);
  chats.sendMessage(
    direct.chat.id,
    { senderKind: "human", senderId: ctx.userId, body: "inheritance input" },
    ctx,
  );
  const agentMessagesBefore = chats
    .listMessages(direct.chat.id, ctx)
    .filter((message) => message.senderKind === "agent").length;
  const run = runs.listAgentRuns(direct.chat.id, ctx).find((entry) => entry.status === "queued")!;
  const work = runs.queuedRunWork().find((entry) => entry.run.id === run.id)!;
  const previous = process.env.SPROUT_PI_INHERIT_HOST_RESOURCES;
  if (inherit === undefined) delete process.env.SPROUT_PI_INHERIT_HOST_RESOURCES;
  else
    process.env.SPROUT_PI_INHERIT_HOST_RESOURCES = inherit === "0" ? "0" : inherit ? "1" : "false";
  const transport = new PiSessionProcess(run.id, runnerPath);
  try {
    await Effect.runPromise(
      executeRun(work, transport, { isStopping: () => false }) as Effect.Effect<void>,
    );
  } finally {
    await transport.close();
    if (previous === undefined) delete process.env.SPROUT_PI_INHERIT_HOST_RESOURCES;
    else process.env.SPROUT_PI_INHERIT_HOST_RESOURCES = previous;
  }
  const open = opened().find((command) => command.id === run.id);
  return {
    runId: run.id,
    chatId: direct.chat.id,
    agentMessagesBefore,
    open,
    snapshot: runs.getAgentRun(run.id, ctx).configSnapshot,
  };
}

await startRuntime();
afterAll(async () => {
  await shutdownRuntime("pi-host-inheritance-test");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Pi 资源继承开关的父进程接线", () => {
  for (const type of ["settled", "failure"] as const) {
    it(`${type} 的超长全文经 runner 协议落成一条消息`, async () => {
      const text = "先说明\n\n" + "正文".repeat(600_000);
      const { runId, chatId, agentMessagesBefore } = await runWithSwitch(false, { type, text });
      expect(runs.getAgentRun(runId, ctx).status).toBe(type === "settled" ? "completed" : "failed");
      const messages = chats
        .listMessages(chatId, ctx)
        .filter((message) => message.senderKind === "agent");
      expect(messages).toHaveLength(agentMessagesBefore + 1);
      expect(messages.at(-1)?.body).toBe(text);
      expect(runs.getAgentRun(runId, ctx).assistantMessageId).toBe(messages.at(-1)?.id);
    });
  }

  it("显式 false：open 关闭继承，快照记录关闭且资源为空", async () => {
    const { open, snapshot } = await runWithSwitch(false);
    expect(open.resources.kind).toBe("disabled");
    expect(snapshot?.resources?.inheritHostResources).toBe(false);
    expect(snapshot?.resources?.skills).toEqual([]);
    expect(snapshot?.resources?.prompts).toEqual([]);
    expect(snapshot?.resources?.themes).toEqual([]);
    expect(snapshot?.resources?.contextFiles).toEqual([]);
    expect(snapshot?.resources?.agentDir).toBe(join(open.cwd, ".sprout-pi"));
    expect(snapshot?.resources?.hostAgentDir).toBe(open.agentDir);
  });

  it.each([undefined, true])(
    "缺省或显式打开（%s）：快照保留宿主 skills 与 prompt templates",
    async (value) => {
      const { open, snapshot } = await runWithSwitch(value);
      expect(open.resources.kind).toBe("enabled");
      expect(snapshot?.resources?.inheritHostResources).toBe(true);
      expect(snapshot?.resources?.skills).toEqual(["host-skill"]);
      expect(snapshot?.resources?.prompts).toEqual(["host-prompt"]);
      // 打开开关不搬 themes 与 context files。
      expect(snapshot?.resources?.themes).toEqual([]);
      expect(snapshot?.resources?.contextFiles).toEqual([]);
    },
  );

  it.each([false, "0"] as const)("显式关闭（%s），协议保留 registry 与资源段", async (value) => {
    const { open, snapshot } = await runWithSwitch(value);
    expect(open.resources.kind).toBe("disabled");
    expect(snapshot?.resources?.inheritHostResources).toBe(false);
    expect(snapshot?.registeredTools).toEqual(["grep", "read", "sprout_status"]);
    // 诊断入口现在是工具面的正式成员：registry 与工具面都有它，两张表都随协议完整落库。
    expect(snapshot?.tools).toEqual(["grep", "read", "sprout_status"]);
  });

  it("open 命令携带服务端认定的 situation，且没有 systemPrompt 字段", async () => {
    const { open, snapshot } = await runWithSwitch(false);
    expect(open.projectContext).toEqual({ kind: "work" });
    expect(open.profile.description).toBe("[[STEP3-DESC-MARKER]]");
    expect(snapshot?.projectContext).toEqual({ kind: "work" });
    expect(snapshot?.profile.description).toBe("[[STEP3-DESC-MARKER]]");
    expect(JSON.stringify(open)).not.toContain("[[STEP3-PROMPT-MARKER]]");
    // DM 里的 worker run：处境由 run 自己的记录认定，而不是调用方声明。
    expect(open.situation).toEqual({ kind: "dm_worker" });
    // systemPrompt 由内置 composer 在 runner 进程内组装，不进任何 PiHostCommand 变体。
    expect(open).not.toHaveProperty("systemPrompt");
  });
});

/**
 * `sprout_status` 是 MCP 工具面失败的诊断入口：失败文本必须随工具返回，不能只停在
 * extension 内部的 `onError` 上。这里用真实的 `registerSproutMcp` 失败路径造一条诊断
 * （目录查询被远端拒绝），再读工具真的返回的那段 text。
 */
describe("sprout_status 的诊断通道", () => {
  it("MCP 工具面失败时，错误文本随工具返回，而不是只落在内部 onError", async () => {
    const remote: RemoteToolClient = {
      projectId: newId(ID_PREFIXES.project),
      async request() {
        return {
          outcome: "response",
          result: {
            ok: false as const,
            error: {
              code: "machine_unavailable" as const,
              message: "机器不可用",
              requestId: newId(ID_PREFIXES.request),
            },
            requestId: newId(ID_PREFIXES.request),
          },
        };
      },
    };
    const events = new Map<string, () => void | Promise<void>>();
    const extension = await registerSproutMcp(
      {
        registerTool() {
          throw new Error("失败的目录不得注册工具");
        },
        on(event, handler) {
          events.set(event, handler);
        },
      },
      {
        remote,
        environmentId: newId(ID_PREFIXES.environment),
        authorizationGeneration: () => 1,
        piMcp: {} as PiMcpModule,
      },
    );
    const refreshed = await extension.refresh();
    expect(refreshed.outcome).toBe("failed");
    const failure = extension.lastError;
    expect(failure).toContain("machine_unavailable");

    const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
    registerSproutStatus({
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      registerCommand: () => undefined,
    });
    const result = await tools.get("sprout_status")!.execute("probe", {});
    const text = result.content.find((part) => part.type === "text") as { text: string };
    // 两条路径看同一个载荷：工具返回的 details 与 text 块里的 JSON。
    expect(JSON.parse(text.text)).toEqual(result.details);
    expect(result.details.mcpSurfaceError).toBe(failure);
    expect(JSON.stringify(result.details)).toContain("machine_unavailable");
    // 宿主实况与诊断不冲突：没有宿主写过实况时，载荷里就没有 host 段。
    expect(result.details).not.toHaveProperty("host");
    expect(sproutStatusPayload().mcpSurfaceError).toBe(failure);

    // 复位进程级诊断槽：失败必须能被下一次成功（或 idle）清掉，不残留成假事实。
    const idle = await registerSproutMcp(
      { registerTool: () => undefined, on: (event, handler) => void events.set(event, handler) },
      {
        remote,
        environmentId: () => null,
        authorizationGeneration: () => null,
        piMcp: {} as PiMcpModule,
      },
    );
    expect(await idle.refresh()).toMatchObject({ outcome: "idle" });
    expect(sproutStatusPayload()).not.toHaveProperty("mcpSurfaceError");
  });
});
