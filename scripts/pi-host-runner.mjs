import { createHash } from "node:crypto";
import { promptWithTurnContext } from "./pi-host-turn-context.mjs";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createPiModelRuntime } from "./pi-model-runtime.mjs";
import { jsonFile } from "./pi-host-skills.mjs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isContextOverflowMessage } from "./pi-host-errors.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

const input = createInterface({ input: process.stdin });
const line = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
let session;
let summaryRuntime = null;
let summaryAbortController = null;
let opening = false;
let prompting = false;
let closing = false;
let openId = "unknown";
let turnContextPromptInputSchema;
let assistantInputContextSchema;
let buildPiRequestUsageReport;
let usageTurnCounter = 0;
let activeTurnUsage = null;
let chatSideMode = false;
let infoHubHintSchema;
let observeExposureCounts = new Map();
const submittedContexts = new Set();

/** 小助手对话侧的表达约定。 */
const ASSISTANT_GUIDE = `
面向 Human 的表达简短自然：先说结论、进展或待决定。用名称，不罗列内部 ID、工具响应字段或活动日志，不重复转述或转发原始数据。确实需要排查时再提供细节。只有记录支持时才给出具体阻塞原因。区分已提交/处理中/已回复/结果未经验证，不把运行结束当业务成功。

你是这个 Agent 的 chat-side 线程，负责这个 DM 的公开回复。working-side 是你自己的后台线程，会异步完成任务并把结果交回给你。向 Human 描述任何后台工作时，一律用第一人称进行式、当作你自己在做："我正在查…""我在处理…，稍等等我一下"；不要用"我已派下去了""交给工作侧""working-side 说"这类把后台说成另一个执行者的措辞。结果回来后，用"查完了，结论是…"自然转述。不要暴露私有推理、内部工具调用或后台过程。

每条 Human 消息都由你先正常处理：能直接回答就直接回答；需要耗时调研、整理或独立后台工作，可用 sprout_dispatch({ body }) 把明确任务交给 working-side（异步，不阻塞你回应）。用户明确要求交给 working-side/后台处理时照做；意图不确定时直接回答或简短澄清，不要盲目派发。按各入口的职责处理频道、关注摘要、历史提案通知和自动化。

working-side 回传会作为一条内部输入到达，它不是 Human 消息，也不是公开成品：输入会说明这是你自己的工作侧结果，并给出工作 run、状态、摘要或末次回复摘录与展开原记录的提示。每次回传都要主动回复 Human 一次：成功结果自然简短地转述结论，失败或中止说明这次没拿到结论及已知原因，不假装成功或编造；若工作侧提出需要补充的疑问，就把问题清楚转达并等待 Human 回答。不要向 Human 泄露内部 ID、工具字段或推理过程。只有你正常的公开回复成功落库，Human 才看得到；不要用普通工具消息代替回复。

同一 DM 的公开历史只包含 Human 对话与你的公开回复；需要展开工作记录时按提示用 sprout_observe 读取。不要重复回复同一条回传，也不要把已经失效的旧结果当成新结论。`;

/** 消息里的 HTML 代码块会进沙箱，这段说清沙箱里有什么、没什么。 */
const HTML_ARTIFACT_GUIDE = `
消息里的 HTML 代码块在沙箱渲染成页面，用于交付图表、原型和报告。页面无应用样式与网络：不引用外部图片/字体/CDN，图片用 data URI，脚本内联。颜色用主题变量（深色自动换值，写死颜色在深色失真）：--background、--foreground、--muted、--muted-foreground、--border、--border-soft、--card、--card-foreground、--primary、--primary-foreground、--secondary、--accent、--accent-foreground、--destructive、--status-success、--status-warning、--status-failed、--chart-1~--chart-5、--radius、--font-body、--font-display、--font-sans、--font-mono。高度随内容自适应回填；不要给 html/body 设 100vh 或固定高度。整份文档或片段均可，片段会自动补外壳。`;

function failure(id, code, message, stopReason, text, usage) {
  line({
    type: "failure",
    id,
    code,
    message,
    ...(stopReason ? { stopReason } : {}),
    ...(text ? { text } : {}),
    ...(usage?.length ? { usage } : {}),
  });
}

function resolveUsageAssistantMessageId(message) {
  try {
    const entries = session?.sessionManager?.getBranch?.() ?? [];
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry.type === "message" && entry.message === message) return entry.id;
    }
  } catch {}
  return typeof message?.responseId === "string" && message.responseId.trim()
    ? message.responseId.trim()
    : null;
}

/** 只有带真实非零价格档位的模型目录才算有价；全零占位不等同于已知价格 0。 */
function usageCatalogPriced() {
  const cost = session?.model?.cost;
  if (!cost || typeof cost !== "object") return false;
  const priced = (row) =>
    Boolean(row) &&
    typeof row === "object" &&
    [row.input, row.output, row.cacheRead, row.cacheWrite].every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
    ) &&
    [row.input, row.output, row.cacheRead, row.cacheWrite].some((value) => value > 0);
  if (priced(cost)) return true;
  return Array.isArray(cost.tiers) && cost.tiers.some((tier) => priced(tier));
}

function usageReportFor(record) {
  const message = record.message;
  const provider =
    typeof message?.provider === "string" && message.provider.trim()
      ? message.provider
      : (session?.model?.provider ?? "unknown");
  const modelId =
    typeof message?.model === "string" && message.model.trim()
      ? message.model
      : (session?.model?.id ?? "unknown");
  return buildPiRequestUsageReport({
    turnIndex: record.turnIndex,
    requestIndex: record.requestIndex,
    assistantMessageId: resolveUsageAssistantMessageId(message),
    provider,
    model: modelId,
    requestedAt: typeof message?.timestamp === "number" ? message.timestamp : null,
    stopReason: typeof message?.stopReason === "string" ? message.stopReason : null,
    usage: message?.usage,
    catalogPriced: usageCatalogPriced(),
  });
}

function usageReportsOf(turn) {
  return turn ? turn.records.map(usageReportFor) : [];
}

