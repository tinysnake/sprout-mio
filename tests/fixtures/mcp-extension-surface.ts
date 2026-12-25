import assert from "node:assert/strict";
import { remoteEnvironmentId } from "../../src/contracts/environment";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import { newId, ID_PREFIXES } from "../../src/contracts/ids";
import { loadPiMcp } from "../../src/extension/mcp-load";
import { registerMcpTools } from "../../src/extension/mcp-tools";
import { registerSproutMcp } from "../../src/extension/mcp-extension";
import type { SproutExtensionAPI } from "../../src/extension/types";
import type { PiMcpModule } from "../../src/extension/mcp-pi-types";

const evidencePath = process.env.X3_EVIDENCE ?? "/tmp/x3-mcp-extension-surface.json";
const directory = process.env.X3_DIR ?? mkdtempSync(join(tmpdir(), "x3-surface-"));
mkdirSync(directory, { recursive: true });
const observationPath = process.env.X3_RAW ?? join(directory, "observations.json");
const pass = (name: string) => console.log(`PASS ${name}`);

const piMcp = await loadPiMcp();
const piMcpModule = (await import(pathToFileURL(join(piMcp.root, "dist/index.js")).href)) as {
  StdioTransport: new (options: { command: string; args: string[] }) => never;
};
const sdkRoot = join(piMcp.root, "..", "pi-coding-agent");
const sdk = (await import(pathToFileURL(join(sdkRoot, "dist/index.js")).href)) as {
  createAgentSession: (options: Record<string, unknown>) => Promise<{
    session: {
      getActiveToolNames(): string[];
      getAllTools(): { name: string }[];
      getToolDefinition(name: string): {
        execute(
          toolCallId: string,
          params: unknown,
          signal: AbortSignal | undefined,
          onUpdate: unknown,
          ctx: unknown,
        ): Promise<{
          content: { type: string }[];
          details: Record<string, unknown>;
          isError?: boolean;
        }>;
      };
      dispose(): void;
    };
  }>;
  DefaultResourceLoader: new (options: Record<string, unknown>) => {
    reload(): Promise<void>;
    getExtensions(): { errors: unknown[] };
  };
  SettingsManager: { inMemory(snapshot: Record<string, unknown>): unknown };
  SessionManager: { inMemory(): unknown };
};
const sdkPackage = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8")) as {
  version: string;
};
const work = join(directory, "cwd");
mkdirSync(join(work, "agent"), { recursive: true });

const client = new piMcp.McpClient({ name: "x3", version: "r1" });
await client.connect(
  new piMcpModule.StdioTransport({
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-everything@2.0.1"],
  }),
);
const tools = await client.listTools();
assert(
  tools.some((tool) => tool.name === "get-tiny-image"),
  "真实 server 有 get-tiny-image",
);
assert(
  tools.some((tool) => tool.name === "get-structured-content"),
  "真实 server 有 get-structured-content",
);
pass(`真实 server-everything tools/list 返回 ${tools.length} 个工具`);

const x3ProjectId = newId(ID_PREFIXES.project);
const x3MachineId = newId(ID_PREFIXES.machine);
const registration = {
  registrationId: newId(ID_PREFIXES.mcpRegistration),
  registrationRevision: 1,
  projectId: x3ProjectId,
  environmentId: remoteEnvironmentId(x3ProjectId, x3MachineId),
  machineId: x3MachineId,
  name: "everything",
  transport: "stdio" as const,
  configHash: "a".repeat(64),
  exposure: "wire" as const,
  requestTimeoutMs: 120_000,
  roots: [],
  exposeSampling: false,
  elicitation: "absent" as const,
  processes: [],
};
const registered = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
registerMcpTools({ registerTool: (tool) => registered.set(tool.name, tool) }, piMcp, {
  registration,
  transport: {} as never,
  client,
  tools: tools.filter(
    (tool) => tool.name === "get-tiny-image" || tool.name === "get-structured-content",
  ),
  close: async () => undefined,
});

const loader = new sdk.DefaultResourceLoader({
  cwd: work,
  agentDir: join(work, "agent"),
  settingsManager: sdk.SettingsManager.inMemory({}),
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [
    {
      name: "x3-surface",
      factory: (pi: SproutExtensionAPI) => {
        for (const tool of registered.values()) pi.registerTool(tool);
      },
    },
  ],
});
await loader.reload();
assert.equal(loader.getExtensions().errors.length, 0, "真实 Pi 无扩展加载错误");