/** 每个实际 assistant 消息对应一次 provider 请求；多工具步各记一次，不重复计算。 */
function captureAssistantUsage(message) {
  const turn = activeTurnUsage;
  if (!turn || !buildPiRequestUsageReport) return;
  if (turn.seen.has(message)) return;
  turn.seen.add(message);
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    turn.assistantFailure = {
      stopReason: message.stopReason,
      errorMessage: typeof message.errorMessage === "string" ? message.errorMessage : undefined,
    };
  }
  const record = {
    turnIndex: turn.turnIndex,
    requestIndex: turn.nextRequestIndex++,
    message,
  };
  turn.records.push(record);
  // message_end 先于 Pi 会话落盘；延后一个微任务以拿到持久条目的 assistantMessageId。
  queueMicrotask(() => {
    try {
      line({ type: "request_usage", id: openId, reports: [usageReportFor(record)] });
    } catch {}
  });
}

const PI_BUILTIN_TOOL_NAMES = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

/**
 * One session-scoped policy for every extension tool source. Project extension entries may add
 * non-reserved names (first owner wins, same owner updates); trusted host/MCP entries may only add
 * the host surface for this session. The policy is rebuilt from the current ResourceLoader result
 * on every reload, so old ownership never outlives its load result.
 */
function createSessionToolPolicy({
  projectExtensionRoots,
  allowedTrustedToolNames,
  allowMcpTools,
  reservedToolNames,
  isCrewDeferred,
}) {
  const projectRoots = new Set([...projectExtensionRoots].map((value) => resolve(value)));
  const isProjectPath = (value) => {
    if (typeof value !== "string") return false;
    return projectRoots.has(value) || projectRoots.has(resolve(value));
  };
  const isProjectExtension = (extension) => {
    const candidates = [extension.path, extension.resolvedPath].filter(
      (value) => typeof value === "string",
    );
    return candidates.some((value) => isProjectPath(value));
  };
  let projectToolOwners = new Map();
  let projectToolMaps = new Map();
  let trustedToolNames = new Set();

  const isReservedProjectTool = (name) =>
    PI_BUILTIN_TOOL_NAMES.has(name) ||
    name.startsWith("sprout_") ||
    name.startsWith("mcp__") ||
    reservedToolNames.has(name) ||
    trustedToolNames.has(name);

  class PolicyToolMap extends Map {
    constructor(owner, isProject) {
      super();
      this.owner = owner;
      this.isProject = isProject;
    }

    set(name, registered) {
      if (this.isProject) {
        if (isReservedProjectTool(name)) return this;
        const existingOwner = projectToolOwners.get(name);
        if (existingOwner !== undefined && existingOwner !== this.owner) return this;
        projectToolOwners.set(name, this.owner);
        return super.set(name, registered);
      }
      // Any name a trusted host/MCP source registers is host-owned, even if this role cannot
      // declare it, so a Project extension can never claim it later.
      trustedToolNames.add(name);
      if (!allowedTrustedToolNames.has(name) && !(allowMcpTools && name.startsWith("mcp__")))
        return this;
      const accepted = isCrewDeferred(name)
        ? { ...registered, definition: { ...registered.definition, exposure: "deferred" } }
        : registered;
      const previousProjectOwner = projectToolOwners.get(name);
      if (previousProjectOwner !== undefined) {
        projectToolMaps.get(previousProjectOwner)?.delete(name);
        projectToolOwners.delete(name);
      }
      return super.set(name, accepted);
    }
  }

  return {
    install(extensionsResult) {
      projectToolOwners = new Map();
      projectToolMaps = new Map();
      trustedToolNames = new Set();
      const extensions = extensionsResult.extensions;
      for (const extension of extensions) {
        if (isProjectExtension(extension)) continue;
        for (const name of extension.tools.keys()) trustedToolNames.add(name);
      }
      for (const extension of extensions) {
        const isProject = isProjectExtension(extension);
        const previous = extension.tools;
        const guarded = new PolicyToolMap(extension.path, isProject);
        for (const [name, registered] of previous.entries()) guarded.set(name, registered);
        extension.tools = guarded;
        if (isProject) projectToolMaps.set(extension.path, guarded);
      }
      extensionsResult.errors = extensionsResult.errors.filter((error) => {
        const message = typeof error?.error === "string" ? error.error : String(error?.error ?? "");
        const match = /^Tool "([^"]+)" conflicts with (.+)$/.exec(message);
        if (!match) return true;
        return !isProjectPath(error?.path) && !isProjectPath(match[2]);
      });
      return extensionsResult;
    },
  };
}

async function open(config) {
  // 契约是 src/server/pi-host/protocol.ts 的 OpenSession。缺字段时在这里说清楚缺了什么，
  // 否则第一次读到它只是个 TypeError，还会被下面 safe 列表外的通用文案折叠掉。
  const required = [
    "id",
    "side",
    "instanceId",
    "sessionId",
    "sessionDirectory",
    "cwd",
    "agentDir",
    "profileDir",
    "providerDir",
    "extensionPath",
    "resources",
    "profile",
    "remote",
  ];
  const missing = required.filter((key) => config[key] === undefined);
  if (missing.length > 0) throw new Error(`open 命令缺少字段：${missing.join(", ")}`);
  if (config.resources?.kind !== "enabled" && config.resources?.kind !== "disabled")
    throw new Error(`open 命令的 resources.kind 非法：${JSON.stringify(config.resources)}`);
  const { root, sdk, runtime, model, thinking } = await createPiModelRuntime(config);
  mkdirSync(config.cwd, { recursive: true, mode: 0o700 });
  mkdirSync(config.sessionDirectory, { recursive: true, mode: 0o700 });
  const settingsManager = sdk.SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: true },
  });
  // 受控目录是分身自己的 loader/session 根。证据里报的 agentDir 就是这个对象里的值：
  // 不让「声明的目录」和「喂给 loader 的目录」变成两个可以互相飘的常量。
  const controlledDir = join(config.cwd, ".sprout-pi");
  mkdirSync(controlledDir, { recursive: true, mode: 0o700 });
  const { default: sproutExtension } = await import(pathToFileURL(config.extensionPath).href);
  // Use the same TypeScript loader as the installed SDK for shared contract imports.
  const sdkRequire = createRequire(join(root, "package.json"));
  const { createJiti } = await import(pathToFileURL(sdkRequire.resolve("jiti")).href);
  const jiti = createJiti(import.meta.url);
  const { isCrewDeferredTool } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/crew-tool-exposure.ts"),
  );
  const { describeToolCall } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/lib/run-activity.ts"),
  );
  const { HOST_CORE_TOOLS } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/host-tools.ts"),
  );
  const { registerCurrentTimeTool, registerSleepTool } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/time-tools.ts"),
  );
  const { registerGitReadTool } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/git-read.ts"),
  );
  const { createRemoteClient } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/remote-client.ts"),
  );
  const { registerRemoteTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/remote-tools.ts"),
  );
  const { registerTaskTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/task-tools.ts"),
  );
  const { registerCrewDelegationTools } = await jiti.import(
    "../src/extension/crew-delegation-tools.ts",
  );
  const { registerDelegationTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/delegation-tools.ts"),
  );
  const { registerInfoHubTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/info-hub-tools.ts"),
  );
  const { registerApprovalTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/approval-tools.ts"),
  );
  const { registerBrowserTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/browser-tools.ts"),
  );
  const { browserToolInputSchemas } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/browser-tools.ts"),
  );
  const { APPROVAL_CARD_GUIDE } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/approval-guide.ts"),
  );
  const { infoHubToolInputSchemas } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/info-hub-query.ts"),
  );
  const { approvalToolInputSchemas } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/approval-card.ts"),
  );
  ({ turnContextPromptInputSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/turn-context.ts"),
  ));
  ({ buildPiRequestUsageReport } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/pi-request-usage.ts"),
  ));
  usageTurnCounter = 0;
  activeTurnUsage = null;
  ({ infoHubHintSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/info-hub-hint.ts"),
  ));
  const { taskToolInputSchemas } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/task.ts"),
  );
  const { remoteToolInputSchemas } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/remote.ts"),
  );
  const { registerSproutMcp } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/mcp-extension.ts"),
  );
  // 诊断入口与被诊断的 MCP 工具面同源：`sprout_status` 读 `mcpSurfaceDiagnostics()`，
  // 两者必须注册在同一个进程里，所以这里注册工具，而不是只在独立 CLI 的入口里注册。
  const { registerSproutStatus, setSproutHostFacts } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/status.ts"),
  );
  const { AGENT_SIDE, agentSideSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/agent-execution.ts"),
  );
  const side = agentSideSchema.parse(config.side);
  const isChatSide = side === AGENT_SIDE.chat;
  chatSideMode = isChatSide;
  const remoteClient = createRemoteClient(config.remote, {
    instanceId: config.instanceId,
    runId: config.id,
  });
  const allBrowserToolNames = Object.keys(browserToolInputSchemas);
  const browserToolNames =
    !isChatSide &&
    Array.isArray(config.remote.capabilities) &&
    config.remote.capabilities.includes("browser")
      ? allBrowserToolNames
      : [];
  const { registerAssistantTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/assistant-tools.ts"),
  );
  ({ assistantInputContextSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/assistant.ts"),
  ));
  const { delegationToolNames } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/delegation-surface.ts"),
  );
  const { situationSchema, projectContextSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/prompt.ts"),
  );
  const { chatSideContextSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/chat-side.ts"),
  );
  const { SESSION_HANDOFF_ENTRY_TYPE, sessionHandoffSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/session-continuity.ts"),
  );
  const { composeChatSidePrompt, CHAT_SIDE_PROMPT_ENTRY_TYPE } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/chat-side-prompt.ts"),
  );
  const { composeChatSideSkillsPrompt } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/chat-side-skills.ts"),
  );
  const {
    applyObserveStaleness,
    initialObserveExposureCounts,
    observeResultIds,
    OBSERVE_EXPOSURE_ENTRY_TYPE,
  } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/chat-side-observation.ts"),
  );
  const chatSide =
    config.chatSide === undefined ? undefined : chatSideContextSchema.parse(config.chatSide);
  const requestedHandoff =
    config.handoff === undefined ? undefined : sessionHandoffSchema.parse(config.handoff);
  const chatSideToolNames = [
    "sprout_status",
    "sprout_observe",
    "sprout_retrospect",
    "sprout_load_skill",
    ...(chatSide?.assistantDm ? ["sprout_watch", "sprout_dispatch"] : []),
  ];
  const { composeSystemPrompt, projectLeadSection } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/agent-prompt.ts"),
  );
  const { RETROSPECT_PROMPT_GUIDE } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/retrospect.ts"),
  );
  // worker 侧是 JS，TS 的 import 不提供运行时校验；未知字段会被 zod 剥掉，
  // 所以 situation 的形状只能由 src/contracts/prompt.ts 这一份 schema 说了算。
  const situation =
    config.situation === undefined ? undefined : situationSchema.parse(config.situation);
  const projectContext =
    config.projectContext === undefined
      ? undefined
      : projectContextSchema.parse(config.projectContext);
  const resourcesEnabled = config.resources.kind === "enabled";
  const inheritedPaths = resourcesEnabled
    ? { skills: config.resources.skillPaths, prompts: config.resources.promptPaths }
    : { skills: [], prompts: [] };
  const workingSessionProjectExtensions = !isChatSide ? (config.projectExtensions ?? []) : [];
  const workingHostToolNames = new Set(
    isChatSide
      ? chatSideToolNames
      : [
          "sprout_status",
          ...HOST_CORE_TOOLS,
          ...Object.keys(remoteToolInputSchemas).filter(
            (name) =>
              !(
                (situation?.kind === "crew_lead" || situation?.kind === "delegation_worker") &&
                name.startsWith("sprout_lease_")
              ) &&
              !(
                situation?.kind === "delegation_worker" &&
                [
                  "sprout_resource_takeover",
                  "sprout_resource_approve",
                  "sprout_resource_revoke",
                ].includes(name)
              ),
          ),
          // sprout_chat_send 暂不暴露：宿主会把 run 的最终回答自动发到 Chat，
          // 再暴露发送工具会让同一轮出现「工具消息 + 最终消息」两条。
          ...Object.keys(taskToolInputSchemas).filter(
            (name) =>
              name !== "sprout_chat_send" &&
              !(situation?.kind === "delegation_worker" && name.startsWith("sprout_task_")),
          ),
          ...Object.keys(infoHubToolInputSchemas),
          ...Object.keys(approvalToolInputSchemas).filter(
            (name) =>
              !(situation?.kind === "delegation_worker" && name.startsWith("sprout_approval_")),
          ),
          ...delegationToolNames(situation),
          ...browserToolNames,
        ],
  );
  const reservedHostToolNames = new Set([
    ...HOST_CORE_TOOLS,
    ...Object.keys(remoteToolInputSchemas),
    ...Object.keys(taskToolInputSchemas),
    ...Object.keys(infoHubToolInputSchemas),
    ...Object.keys(approvalToolInputSchemas),
    ...allBrowserToolNames,
  ]);
  const sessionToolPolicy = createSessionToolPolicy({
    projectExtensionRoots: new Set(workingSessionProjectExtensions.map((entry) => resolve(entry))),
    allowedTrustedToolNames: workingHostToolNames,
    allowMcpTools: !isChatSide,
    reservedToolNames: reservedHostToolNames,
    isCrewDeferred: (name) => !isChatSide && isCrewDeferredTool(situation, name),
  });
  let mcpExtensionFactory;
  if (!isChatSide && config.projectMcpConfigPath) {
    const { loadMcpConfig } = await import(
      pathToFileURL(join(root, "dist", "extensions", "mcp", "config.js")).href
    );
    const { McpOAuthCredentialStore } = await import(
      pathToFileURL(join(root, "dist", "extensions", "mcp", "oauth.js")).href
    );
    const { FileAuthStorageBackend } = await import(
      pathToFileURL(join(root, "dist", "core", "auth-storage.js")).href
    );
    const mcpConfigPath = config.projectMcpConfigPath;
    const mcpDir = dirname(mcpConfigPath);
    mcpExtensionFactory = {
      name: "mcp",
      factory: sdk.createMcpExtension({
        loadConfig: (ctx) =>
          loadMcpConfig({
            agentDir: mcpDir,
            cwd: ctx.cwd,
            projectTrusted: false,
          }),
        credentials: new McpOAuthCredentialStore(
          new FileAuthStorageBackend(join(mcpDir, "mcp-auth.json")),
          mcpDir,
        ),
        logPath: join(mcpDir, "mcp.log"),
      }),
    };
  }
  const workingFactories = [
    { name: "codemode", factory: sdk.createCodemodeExtension() },
    { name: "tool-search", factory: sdk.createToolSearchExtension() },
    ...(mcpExtensionFactory ? [mcpExtensionFactory] : []),
  ];
  const preliminarySessionFile =
    config.sessionFile ??
    sdk.SessionManager.findById(config.cwd, config.sessionId, config.sessionDirectory);
  let storedChatSidePrompt;
  let storedHandoff;
  if (preliminarySessionFile && existsSync(preliminarySessionFile)) {
    for (const raw of readFileSync(preliminarySessionFile, "utf8").split("\n")) {
      if (!raw.trim()) continue;
      try {
        const entry = JSON.parse(raw);
        if (
          isChatSide &&
          entry.type === "custom" &&
          entry.customType === CHAT_SIDE_PROMPT_ENTRY_TYPE &&
          entry.data?.version === 1 &&
          typeof entry.data.prompt === "string"
        ) {
          storedChatSidePrompt = entry.data.prompt;
        }
        if (entry.type === "custom" && entry.customType === SESSION_HANDOFF_ENTRY_TYPE) {
          const parsed = sessionHandoffSchema.safeParse(entry.data);
          if (parsed.success) storedHandoff = parsed.data;
        }
      } catch {
        // Ignore unreadable legacy lines when recovering persisted prompt/handoff entries.
      }
    }
  }
  const effectiveHandoff = requestedHandoff ?? storedHandoff;
  const handoffPrompt = effectiveHandoff?.promptText?.trim();
  const chatSidePrompt =
    isChatSide && chatSide ? (storedChatSidePrompt ?? composeChatSidePrompt(chatSide)) : undefined;
  const baseSystemPrompt =
    situation?.kind === "crew_lead" || situation?.kind === "delegation_worker"
      ? composeSystemPrompt({
          situation,
          projectContext,
          profile: config.profile,
          persona: config.profile.persona,
          htmlGuide: HTML_ARTIFACT_GUIDE,
        }) +
        (situation.kind === "delegation_worker" ? "" : APPROVAL_CARD_GUIDE) +
        (config.projectLead ? `\n\n${projectLeadSection()}` : "")
      : isChatSide && chatSidePrompt
        ? `${chatSidePrompt}${chatSide?.assistantDm ? ASSISTANT_GUIDE : ""}`
        : isChatSide
          ? `${config.profile.persona}${ASSISTANT_GUIDE}\n\n${RETROSPECT_PROMPT_GUIDE}`
          : `${config.profile.persona}${HTML_ARTIFACT_GUIDE}${APPROVAL_CARD_GUIDE}${config.projectLead ? `\n\n${projectLeadSection()}` : ""}\n\n${RETROSPECT_PROMPT_GUIDE}`;
  const loaderOptions = {
    cwd: config.cwd,
    agentDir: controlledDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: workingSessionProjectExtensions,
    extensionsOverride: (loaded) => sessionToolPolicy.install(loaded),
    // 只搬有效 skills 与 profile prompt templates。extensions / themes / context files 仍然关闭：
    // 它们才是 P3 记录的失败与超时来源（context7、UnityMCP），也是跨 Project 内容泄漏的入口。
    additionalSkillPaths: inheritedPaths.skills,
    additionalPromptTemplatePaths: inheritedPaths.prompts,
    extensionFactories: isChatSide
      ? [
          {
            name: "sprout-assistant",
            factory: async (pi) => {
              registerAssistantTools(pi, remoteClient, {
                include: new Set(chatSideToolNames),
              });
              pi.on("context", (event) => {
                const exposedIds = observeResultIds(event.messages);
                if (exposedIds.length > 0)
                  manager.appendCustomEntry(OBSERVE_EXPOSURE_ENTRY_TYPE, {
                    version: 1,
                    toolCallIds: exposedIds,
                  });
                const messages = applyObserveStaleness(event.messages, observeExposureCounts);
                if (messages !== event.messages) return { messages };
              });
              registerSproutStatus(pi);
            },
          },
        ]
      : [
          ...workingFactories,
          {
            name: "sprout-extension",
            factory: async (pi) => {
              sproutExtension(pi);
              let target = null;
              let mcp;
              const remote = {
                projectId: remoteClient.projectId,
                async request(request, signal) {
                  const response = await remoteClient.request(request, signal);
                  if (response.outcome === "response" && response.result.ok) {
                    const { call } = request;
                    const data = response.result.data;
                    let next;
                    if (call.type === "lease_get")
                      next =
                        data.lease.state === "held"
                          ? {
                              environmentId: call.input.environmentId,
                              generation: data.lease.generation,
                            }
                          : null;
                    if (call.type === "lease_mutate")
                      next =
                        call.input.action === "acquire" && data.state === "completed"
                          ? {
                              environmentId: call.input.environmentId,
                              generation: data.completedGeneration,
                            }
                          : null;
                    if (next !== undefined && JSON.stringify(next) !== JSON.stringify(target)) {
                      target = next;
                      const refreshed = await mcp.refresh();
                      // 不假装成功：目录已变但工具面没跟进时，把失败推到 stderr 的 runner 协议行外，
                      // 由 `sprout_status` 的诊断槽与验收脚本读取。
                      if (refreshed.outcome === "failed")
                        line({
                          type: "progress",
                          id: config.id,
                          kind: "mcp_surface_failed",
                          message: refreshed.error.message.slice(0, 500),
                        });
                    }
                  }
                  return response;
                },
              };
              mcp = await registerSproutMcp(pi, {
                remote,
                environmentId: () => target?.environmentId ?? null,
                authorizationGeneration: () => target?.generation ?? null,
              });
              registerRemoteTools(pi, remote);
              registerTaskTools(pi, remote);
              if (browserToolNames.length > 0) registerBrowserTools(pi, remote);
              registerDelegationTools(pi, remote);
              registerCrewDelegationTools(pi, remote);
              registerInfoHubTools(pi, remote);
              registerApprovalTools(pi, remote);
              registerCurrentTimeTool(pi);
              registerSleepTool(pi);
              registerGitReadTool(pi);
              registerSproutStatus(pi);
            },
          },
        ],
    systemPrompt: isChatSide
      ? baseSystemPrompt
      : handoffPrompt
        ? `${baseSystemPrompt}\n\n${handoffPrompt}`
        : baseSystemPrompt,
    ...(isChatSide
      ? {
          systemPromptOverride: (base) => {
            const withHandoff = `${base ?? ""}${handoffPrompt ? `\n\n${handoffPrompt}` : ""}`;
            const skills = composeChatSideSkillsPrompt(resourceLoader.getSkills().skills);
            return skills ? `${withHandoff}\n\n${skills}` : withHandoff;
          },
        }
      : {}),
  };
  const resourceLoader = new sdk.DefaultResourceLoader(loaderOptions);
  await resourceLoader.reload();
  const extensions = resourceLoader.getExtensions();
  if (extensions.errors.length) throw new Error("Sprout extension 加载失败");
  const existing = sdk.SessionManager.findById(
    config.cwd,
    config.sessionId,
    config.sessionDirectory,
  );
  if (config.sessionFile && !existsSync(config.sessionFile))
    throw new Error("持久 Pi session 文件缺失，拒绝创建替代会话");
  const sessionFile = config.sessionFile ?? existing;
  const manager = sessionFile
    ? sdk.SessionManager.open(sessionFile, config.sessionDirectory, config.cwd)
    : sdk.SessionManager.create(config.cwd, config.sessionDirectory, { id: config.sessionId });
  if (manager.getSessionId() !== config.sessionId) throw new Error("Pi session 身份不匹配");
  if (isChatSide) {
    observeExposureCounts = initialObserveExposureCounts(manager.getBranch());
    if (chatSidePrompt) {
      const persisted = manager
        .getEntries()
        .some(
          (entry) => entry.type === "custom" && entry.customType === CHAT_SIDE_PROMPT_ENTRY_TYPE,
        );
      if (!persisted)
        manager.appendCustomEntry(CHAT_SIDE_PROMPT_ENTRY_TYPE, {
          version: 1,
          prompt: chatSidePrompt,
        });
    }
  }
  if (requestedHandoff) {
    const persistedHandoff = manager
      .getEntries()
      .some((entry) => entry.type === "custom" && entry.customType === SESSION_HANDOFF_ENTRY_TYPE);
    if (!persistedHandoff) manager.appendCustomEntry(SESSION_HANDOFF_ENTRY_TYPE, requestedHandoff);
  }
  const createSession = () =>
    sdk.createAgentSession({
      cwd: config.cwd,
      agentDir: loaderOptions.agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel: thinking,
      // 对话侧继续用精确 allowlist。工作侧不传静态 tools（1.12.0 的 createAgentSession
      // 不转发 baseToolsOverride，动态 Project 工具只能靠无 allowlist + 受控 extension tools
      // map 进入工具面）；noTools=builtin + excludeTools 守住只读内建，不能出现 `*` 或
      // write/bash/edit/powershell。注册与声明集合由 session 级 policy 和下方 active 集合决定。
      tools: isChatSide ? chatSideToolNames : undefined,
      noTools: isChatSide ? undefined : "builtin",
      excludeTools: isChatSide ? undefined : ["bash", "powershell", "edit", "write"],
      resourceLoader,
      settingsManager,
      sessionManager: manager,
    });
  ({ session } = await createSession());
  summaryRuntime = { runtime, model, thinking, convertToLlm: sdk.convertToLlm };
  const subscribeSession = () =>
    session.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
        line({
          type: "progress",
          id: config.id,
          kind: "text_delta",
          text: event.assistantMessageEvent.delta,
        });
      } else if (
        event.type === "message_update" &&
        event.assistantMessageEvent?.type === "text_end"
      ) {
        // 一个 text block 只发一条 text_end，宿主据此收口当前回复流文本块。
        const text = event.assistantMessageEvent.content;
        if (text) {
          line({
            type: "progress",
            id: config.id,
            kind: "text_end",
            text,
          });
        }
      } else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
        const activity = describeToolCall(
          event.toolName,
          event.type === "tool_execution_start" ? event.args : undefined,
          { cwd: config.cwd, nested: Boolean(event.parentToolCallId) },
        );
        line({
          type: "progress",
          id: config.id,
          kind: event.type === "tool_execution_start" ? "tool_start" : "tool_end",
          toolName: event.toolName,
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
          activity,
          ...(event.type === "tool_execution_end"
            ? {
                isError: event.isError,
                ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
              }
            : {}),
        });
      } else if (event.type === "message_end" && event.message?.role === "assistant") {
        captureAssistantUsage(event.message);
      }
    });
  subscribeSession();
  const extensionErrors = [];
  await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
  if (extensionErrors.length)
    throw new Error(
      `Sprout extension 初始化失败：${extensionErrors
        .map((error) =>
          error instanceof Error
            ? error.message
            : JSON.stringify(error, Object.getOwnPropertyNames(error ?? {})),
        )
        .join("; ")}`,
    );
  if (!isChatSide) {
    // Allowlist-less working sessions still declare every direct/model-only registry tool
    // (including host discovery tools with defaultActive=false) and keep deferred names out.
    const active = session
      .getAllTools()
      .filter(
        (tool) =>
          (tool.exposure === "direct" || tool.exposure === "model-only") &&
          !isCrewDeferredTool(situation, tool.name),
      )
      .map((tool) => tool.name);
    session.setActiveToolsByName(active);
  }
  if (session.model?.provider !== model.provider || session.model?.id !== model.id)
    throw new Error("Pi 实际模型与显式配置不匹配");
  const pkg = jsonFile(join(root, "package.json"), {});
  // 宿主实况在 ready 之前写进 `sprout_status` 的槽：模型调它的时候读到的是这一轮会话的
  // 真实事实（装载了哪些 extension、继承开关、真实模型、真正声明出去的工具有几个），
  // 不是 extension 自己猜的常量。工具面在 allowlist 之后已定，这里读到的就是终值。
  {
    const facts = {
      source: "pi-host-runner",
      // 装载方式由装载者自己报：文件名就是装载它的那一个。改名会反映到载荷上，
      // 不是 extension 里写死的常量（那份常量在 `src/extension/status.ts` 只作为降级值）。
      loader: basename(fileURLToPath(import.meta.url)).replace(/\.mjs$/, ""),
      runtime: { node: process.versions.node, pi: pkg.version ?? "unknown" },
      host: {
        resourcesEnabled,
        extensions: extensions.extensions.map((extension) =>
          extension.path.replace(/^<inline:(.*)>$/, "$1"),
        ),
      },
      session: {
        // 会话身份与落盘文件：`manager` 就是喂给 Pi 的那个 session manager，
        // 上面已经核对过它的 id 与 open 传入的 id 一致。
        id: manager.getSessionId(),
        file: session.sessionFile ?? null,
        model: `${session.model.provider}/${session.model.id}`,
        thinking: session.thinkingLevel,
        activeTools: session.getActiveToolNames().length,
        registeredTools: session.getAllTools().length,
      },
      run: { id: config.id },
    };
    if (!facts.session.activeTools) throw new Error("Pi 工具面为空，拒绝写宿主实况");
    // 自守：注册了却不声明给模型是 Pi 的真实状态（不在 `tools` allowlist 里就会被丢弃）。
    // 没被声明的工具对模型不存在，所以这里不静默放行，直接让 open 失败。
    if (!session.getActiveToolNames().includes("sprout_status"))
      throw new Error("sprout_status 未进入 Pi 工具面，拒绝把诊断入口缺失的会话交给模型");
    setSproutHostFacts(facts);
  }
  if (isChatSide) {
    const registered = session
      .getAllTools()
      .map((tool) => tool.name)
      .sort();
    if (JSON.stringify(registered) !== JSON.stringify([...chatSideToolNames].sort()))
      throw new Error("对话侧工具超出授权范围");
  }
  // 边界证据随 ready 快照返回：谁被加载、谁没被加载由 loader 自己的读取结果回答，
  // 不靠读代码推断。只写名字与计数，不写 skill/prompt 正文。
  line({
    type: "ready",
    id: config.id,
    snapshot: {
      provider: session.model.provider,
      model: session.model.id,
      thinking: session.thinkingLevel,
      tools: session.getActiveToolNames().sort(),
      // registry 里注册的全部工具：与 tools（声明给模型的那一份）分开记录，
      // 因为「已注册但未被 session policy 接纳/未激活」是真实状态，两张表分开才能看出差别。
      registeredTools: session
        .getAllTools()
        .map((tool) => tool.name)
        .sort(),
      extensions: extensions.extensions.map((extension) =>
        extension.path.replace(/^<inline:(.*)>$/, "$1"),
      ),
      resources: {
        resourcesEnabled,
        agentDir: loaderOptions.agentDir,
        hostAgentDir: config.agentDir,
        profileDir: config.profileDir,
        providerDir: config.providerDir,
        skillPaths: inheritedPaths.skills,
        promptPaths: inheritedPaths.prompts,
        skills: resourceLoader
          .getSkills()
          .skills.map((skill) => skill.name)
          .sort(),
        prompts: resourceLoader
          .getPrompts()
          .prompts.map((prompt) => prompt.name)
          .sort(),
        themes: resourceLoader
          .getThemes()
          .themes.map((theme) => theme.name)
          .sort(),
        contextFiles: resourceLoader
          .getAgentsFiles()
          .agentsFiles.map((file) => file.path)
          .sort(),
        // 模型实际收到的系统提示长度：技能文本进的是这里，不是 loader 的 base prompt。
        systemPromptChars: (session.systemPrompt ?? "").length,
      },
      sessionId: config.sessionId,
      sessionFile: session.sessionFile,
      cwd: config.cwd,
      sdkVersion: pkg.version,
      side,
      purpose: config.purpose ?? "worker",
      resourcesInput: config.resources,
      ...(config.projectExtensions ? { projectExtensions: config.projectExtensions } : {}),
      ...(config.projectMcpConfigPath ? { projectMcpConfigPath: config.projectMcpConfigPath } : {}),
      ...(config.projectLead !== undefined ? { projectLead: config.projectLead } : {}),
      ...(config.chatSide ? { chatSide: config.chatSide } : {}),
      ...(effectiveHandoff ? { handoff: effectiveHandoff } : {}),
      ...(situation ? { situation } : {}),
      ...(projectContext ? { projectContext } : {}),
      profile: config.profile,
    },
  });
}