const toolName = "mcp__everything__get-tiny-image";
const session = await sdk.createAgentSession({
  cwd: work,
  agentDir: join(work, "agent"),
  resourceLoader: loader,
  settingsManager: sdk.SettingsManager.inMemory({}),
  sessionManager: sdk.SessionManager.inMemory(),
  tools: ["read", "bash", "mcp__*"],
});
assert(session.session.getActiveToolNames().includes(toolName), "真实 Pi 把该工具声明给了模型");
const definition = session.session.getToolDefinition(toolName);
assert(definition, "真实 Pi 的工具注册表里能取到该工具");
const result = await definition.execute("x3-image", {}, undefined, undefined, {} as never);

const imageBlock = result.content.find(
  (block): block is { type: "image"; data: string; mimeType: string } => block.type === "image",
);
assert(imageBlock, "get-tiny-image 的结果必须含 image 块");
assert.equal(imageBlock.mimeType, "image/png", "mimeType 原样");
assert(imageBlock.data.length > 100, "base64 内容非空");
const direct = await client.callTool("get-tiny-image", {});
const directImage = (direct.content ?? []).find((block) => block.type === "image") as
  | { data: string; mimeType: string }
  | undefined;
assert(directImage, "直接调用也有 image 块");
const imageBase64MatchesServer = imageBlock.data === directImage.data;
assert(imageBase64MatchesServer, "base64 与真实 server 返回值逐字节相同");
pass(
  `真实 get-tiny-image 经工具面：块类型=${JSON.stringify(result.content.map((b) => b.type))}，` +
    `${imageBlock.mimeType} base64 ${imageBlock.data.length} 字节与 server 返回值一致`,
);
assert.equal(result.details.outcome, "succeeded");
assert.equal(
  result.details.structuredContent,
  undefined,
  "该工具本就没有 structuredContent，details 不应凭空造一个",
);

const structuredName = "mcp__everything__get-structured-content";
const structuredDefinition = session.session.getToolDefinition(structuredName);
assert(structuredDefinition, "真实 Pi registry 里有 get-structured-content");
const structuredResult = await structuredDefinition.execute(
  "x3-structured",
  { location: "Chicago" },
  undefined,
  undefined,
  {} as never,
);
const directStructured = await client.callTool("get-structured-content", { location: "Chicago" });
assert.equal(structuredResult.details.outcome, "succeeded");
assert(
  structuredResult.details.structuredContent !== undefined,
  "structuredContent 必须留在 details",
);
const structuredContentMatchesServer = isDeepStrictEqual(
  structuredResult.details.structuredContent,
  directStructured.structuredContent,
);
assert(structuredContentMatchesServer, "details.structuredContent 与真实 server 返回值一致");
pass(
  `structuredContent 仍在 details（键 ${Object.keys(structuredResult.details.structuredContent as object).join(",")}；与该工具 content 的文本块并存）`,
);
session.session.dispose();