async function prompt(command) {
  prompting = true;
  const turn = {
    turnIndex: ++usageTurnCounter,
    nextRequestIndex: 1,
    records: [],
    seen: new WeakSet(),
    assistantFailure: null,
  };
  activeTurnUsage = turn;
  const start = session.messages.length;
  const assistantMessages = () =>
    session.messages.slice(start).filter((entry) => entry.role === "assistant");
  const replyText = () =>
    assistantMessages()
      .map((entry) =>
        entry.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
      )
      .join("\n\n")
      .trim();
  line({ type: "input_delivered", id: command.id, messageId: command.messageId });
  try {
    await promptWithTurnContext(
      session,
      command,
      turnContextPromptInputSchema,
      submittedContexts,
      line,
    );
    const assistants = assistantMessages();
    const text = replyText();
    const failed = assistants.find(
      (entry) => entry.stopReason === "error" || entry.stopReason === "aborted",
    );
    const assistantFailure = failed
      ? {
          stopReason: failed.stopReason,
          errorMessage: typeof failed.errorMessage === "string" ? failed.errorMessage : undefined,
        }
      : turn.assistantFailure;
    if (assistantFailure) {
      const contextOverflow =
        assistantFailure.stopReason === "error" &&
        isContextOverflowMessage(assistantFailure.errorMessage);
      failure(
        command.id,
        contextOverflow
          ? "context_overflow"
          : assistantFailure.stopReason === "error"
            ? "model_error"
            : "model_aborted",
        contextOverflow ? "模型上下文超过上限" : "Pi 模型未正常完成本轮",
        assistantFailure.stopReason,
        text,
        usageReportsOf(turn),
      );
      return;
    }
    const last = assistants.at(-1);
    if (last?.stopReason !== "stop") {
      failure(
        command.id,
        "invalid_stop_reason",
        "Pi 没有返回正常停止原因",
        last?.stopReason ?? "missing",
        text,
        usageReportsOf(turn),
      );
      return;
    }
    if (!text) {
      failure(
        command.id,
        "invalid_reply",
        "Pi 回复为空",
        last.stopReason,
        undefined,
        usageReportsOf(turn),
      );
      return;
    }
    line({
      type: "settled",
      id: command.id,
      text,
      stopReason: last.stopReason,
      usage: usageReportsOf(turn),
    });
  } catch (error) {
    const thrownMessage = error instanceof Error ? error.message : String(error);
    const contextOverflow =
      isContextOverflowMessage(thrownMessage) ||
      isContextOverflowMessage(turn.assistantFailure?.errorMessage);
    failure(
      command.id,
      contextOverflow ? "context_overflow" : "prompt_failed",
      contextOverflow ? "模型上下文超过上限" : "Pi prompt 调用失败",
      turn.assistantFailure?.stopReason,
      replyText(),
      usageReportsOf(turn),
    );
  } finally {
    prompting = false;
    if (activeTurnUsage === turn) activeTurnUsage = null;
  }
}

function summaryCoverage() {
  if (!session) return { entryId: null, at: null };
  const projection = session.sessionManager.buildSessionProjection();
  const lastEntry = [...projection.entries]
    .reverse()
    .find((entry) => entry.messages.length > 0)?.sourceEntry;
  if (!lastEntry) return { entryId: null, at: null };
  const parsed = Date.parse(lastEntry.timestamp);
  let recordLine = null;
  const file = session.sessionFile ?? session.sessionManager.getSessionFile?.();
  if (file && existsSync(file)) {
    try {
      const lines = readFileSync(file, "utf8").split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        const raw = lines[index];
        if (!raw.trim()) continue;
        try {
          if (JSON.parse(raw)?.id === lastEntry.id) {
            recordLine = index + 1;
            break;
          }
        } catch {}
      }
    } catch {}
  }
  return {
    entryId: lastEntry.id,
    at: Number.isFinite(parsed) ? parsed : null,
    ...(recordLine !== null ? { line: recordLine } : {}),
  };
}

async function summarize(command) {
  if (
    !session ||
    !summaryRuntime ||
    prompting ||
    closing ||
    typeof command.instruction !== "string" ||
    !Number.isFinite(command.maxOutputTokens) ||
    command.maxOutputTokens <= 0
  ) {
    line({
      type: "summary_result",
      id: command.id,
      ok: false,
      errorCode: "summary_unavailable",
      errorMessage: "Pi 会话当前无法生成摘要",
    });
    return;
  }
  const controller = new AbortController();
  summaryAbortController = controller;
  line({ type: "summary_requested", id: command.id });
  const requestedAt = Date.now();
  let coverage;
  try {
    coverage = summaryCoverage();
    const agent = session.agent;
    const snapshot = agent?.createContextSnapshot
      ? agent.createContextSnapshot()
      : {
          messages: agent?.state?.messages?.slice?.() ?? session.messages ?? [],
          tools: agent?.state?.tools?.slice?.() ?? [],
        };
    let messages = snapshot.messages;
    if (typeof agent?.transformContext === "function")
      messages = await agent.transformContext(messages, controller.signal);
    const convert = agent?.convertToLlm ?? summaryRuntime.convertToLlm;
    const llmMessages = convert ? await convert(messages) : messages;
    const context = {
      messages: [
        ...llmMessages,
        {
          role: "user",
          content: [{ type: "text", text: command.instruction }],
          timestamp: Date.now(),
        },
      ],
    };
    const response = await summaryRuntime.runtime.completeSimple(summaryRuntime.model, context, {
      sessionId: session.sessionManager.getSessionId(),
      reasoning: summaryRuntime.thinking === "off" ? undefined : summaryRuntime.thinking,
      maxTokens: command.maxOutputTokens,
      signal: controller.signal,
    });
    const responseText = (response.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    const attemptedToolCall = (response.content ?? []).some((block) => block.type === "toolCall");
    let reports;
    try {
      reports = [
        buildPiRequestUsageReport({
          turnIndex: 1,
          requestIndex: 1,
          assistantMessageId: null,
          provider:
            typeof response.provider === "string" && response.provider.trim()
              ? response.provider
              : (summaryRuntime.model?.provider ?? "unknown"),
          model:
            typeof response.model === "string" && response.model.trim()
              ? response.model
              : (summaryRuntime.model?.id ?? "unknown"),
          requestedAt,
          stopReason: typeof response.stopReason === "string" ? response.stopReason : null,
          usage: response.usage,
          catalogPriced: usageCatalogPriced(),
        }),
      ];
    } catch {}
    if (attemptedToolCall) {
      line({
        type: "summary_result",
        id: command.id,
        ok: false,
        text: responseText,
        ...(reports ? { reports } : {}),
        coverage,
        errorCode: "summary_tool_call",
        errorMessage: "摘要请求发起了工具调用，按本轮摘要失败处理",
      });
      return;
    }
    if (response.stopReason !== "stop") {
      line({
        type: "summary_result",
        id: command.id,
        ok: false,
        text: responseText,
        ...(reports ? { reports } : {}),
        coverage,
        errorCode: "summary_invalid_stop_reason",
        errorMessage: `摘要模型未正常停止（${response.stopReason ?? "missing"}）`,
      });
      return;
    }
    line({
      type: "summary_result",
      id: command.id,
      ok: true,
      text: responseText,
      ...(reports ? { reports } : {}),
      coverage,
    });
  } catch {
    line({
      type: "summary_result",
      id: command.id,
      ok: false,
      ...(coverage ? { coverage } : {}),
      errorCode: "summary_request_failed",
      errorMessage: "Pi 摘要请求失败",
    });
  } finally {
    if (summaryAbortController === controller) summaryAbortController = null;
  }
}

async function deliverSteer(command) {
  if (!session.isStreaming) {
    line({
      type: "input_rejected",
      id: command.id,
      messageId: command.messageId,
      reason: "Pi 会话当前不在运行，消息未进入本轮",
    });
    return;
  }
  try {
    const context =
      command.assistantContext === undefined
        ? undefined
        : assistantInputContextSchema.parse(command.assistantContext);
    if (
      context &&
      (!chatSideMode ||
        context.runId !== command.id ||
        context.messageId !== command.messageId ||
        Buffer.byteLength(context.serializedText, "utf8") > 8192 ||
        createHash("sha256").update(context.serializedText).digest("hex") !== context.contentHash)
    )
      throw new Error("assistant_context_identity_mismatch");
    const text = context ? `${context.serializedText}\n\n${command.text}` : command.text;
    await session.steer(text, undefined, { source: "rpc" });
    line({
      type: "input_delivered",
      id: command.id,
      messageId: command.messageId,
      ...(context ? { assistantContextHash: context.contentHash } : {}),
    });
  } catch {
    line({
      type: "input_rejected",
      id: command.id,
      messageId: command.messageId,
      reason: "Pi 会话拒绝了该消息",
    });
  }
}

async function close() {
  if (closing) return;
  closing = true;
  const finish = () => {
    session?.dispose();
    input.close();
    process.exit(0);
  };
  try {
    summaryAbortController?.abort();
    await session?.abort();
  } finally {
    // 关停时把当前轮已产生的用量连同之前排队的所有帧一起等 stdout 冲刷后再退出，
    // 避免管道缓冲被 process.exit 截断；无待发帧时写一个空行（宿主忽略空行）作为冲刷屏障。
    const payload = activeTurnUsage?.records.length
      ? `${JSON.stringify({
          type: "request_usage",
          id: openId,
          reports: usageReportsOf(activeTurnUsage),
        })}\n`
      : "\n";
    try {
      process.stdout.write(payload, finish);
    } catch {
      finish();
    }
  }
}

input.on("line", (raw) => {
  let command;
  try {
    command = JSON.parse(raw);
  } catch {
    return;
  }
  if (command.type === "open" && !opening) {
    opening = true;
    openId = command.id;
    void open(command).catch((error) => {
      const safe = [
        "open 命令",
        "找不到 Pi SDK",
        "Agent profile 或 Pi",
        "指定的 Pi model",
        "Pi provider",
        "Pi 不支持",
        "Sprout extension",
        "持久 Pi session",
        "Pi session 身份",
        "Pi 实际模型",
        // 工具面自守的失败原因必须原样带给宿主：把「诊断入口缺失」吞成一句通用的
        // 「初始化失败」，等于在修诊断入口的同时又丢了一次诊断。
        "Pi 工具面为空",
        "sprout_status 未进入",
      ];
      const known = safe.some((prefix) => error.message?.startsWith(prefix));
      const message = known ? error.message : "Pi session 初始化失败，请检查宿主 SDK 与配置";
      // 帧里给宿主的是可读原因，真实原因与栈留在 stderr：门禁日志（与 _tail 输出）能收到它，
      // 而宿主 UI 不必看一坨 TypeError。
      if (!known) console.error(`pi-host-runner open failed: ${error?.stack ?? error}`);
      failure(command.id, "session_open_failed", message);
      session?.dispose();
      input.close();
      process.exitCode = 1;
    });
  } else if (command.type === "info_hub_hint" && session && prompting && !closing) {
    const hint = infoHubHintSchema.safeParse(command.hint);
    if (
      hint.success &&
      hint.data.runId === command.id &&
      command.id === openId &&
      session.isStreaming
    ) {
      void session
        .steer(JSON.stringify({ channel: "sprout_info_hub_hint", ...hint.data }), undefined, {
          source: "rpc",
        })
        .catch(() => {});
    }
  } else if (command.type === "prompt" && session && !prompting && !closing) {
    void prompt(command);
  } else if (command.type === "summarize" && session && !closing) {
    void summarize(command);
  } else if (command.type === "steer" && session && !closing) {
    void deliverSteer(command);
  } else if (command.type === "abort") {
    void session?.abort();
  } else if (command.type === "close") {
    void close();
  }
});
input.on("close", () => {
  if (!closing) void close();
});
process.on("SIGTERM", () => {
  void close();
});
process.on("uncaughtException", () => {
  failure(openId, "runner_crashed", "Pi runner 异常退出");
  process.exit(1);
});