const RUNNER_TOOLS = ["read", "bash", "edit", "write", "sprout_remote_file_read"];
const surfaceScenarios = [
  { label: "runner allowlist (no mcp__ entry)", extraTools: RUNNER_TOOLS },
  { label: "allowlist naming mcp__*", extraTools: [...RUNNER_TOOLS, "mcp__*"] },
  { label: "no tools option", extraTools: null },
];
const surface = [];
for (const scenario of surfaceScenarios) {
  const late: SproutExtensionAPI[] = [];
  const scopedLoader = new sdk.DefaultResourceLoader({
    cwd: work,
    agentDir: join(work, "agent"),
    settingsManager: sdk.SettingsManager.inMemory({}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      {
        name: "x3-scoped",
        factory: (pi: SproutExtensionAPI) => {
          pi.registerTool({
            name: "mcp__everything__echo",
            label: "everything/echo",
            description: "probe",
            parameters: { type: "object", properties: {} },
            async execute() {
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          });
          late.push(pi);
        },
      },
    ],
  });
  await scopedLoader.reload();
  const options: Record<string, unknown> = {
    cwd: work,
    agentDir: join(work, "agent"),
    resourceLoader: scopedLoader,
    settingsManager: sdk.SettingsManager.inMemory({}),
    sessionManager: sdk.SessionManager.inMemory(),
  };
  if (scenario.extraTools) options.tools = scenario.extraTools;
  const created = await sdk.createAgentSession(options);
  const mcpActive = () =>
    created.session
      .getActiveToolNames()
      .filter((name) => name.startsWith("mcp__"))
      .sort();
  const before = mcpActive();
  late[0]!.registerTool({
    name: "mcp__everything__added-1",
    label: "everything/added-1",
    description: "probe",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  });
  const after = mcpActive();
  surface.push({
    scenario: scenario.label,
    declaredBeforeLate: before,
    declaredAfterLate: after,
    lateToolDeclared: after.includes("mcp__everything__added-1"),
  });
  created.session.dispose();
}

const blocked = surface.filter((entry) => !entry.lateToolDeclared);
const allowed = surface.filter((entry) => entry.lateToolDeclared);
assert(allowed.length > 0, "至少一种 allowlist 形状下新工具能进入模型工具面");
assert(
  blocked.length > 0,
  "runner 的精确名 allowlist 下新工具不进入模型工具面——这是根因，不是偶发",
);
const withoutRunnerAllowlist = surface.filter(
  (entry) => entry.scenario !== "runner allowlist (no mcp__ entry)",
);
assert(
  withoutRunnerAllowlist.every((entry) => entry.lateToolDeclared),
  "不被 allowlist 拦住时，运行期新增工具确实进入模型工具面",
);
pass(
  `工具面实测：${surface
    .map((entry) => `${entry.scenario}→${entry.lateToolDeclared ? "进入" : "未进入"}`)
    .join("；")}`,
);

const runnerSource = readFileSync(resolve("scripts/pi-host-runner.mjs"), "utf8");
const runnerAst = ts.createSourceFile(
  "pi-host-runner.mjs",
  runnerSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);
const runnerCalls: ts.CallExpression[] = [];
const chatToolLists: ts.Expression[] = [];
const visitRunner = (node: ts.Node): void => {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === "chatSideToolNames" &&
    node.initializer
  )
    chatToolLists.push(node.initializer);
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "sdk" &&
    node.expression.name.text === "createAgentSession"
  )
    runnerCalls.push(node);
  ts.forEachChild(node, visitRunner);
};
visitRunner(runnerAst);
assert.equal(runnerCalls.length, 1, "runner 必须有且仅有一个真实 sdk.createAgentSession 调用");
const runnerOptions = runnerCalls[0]!.arguments[0];
assert(
  runnerOptions && ts.isObjectLiteralExpression(runnerOptions),
  "runner session 实参必须为对象字面量",
);
const runnerTools = runnerOptions.properties.filter(
  (property): property is ts.PropertyAssignment =>
    ts.isPropertyAssignment(property) &&
    (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
    property.name.text === "tools",
);
assert.equal(runnerTools.length, 1, "runner session 必须有且仅有一个 tools 属性");
const sideAllowlist = runnerTools[0]!.initializer;
assert(ts.isConditionalExpression(sideAllowlist), "runner tools 必须按 side 选择工具集合");
assert(ts.isIdentifier(sideAllowlist.condition) && sideAllowlist.condition.text === "isChatSide");
assert(
  ts.isIdentifier(sideAllowlist.whenTrue) && sideAllowlist.whenTrue.text === "chatSideToolNames",
);
assert.equal(chatToolLists.length, 1);
const chatTools = chatToolLists[0]!;
assert(ts.isArrayLiteralExpression(chatTools));
assert(
  !chatTools.elements.some((element) => ts.isStringLiteral(element) && element.text === "mcp__*"),
  "对话侧不得继承 MCP wildcard",
);
const workingTools = sideAllowlist.whenFalse;
assert(
  ts.isConditionalExpression(workingTools) &&
    ts.isIdentifier(workingTools.condition) &&
    workingTools.condition.text === "brainMode",
);
const runnerAllowlist = workingTools.whenFalse;
assert(ts.isArrayLiteralExpression(runnerAllowlist), "worker tools 必须为数组字面量");
const runnerAllowlistHasMcpStar = runnerAllowlist.elements.some(
  (element) => ts.isStringLiteral(element) && element.text === "mcp__*",
);
assert(runnerAllowlistHasMcpStar, "runner 的真实 tools allowlist 必须含字符串字面量 mcp__*");
pass("生产 runner 的真实 sdk.createAgentSession tools 数组含 mcp__*（AST）");

const blockingLoader = new sdk.DefaultResourceLoader({
  cwd: work,
  agentDir: join(work, "agent"),
  settingsManager: sdk.SettingsManager.inMemory({}),
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [{ name: "x3-blocker", factory: () => undefined }],
});
await blockingLoader.reload();
const blockedSession = await sdk.createAgentSession({
  cwd: work,
  agentDir: join(work, "agent"),
  resourceLoader: blockingLoader,
  settingsManager: sdk.SettingsManager.inMemory({}),
  sessionManager: sdk.SessionManager.inMemory(),
  tools: RUNNER_TOOLS,
});

class StdioMcpClient extends piMcp.McpClient {
  override async connect(): Promise<unknown> {
    return super.connect(
      new piMcpModule.StdioTransport({
        command: process.execPath,
        args: [resolve("tests/fixtures/mcp-surface-server.mjs")],
      }) as never,
    );
  }
}
const stdioClient = StdioMcpClient as unknown as PiMcpModule["McpClient"];

const events = new Map<string, () => void | Promise<void>>();
let registeredNames: string[] = [];
const surfaced = await registerSproutMcp(
  {
    registerTool(tool: { name: string }) {
      registeredNames.push(tool.name);
    },
    getActiveTools: () => blockedSession.session.getActiveToolNames(),
    on(event: string, handler: () => void | Promise<void>) {
      events.set(event, handler);
    },
  } as never,
  {
    piMcp: { ...piMcp, McpClient: stdioClient },
    remote: {
      projectId: x3ProjectId,
      async request() {
        return {
          outcome: "response" as const,
          result: {
            ok: true as const,
            data: {
              registrations: [
                {
                  ...registration,
                  processes: [
                    {
                      processId: newId(ID_PREFIXES.mcpProcess),
                      workerIncarnationId: randomUUID(),
                      lastObservedAt: Date.now(),
                    },
                  ],
                },
              ],
            },
            requestId: newId(ID_PREFIXES.request),
          },
        };
      },
    },
    environmentId: remoteEnvironmentId(x3ProjectId, x3MachineId),
    authorizationGeneration: () => 1,
  },
);
const refreshed = await surfaced.refresh();
assert.equal(refreshed.outcome, "failed", "工具面没跟进时必须报 failed，不是 ok");
assert(
  refreshed.outcome === "failed" && refreshed.error.message.includes("未进入模型工具面"),
  `失败原因要指名工具面：${refreshed.outcome === "failed" ? refreshed.error.message : ""}`,
);
assert(surfaced.lastError, "诊断槽必须留住这条失败（sprout_status 读它）");
pass(
  `refresh() 在真实 Pi 的 runner allowlist 下报 failed（${registeredNames.length} 个工具已注册但未声明给模型），诊断非空`,
);
blockedSession.session.dispose();

const positiveProcessId = newId(ID_PREFIXES.mcpProcess);
const positiveIncarnationId = randomUUID();
let positiveExtension: Awaited<ReturnType<typeof registerSproutMcp>> | null = null;
const positiveLoader = new sdk.DefaultResourceLoader({
  cwd: work,
  agentDir: join(work, "agent"),
  settingsManager: sdk.SettingsManager.inMemory({}),
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [
    {
      name: "x3-positive",
      factory: async (pi: SproutExtensionAPI & { on: never }) => {
        positiveExtension = await registerSproutMcp(pi, {
          piMcp: { ...piMcp, McpClient: stdioClient },
          remote: {
            projectId: x3ProjectId,
            async request() {
              return {
                outcome: "response" as const,
                result: {
                  ok: true as const,
                  data: {
                    registrations: [
                      {
                        ...registration,
                        processes: [
                          {
                            processId: positiveProcessId,
                            workerIncarnationId: positiveIncarnationId,
                            lastObservedAt: Date.now(),
                          },
                        ],
                      },
                    ],
                  },
                  requestId: newId(ID_PREFIXES.request),
                },
              };
            },
          },
          environmentId: remoteEnvironmentId(x3ProjectId, x3MachineId),
          authorizationGeneration: () => 1,
        });
      },
    },
  ],
});
await positiveLoader.reload();
assert.equal(positiveLoader.getExtensions().errors.length, 0);
const positiveSession = await sdk.createAgentSession({
  cwd: work,
  agentDir: join(work, "agent"),
  resourceLoader: positiveLoader,
  settingsManager: sdk.SettingsManager.inMemory({}),
  sessionManager: sdk.SessionManager.inMemory(),
  tools: [...RUNNER_TOOLS, "mcp__*"],
});
const first = await positiveExtension!.refresh();
assert.equal(first.outcome, "ok", `修复后 refresh 必须 ok：${first.outcome}`);
const declaredBefore = positiveSession.session
  .getActiveToolNames()
  .filter((name) => name.startsWith("mcp__"))
  .sort();
assert(!declaredBefore.includes("mcp__everything__added-1"), "改动前没有 added-1");

const addToolDefinition = positiveSession.session.getToolDefinition("mcp__everything__add-tool");
assert(addToolDefinition, "add-tool 在 registry 里");
await addToolDefinition.execute("x3-add", {}, undefined, undefined, {} as never);
let waited = 0;
while (
  !positiveSession.session.getActiveToolNames().includes("mcp__everything__added-1") &&
  waited < 8000
) {
  await new Promise((done) => setTimeout(done, 50));
  waited += 50;
}
const declaredAfter = positiveSession.session
  .getActiveToolNames()
  .filter((name) => name.startsWith("mcp__"))
  .sort();
assert(
  declaredAfter.includes("mcp__everything__added-1"),
  `list_changed 后新工具必须进入模型工具面，实测：${declaredAfter.join(", ")}`,
);
const second = await positiveExtension!.refresh();
assert.equal(second.outcome, "ok");
const declaredAfterRefresh = positiveSession.session
  .getActiveToolNames()
  .filter((name) => name.startsWith("mcp__"))
  .sort();
assert(declaredAfterRefresh.includes("mcp__everything__added-1"));
const addedDefinition = positiveSession.session.getToolDefinition("mcp__everything__added-1");
assert(addedDefinition, "新工具在 registry 里可调用");
const called = await addedDefinition.execute("x3-call", {}, undefined, undefined, {} as never);
const calledTexts = called.content.map((block) => (block as { text?: string }).text ?? null);
const callReturned = called.content.length > 0;
const callTextMatchesServer = calledTexts.length === 1 && calledTexts[0] === "called:added-1";
assert(
  callTextMatchesServer,
  `新工具真的被执行到了 server，实测 content 文本：${JSON.stringify(calledTexts)}`,
);
pass(
  `真实 list_changed → refresh(复用连接) → 模型工具面：${declaredBefore.length}→${declaredAfter.length} 个 mcp__ 工具，added-1 可见且调用返回 ${JSON.stringify((called.content[0] as { text?: string }).text)}`,
);
positiveSession.session.dispose();
await positiveExtension!.close();

await client.close();

const evidence = {
  sdkVersion: sdkPackage.version,
  realServerToolCount: tools.length,
  image: {
    blockTypes: result.content.map((block) => block.type),
    mimeType: imageBlock.mimeType,
    base64Length: imageBlock.data.length,
    structuredContentPresent: structuredResult.details.structuredContent !== undefined,
    structuredContentKeys: Object.keys(structuredResult.details.structuredContent as object),
  },
  surface,
  runnerAllowlistHasMcpStar,
  listChanged: {
    declaredBefore: declaredBefore.length,
    declaredAfter: declaredAfter.length,
    newToolDeclared: declaredAfter.includes("mcp__everything__added-1"),
    newToolCallable: callReturned && callTextMatchesServer,
    callReturned,
    callTextMatchesServer,
    callText: calledTexts[0] ?? null,
    stillDeclaredAfterExplicitRefresh: declaredAfterRefresh.includes("mcp__everything__added-1"),
  },
  refreshOnBlockedSurface: {
    outcome: refreshed.outcome,
    registeredNotDeclared: registeredNames.length,
    diagnosticPresent: surfaced.lastError !== null,
  },
  scope:
    "Real Pi AgentSession + real @modelcontextprotocol/server-everything@2.0.1 over stdio. Sprout relay transport is covered by x2.",
};
writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });

const observationLimit = 256 * 1024;
const withinLimit = (value: string) => Buffer.byteLength(value, "utf8") <= observationLimit;
const serializedStructured = JSON.stringify(structuredResult.details.structuredContent);
const serializedStructuredExpected = JSON.stringify(directStructured.structuredContent);
assert(serializedStructured !== undefined && serializedStructuredExpected !== undefined);
assert(
  withinLimit(imageBlock.data) && withinLimit(directImage.data),
  "原始图片观察值必须在有界范围内",
);
assert(
  withinLimit(serializedStructured) && withinLimit(serializedStructuredExpected),
  "原始 structuredContent 观察值必须在有界范围内",
);
const observations = {
  piImageBase64: imageBlock.data,
  piImageMimeType: imageBlock.mimeType,
  serverImageBase64: directImage.data,
  serverImageMimeType: directImage.mimeType,
  piStructuredContent: structuredResult.details.structuredContent,
  serverStructuredContent: directStructured.structuredContent,
};
const serialized = JSON.stringify(observations);
writeFileSync(observationPath, serialized, { mode: 0o600 });
writeFileSync(
  evidencePath,
  `${JSON.stringify(
    {
      ...evidence,
      image: {
        ...evidence.image,
        rawObservations: {
          blobBytes: Buffer.byteLength(serialized, "utf8"),
          sha256: createHash("sha256").update(serialized, "utf8").digest("hex"),
        },
      },
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);
console.log("DONE x3 mcp extension surface");
process.exit(0);
