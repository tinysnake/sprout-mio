import { createHash, randomUUID } from "node:crypto";
import { promptWithTurnContext } from "./pi-host-turn-context.mjs";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createPiModelRuntime } from "./pi-model-runtime.mjs";
import { jsonFile } from "./pi-host-skills.mjs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

let memoryConfigDir;
function clearMemoryEnvironment() {
  for (const name of Object.keys(process.env))
    if (name.startsWith("HINDSIGHT_")) delete process.env[name];
}
function cleanupMemory() {
  clearMemoryEnvironment();
  if (memoryConfigDir) rmSync(memoryConfigDir, { recursive: true, force: true });
  memoryConfigDir = undefined;
}
clearMemoryEnvironment();
process.once("exit", () => {
  releaseBrainSessionLock();
  cleanupMemory();
});

const input = createInterface({ input: process.stdin });
const line = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
let session;
let opening = false;
let prompting = false;
let closing = false;
let openId = "unknown";
let turnContextPromptInputSchema;
let assistantInputContextSchema;
let assistantMode = false;
let brainMode = false;
let brainHistorySeeded = false;
let infoHubHintSchema;
let sessionLockPath;
let usageReceiptCounter = 0;
const submittedContexts = new Set();
const queuedBrainSteerMessageIds = new Set();
const consumedBrainSteerMessageIds = new Set();
const steerMarkerPattern = /\[brain_steer:([A-Za-z0-9_-]+)\]/g;

function steerMarkerIds(value) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value ?? "");
  const found = new Set();
  for (const match of serialized.matchAll(steerMarkerPattern)) found.add(match[1]);
  return [...found];
}

function processStartIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19] ? `linux:${rest[19]}` : null;
  } catch {
    // 非 Linux 或进程不存在。
  }
  try {
    const started = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 1000,
    }).trim();
    return started ? `ps:${started}` : null;
  } catch {
    return null;
  }
}

function lockOwnerAlive(owner) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error?.code !== "EPERM") return false;
  }
  const current = processStartIdentity(owner.pid);
  if (owner.startIdentity && current) return owner.startIdentity === current;
  return true;
}

async function acquireBrainSessionLock(sessionDirectory, sessionId) {
  mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 });
  const lockPath = join(sessionDirectory, `.brain-session-${sessionId}.lock`);
  const token = randomUUID();
  const startIdentity = processStartIdentity(process.pid);
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startIdentity, token, sessionId }),
        );
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      sessionLockPath = lockPath;
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    let owner = null;
    try {
      owner = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch {
      owner = null;
    }
    if (lockOwnerAlive(owner)) {
      if (Date.now() >= deadline)
        throw new Error("持久 Pi session 正被另一个 runner 占用，拒绝并发写入");
      await new Promise((done) => setTimeout(done, 25));
      continue;
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // 另一个等待者已清理。
    }
  }
}

function releaseBrainSessionLock() {
  if (!sessionLockPath) return;
  const lockPath = sessionLockPath;
  sessionLockPath = undefined;
  try {
    const owner = JSON.parse(readFileSync(lockPath, "utf8"));
    if (owner?.pid !== process.pid) return;
    unlinkSync(lockPath);
  } catch {
    // 已被清理。
  }
}

function persistBrainSessionSnapshot(manager, sessionFile) {
  const header = manager.getHeader();
  const entries = manager.getEntries();
  if (!header || typeof header !== "object") throw new Error("持久 Pi session 缺少 header");
  const body = `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const temp = `${sessionFile}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, sessionFile);
  // SessionManager 后续 append 使用 appendFileSync；只有真实转换后才允许。
  manager.flushed = true;
}

function verifyBrainSessionFile(sessionFile, sessionId, history, historySeeded) {
  if (!existsSync(sessionFile)) throw new Error("持久 Pi session 文件缺失，seed/历史未落盘");
  const raw = readFileSync(sessionFile, "utf8");
  const lines = raw.split("\n").filter((line) => line.trim());
  if (lines.length === 0) throw new Error("持久 Pi session 文件为空");
  const header = JSON.parse(lines[0]);
  if (header.id !== sessionId) throw new Error("Pi session 身份不匹配");
  const customIds = new Set();
  let seedSeen = false;
  for (let index = 1; index < lines.length; index += 1) {
    const entry = JSON.parse(lines[index]);
    if (entry.type === "custom_message" && entry.customType === "sprout_brain_history") {
      if (typeof entry.details?.messageId === "string") customIds.add(entry.details.messageId);
    }
    if (entry.type === "custom_entry" && entry.customType === "sprout_brain_seed") seedSeen = true;
  }
  if (historySeeded && !seedSeen) throw new Error("持久 Pi session 缺少 seed 标记");
  for (const item of history?.entries ?? []) {
    if (!customIds.has(item.messageId))
      throw new Error(`持久 Pi session 缺少公开历史 ${item.messageId}`);
  }
  return { seedSeen, customIds };
}

/** 个人助理的表达约定，只有 assistant 职责挂。 */
const ASSISTANT_GUIDE = `
面向 Human 的表达简短自然：先说结论、进展或待决定。用名称，不罗列内部 ID、工具响应字段或活动日志，不重复提案或转发原始数据。确实需要排查时再提供细节。提案 body 只写具体工作要求，不附传话背景、成员 ID。区分已提交/处理中/已回复/结果未经验证，不把运行结束当业务成功。

你是这个助理 DM 中唯一对用户发言的人。大脑是你的异步后台 subagent，只产出结果给你，不会直接给用户发消息；只有你的正常公开回复进入对话。不要暴露私有推理、内部工具调用或后台过程，用第一人称自然转述结论，而不是把大脑输出生硬贴出或声称“大脑说”。

每条 Human 消息都由你先正常处理：能直接回答就直接回答；需要耗时调研、整理或独立后台工作，可用 sprout_assistant_brain 的 dispatch 把明确任务交给大脑（异步，不阻塞你回应）。用户明确要求用大脑/后台处理时照做；意图不确定时直接回答或简短澄清，不要盲目派发。频道、关注摘要、提案通知、自动化和 Project Lead 执行不会自动触发大脑，按原职责处理。

同一 DM 同时只跑一个大脑任务。忙碌时你决定：自己回答、用 steer 给当前任务补充/纠正（插话）、用 dispatch 排队新任务（不会取代当前任务），或用 cancel 取消当前任务（取消当前活跃任务不会动排队项，排队项可用 taskId 单独取消）。用户说取消/停止当前任务时用 cancel；取消静默生效，不要向用户编造失败消息或旧任务结果。没有自动取代。

大脑完成或最终失败时，你会收到一条内部唤醒通知（不是 Human 消息，也不是成品）。先用 sprout_assistant_brain 的 status 查看与当前对话相关的结果：用 claim(mode="deliver") 为当前 run 预留仍适用的结果，再自然简短转述或总结给用户；只有你的正常公开 assistant 回复成功落库时系统才自动提交投递确认，失败、崩溃或未公开都不会确认，结果仍可重投。claim(mode="deliver") 领取成功（claimed=true）后不要用 acknowledge 提前结束；acknowledge 只是对当前 run 已领取结果的幂等检查，不会在公开回复前确认投递。短结果可忠实转述，长结果提炼关键结论。claim(mode="summarize") 只用于明确过期的结果：仅总结、保留 pending，不计作投递。若 status 标明结果已落后（stale：之后已有新 Human 消息或新任务），不要把它当最新回答压过新消息：用 claim(mode="summarize") 仅总结并保留结果，或用 supersede 作废旧且未交付的 pending 结果，必要时重新 dispatch。不要重复投递同一结果，不要丢弃仍需后续的结果，也不要把过期结果说成新结论。失败结果没有结论：明确告诉用户这次没拿到结果及已知原因，不要假装成功或编造内容。

大脑提出澄清问题（question）时，由你把它需要的信息用自然问题公开转达给用户并用 claim 预留；同样只有公开回复落库后才算把问题呈现给用户，未公开的 pending 问题不能回答。用户真实公开回复后，把回复通过 dispatch 带 replyToResultId（status 的 waitingQuestions 给出）继续同一个大脑会话，不要重新开一个脑。只有用户可见的你的公开回复才算对用户发言。`;

/** 大脑后台工作的固定背景指令；任务细节只放在每轮输入尾部，不污染这段前缀。 */
const BRAIN_GUIDE = `

你是这个助理的大脑，在后台持续工作并把成品交给前台助理；你不是直接面向 Human 的前台，不要假设用户能看到这里的中间过程或工具返回。只把真实、可核实的事实与自己的推断分开；缺少必要信息时用 question 请求 Human 补充。需要 Human 确认的工作仍通过 sprout_assistant_propose 提交待确认提案，不能直接向频道发消息；权限和 Human 确认规则不因后台身份改变。完成后调用 sprout_brain_submit 提交最终结果：给前台的成品用 kind="message"，确需人类补充时用 kind="question"。不要用普通聊天回复代替结构化提交。`;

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
    ...(usage ? { usage } : {}),
  });
}

function brainUsage(entries) {
  const number = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);
  let found = false;
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
  for (const entry of entries) {
    const usage = entry?.usage;
    if (!usage || typeof usage !== "object") continue;
    found = true;
    const inputTokens = number(usage.input ?? usage.inputTokens);
    const outputTokens = number(usage.output ?? usage.outputTokens);
    const cacheReadTokens = number(usage.cacheRead ?? usage.cacheReadTokens);
    const cacheWriteTokens = number(usage.cacheWrite ?? usage.cacheWriteTokens);
    total.inputTokens += inputTokens;
    total.outputTokens += outputTokens;
    total.cacheReadTokens += cacheReadTokens;
    total.cacheWriteTokens += cacheWriteTokens;
    total.totalTokens += number(
      usage.totalTokens ?? usage.total ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    );
  }
  return found ? total : undefined;
}

async function open(config) {
  // 契约是 src/server/pi-host/protocol.ts 的 OpenSession。缺字段时在这里说清楚缺了什么，
  // 否则第一次读到它只是个 TypeError，还会被下面 safe 列表外的通用文案折叠掉。
  const required = [
    "id",
    "instanceId",
    "sessionId",
    "sessionDirectory",
    "cwd",
    "agentDir",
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
    // 大脑持久会话必须 append-only；压缩会重写旧历史，超出 M2 契约。
    compaction: { enabled: !(config.purpose === "assistant" && config.brain === true) },
  });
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
  const { resolveWebAccessExtension, hostToolNames } = await jiti.import(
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
  const assistant = config.purpose === "assistant";
  assistantMode = assistant;
  brainMode = assistant && config.brain === true;
  brainHistorySeeded = false;
  queuedBrainSteerMessageIds.clear();
  consumedBrainSteerMessageIds.clear();
  const remoteClient = createRemoteClient(config.remote, {
    instanceId: config.instanceId,
    runId: config.id,
  });
  const { registerAssistantTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/assistant-tools.ts"),
  );
  const { registerBrainTools } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/brain-tools.ts"),
  );
  const { ASSISTANT_BRAIN_SUBMIT_TOOL } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/assistant-brain.ts"),
  );
  const { ASSISTANT_TOOL_SPEC } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/assistant.ts"),
  );
  const { ASSISTANT_BRAIN_CONTROL_TOOL_SPEC } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/assistant-brain.ts"),
  );
  const foregroundAssistantToolNames = Object.keys({
    ...ASSISTANT_TOOL_SPEC,
    ...ASSISTANT_BRAIN_CONTROL_TOOL_SPEC,
  });
  ({ assistantInputContextSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/assistant.ts"),
  ));
  const { MEMORY_TOOL_NAMES, filterMemorySkillPaths, memoryExtensionConfig } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/memory.ts"),
  );
  const { delegationToolNames } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/delegation-surface.ts"),
  );
  const { situationSchema, projectContextSchema } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/contracts/prompt.ts"),
  );
  const { composeSystemPrompt, projectLeadSection } = await jiti.import(
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/extension/agent-prompt.ts"),
  );
  // worker 侧是 JS，TS 的 import 不提供运行时校验；未知字段会被 zod 剥掉，
  // 所以 situation 的形状只能由 src/contracts/prompt.ts 这一份 schema 说了算。
  const situation =
    config.situation === undefined ? undefined : situationSchema.parse(config.situation);
  const projectContext =
    config.projectContext === undefined
      ? undefined
      : projectContextSchema.parse(config.projectContext);
  let memory = assistant ? { state: "disabled" } : (config.memory ?? { state: "disabled" });
  let memoryFactory;
  const downgradeMemory = () => {
    memory = {
      state: "unavailable",
      reason: "extension_load_failed",
      ...(memory.bank ? { bank: memory.bank } : {}),
    };
    memoryFactory = undefined;
    cleanupMemory();
  };
  if (memory.state === "ready") {
    try {
      memoryConfigDir = mkdtempSync(join(tmpdir(), "sprout-memory-"));
      const configPath = join(memoryConfigDir, "config.json");
      writeFileSync(configPath, JSON.stringify(memoryExtensionConfig(memory)), { mode: 0o600 });
      process.env.HINDSIGHT_CONFIG = configPath;
      if (memory.apiToken) process.env.HINDSIGHT_API_TOKEN = memory.apiToken;
      process.env.HINDSIGHT_BANK_ID = memory.bank;
      process.env.HINDSIGHT_API_URL = memory.apiUrl;
      process.env.HINDSIGHT_AUTO_UPDATE = "false";
      const module = await import(pathToFileURL(memory.bundlePath).href);
      if (typeof module.default !== "function") throw new Error("Invalid memory factory");
      memoryFactory = { name: "hindsight-memory", factory: module.default };
    } catch {
      downgradeMemory();
    }
  }
  const inheritHostResources = !assistant && config.resources.kind === "enabled";
  const inheritedPaths = inheritHostResources
    ? {
        skills: filterMemorySkillPaths(config.resources.skillPaths, memory.state),
        prompts: config.resources.promptPaths,
      }
    : { skills: [], prompts: [] };
  // 受控目录是分身自己的 loader/session 根。证据里报的 agentDir 就是这个对象里的值：
  // 不让「声明的目录」和「喂给 loader 的目录」变成两个可以互相飘的常量。
  const webAccessEntry = assistant ? undefined : resolveWebAccessExtension(config.agentDir);
  const loaderOptions = {
    cwd: config.cwd,
    agentDir: controlledDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    // pi-web-access 是宿主已安装的显式扩展，不走宿主扩展目录发现；缺席时 web_* 工具名也不进 allowlist。
    additionalExtensionPaths: webAccessEntry ? [webAccessEntry] : [],
    // 开关只搬 skills 与 prompt templates。extensions / themes / context files 仍然关闭：
    // 它们才是 P3 记录的失败与超时来源（context7、UnityMCP），也是跨 Project 内容泄漏的入口。
    additionalSkillPaths: inheritedPaths.skills,
    skillsOverride: (base) => {
      if (memory.state === "ready") return base;
      const excluded = new Set(
        base.skills
          .filter((skill) => skill.name === "hindsight-coding-agent")
          .map((skill) => skill.filePath),
      );
      inheritedPaths.skills = inheritedPaths.skills.filter((path) => !excluded.has(path));
      return {
        ...base,
        skills: base.skills.filter((skill) => !excluded.has(skill.filePath)),
      };
    },
    additionalPromptTemplatePaths: inheritedPaths.prompts,
    extensionFactories: assistant
      ? [
          {
            name: "sprout-assistant",
            factory: async (pi) => {
              registerAssistantTools(
                pi,
                remoteClient,
                brainMode ? { exclude: new Set(["sprout_assistant_brain"]) } : {},
              );
              if (brainMode)
                registerBrainTools(pi, remoteClient, () => [...consumedBrainSteerMessageIds]);
              registerSproutStatus(pi);
            },
          },
        ]
      : [
          // `noExtensions: true` 会连内建扩展一起关掉；codemode 与 tool_search 必须显式加回。
          {
            name: "codemode",
            factory: async (pi) =>
              sdk.createCodemodeExtension()({
                ...pi,
                registerTool(tool) {
                  pi.registerTool(
                    isCrewDeferredTool(situation, tool.name)
                      ? { ...tool, exposure: "deferred" }
                      : tool,
                  );
                },
              }),
          },
          { name: "tool-search", factory: sdk.createToolSearchExtension() },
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
              const rolePi = {
                ...pi,
                registerTool(tool) {
                  const isCrew =
                    situation?.kind === "crew_lead" || situation?.kind === "delegation_worker";
                  if (isCrew && tool.name.startsWith("sprout_lease_")) return;
                  if (
                    situation?.kind === "delegation_worker" &&
                    (tool.name.startsWith("sprout_task_") ||
                      tool.name.startsWith("sprout_approval_") ||
                      [
                        "sprout_resource_takeover",
                        "sprout_resource_approve",
                        "sprout_resource_revoke",
                      ].includes(tool.name))
                  )
                    return;
                  pi.registerTool(
                    isCrewDeferredTool(situation, tool.name)
                      ? { ...tool, exposure: "deferred" }
                      : tool,
                  );
                },
              };
              registerRemoteTools(rolePi, remote);
              registerTaskTools(rolePi, remote);
              registerDelegationTools(pi, remote);
              registerCrewDelegationTools(pi, remote);
              registerInfoHubTools(pi, remote);
              registerApprovalTools(rolePi, remote);
              registerCurrentTimeTool(pi);
              registerSleepTool(pi);
              registerGitReadTool(pi);
              registerSproutStatus(pi);
            },
          },
        ],
    systemPrompt:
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
        : brainMode
          ? `${config.profile.persona}${config.profile.description ? `\n\n工作描述：${config.profile.description}` : ""}${projectContext ? `\n\n项目语境：${JSON.stringify(projectContext)}` : ""}${BRAIN_GUIDE}${HTML_ARTIFACT_GUIDE}`
          : `${config.profile.persona}${assistant ? ASSISTANT_GUIDE : ""}${HTML_ARTIFACT_GUIDE}${assistant ? "" : APPROVAL_CARD_GUIDE}${config.projectLead ? `\n\n${projectLeadSection()}` : ""}`,
  };
  const baseFactories = loaderOptions.extensionFactories;
  if (memoryFactory) loaderOptions.extensionFactories = [...baseFactories, memoryFactory];
  let resourceLoader = new sdk.DefaultResourceLoader(loaderOptions);
  await resourceLoader.reload();
  let extensions = resourceLoader.getExtensions();
  const reloadWithoutMemory = async () => {
    downgradeMemory();
    loaderOptions.extensionFactories = baseFactories;
    inheritedPaths.skills = filterMemorySkillPaths(inheritedPaths.skills, memory.state);
    loaderOptions.additionalSkillPaths = inheritedPaths.skills;
    resourceLoader = new sdk.DefaultResourceLoader(loaderOptions);
    await resourceLoader.reload();
    extensions = resourceLoader.getExtensions();
    if (extensions.errors.length) throw new Error("Sprout extension 加载失败");
  };
  if (extensions.errors.some((error) => error.path === "<inline:hindsight-memory>"))
    await reloadWithoutMemory();
  if (extensions.errors.length) throw new Error("Sprout extension 加载失败");
  if (brainMode)
    await acquireBrainSessionLock(config.sessionDirectory, config.sessionId);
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
  if (brainMode) {
    const entries = manager.getEntries();
    let appendedBrainEntry = false;
    const seen = new Set(
      entries
        .filter((entry) => entry.type === "custom_message" && entry.customType === "sprout_brain_history")
        .map((entry) => entry.details?.messageId)
        .filter((id) => typeof id === "string"),
    );
    const alreadySeeded = entries.some(
      (entry) => entry.type === "custom_entry" && entry.customType === "sprout_brain_seed",
    );
    const history = config.brainHistory;
    if (history && (history.seed ? !alreadySeeded || history.entries.length > 0 : history.entries.length > 0)) {
      for (const item of history.entries) {
        if (seen.has(item.messageId)) continue;
        const speaker = item.role === "human" ? "Human" : "助理";
        manager.appendCustomMessageEntry(
          "sprout_brain_history",
          `[公开 DM 历史 · ${speaker} · ${item.messageId}]\n${item.text}`,
          false,
          { messageId: item.messageId, role: item.role },
        );
        seen.add(item.messageId);
      }
      if (history.seed && !alreadySeeded)
        manager.appendCustomEntry("sprout_brain_seed", { version: 1 });
      brainHistorySeeded = alreadySeeded || history.seed;
    } else if (alreadySeeded) brainHistorySeeded = true;
    const persistedFile = manager.getSessionFile();
    if (!persistedFile) throw new Error("持久 Pi session 尚未分配文件路径");
    // SDK 在首条 user/assistant message 之前只把 custom 历史留在内存；此处原子落盘并核对，
    // 否则首个 prompt 前崩溃会让宿主持有 seededAt 却指向不存在的 sessionFile。
    persistBrainSessionSnapshot(manager, persistedFile);
    verifyBrainSessionFile(persistedFile, config.sessionId, history, brainHistorySeeded);
  }
  const createSession = () =>
    sdk.createAgentSession({
      cwd: config.cwd,
      agentDir: loaderOptions.agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel: thinking,
      // MCP 工具必须以 `mcp__*` 出现在这一条 allowlist 里，否则 Pi 只把它们留在 registry、
      // 不声明给模型（`_isActivatable` 对 `direct` exposure 恒为 false，`setActiveTools` 也救不回来）。
      // 这是 `list_changed` 后新工具到不了模型工具面的根因，详见
      // `orchestrate/sprout-mio-r1/reports/remediation-extension.md`。
      tools: brainMode
        ? [
            "sprout_status",
            ...Object.keys(ASSISTANT_TOOL_SPEC).filter((name) => name !== "sprout_assistant_brain"),
            ASSISTANT_BRAIN_SUBMIT_TOOL,
          ]
        : assistant
        ? ["sprout_status", ...foregroundAssistantToolNames]
        : [
            "sprout_status",
            ...(memoryFactory ? MEMORY_TOOL_NAMES : []),
            ...hostToolNames(webAccessEntry),
            "mcp__*",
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
            // sprout_chat_send 暂不声明给模型：宿主会把 run 的最终回答自动发到 Chat，
            // 再暴露发送工具会让同一轮出现「工具消息 + 最终消息」两条。registry 仍保留，
            // 后续跨 Chat 或 Agent 间通信再启用。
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
          ],
      resourceLoader,
      settingsManager,
      sessionManager: manager,
    });
  try {
    ({ session } = await createSession());
  } catch (error) {
    if (!memoryFactory) throw error;
    await reloadWithoutMemory();
    ({ session } = await createSession());
  }
  const memoryToolsReady = () => {
    const registered = new Set(session.getAllTools().map((tool) => tool.name));
    const active = new Set(session.getActiveToolNames());
    return MEMORY_TOOL_NAMES.every((name) => registered.has(name) && active.has(name));
  };
  if (memoryFactory && !memoryToolsReady()) {
    session.dispose();
    await reloadWithoutMemory();
    ({ session } = await createSession());
  }
  const subscribeSession = () =>
    session.subscribe((event) => {
      if (brainMode && event.type === "message_end" && event.message) {
        if (event.message.role === "assistant") {
          const usage = brainUsage([event.message]);
          if (usage) {
            line({
              type: "usage_receipt",
              id: config.id,
              receiptId: `${config.id}:${Date.now()}:${++usageReceiptCounter}`,
              usage,
            });
          }
        } else if (event.message.role === "user") {
          for (const messageId of steerMarkerIds(event.message.content)) {
            const confirmConsumed = (retriesLeft) => {
              if (closing) return;
              const currentFile = manager.getSessionFile();
              let persisted = false;
              try {
                persisted =
                  Boolean(currentFile) &&
                  existsSync(currentFile) &&
                  readFileSync(currentFile, "utf8").includes(`[brain_steer:${messageId}]`);
              } catch {
                persisted = false;
              }
              if (!persisted) {
                if (retriesLeft > 0) setTimeout(() => confirmConsumed(retriesLeft - 1), 10);
                return;
              }
              if (consumedBrainSteerMessageIds.has(messageId)) return;
              consumedBrainSteerMessageIds.add(messageId);
              queuedBrainSteerMessageIds.delete(messageId);
              line({ type: "input_consumed", id: config.id, messageId });
            };
            setImmediate(() => confirmConsumed(20));
          }
        }
      }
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
        // 一个 text block 只发一条 text_end，宿主据此落一条独立的「中间说明」。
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
      }
    });
  subscribeSession();
  const extensionErrors = [];
  await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
  if (
    memoryFactory &&
    (!memoryToolsReady() ||
      extensionErrors.some((error) => error.extensionPath === "<inline:hindsight-memory>"))
  ) {
    session.dispose();
    await reloadWithoutMemory();
    ({ session } = await createSession());
    subscribeSession();
    extensionErrors.length = 0;
    await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
  }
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
  // The allowlist grants registration and also activates names; keep deferred tools searchable.
  if (situation?.kind === "crew_lead" || situation?.kind === "delegation_worker")
    session.setActiveToolsByName(
      session.getActiveToolNames().filter((name) => !isCrewDeferredTool(situation, name)),
    );
  if (session.model?.provider !== model.provider || session.model?.id !== model.id)
    throw new Error("Pi 实际模型与显式配置不匹配");
  const memorySnapshot =
    memory.state === "disabled"
      ? { state: "disabled" }
      : memory.state === "ready"
        ? { state: "ready", bank: memory.bank }
        : {
            state: "unavailable",
            reason: memory.reason,
            ...(memory.bank ? { bank: memory.bank } : {}),
          };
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
      memory: memorySnapshot,
      host: {
        inheritHostResources,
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
  if (assistant) {
    const allowed = (brainMode
      ? [
          "sprout_status",
          ...Object.keys(ASSISTANT_TOOL_SPEC).filter((name) => name !== "sprout_assistant_brain"),
          ASSISTANT_BRAIN_SUBMIT_TOOL,
        ]
      : ["sprout_status", ...foregroundAssistantToolNames]
    ).sort();
    const registered = session
      .getAllTools()
      .map((tool) => tool.name)
      .sort();
    if (JSON.stringify(registered) !== JSON.stringify(allowed))
      throw new Error("Assistant tool registry violates purpose boundary");
  }
  if (brainMode) {
    for (const entry of session.messages) {
      if (entry.role !== "user") continue;
      for (const messageId of steerMarkerIds(entry.content)) {
        if (consumedBrainSteerMessageIds.has(messageId)) continue;
        consumedBrainSteerMessageIds.add(messageId);
        line({ type: "input_consumed", id: config.id, messageId });
      }
    }
  }
  // 边界证据随 ready 快照返回：谁被加载、谁没被加载由 loader 自己的读取结果回答，
  // 不靠读代码推断。只写名字与计数，不写 skill/prompt 正文。
  line({
    type: "ready",
    id: config.id,
    snapshot: {
      memory: memorySnapshot,
      provider: session.model.provider,
      model: session.model.id,
      thinking: session.thinkingLevel,
      tools: session.getActiveToolNames().sort(),
      // registry 里注册的全部工具：与 tools（声明给模型的那一份）分开记录，
      // 因为「注册成功但不在 allowlist」是 Pi 的一个真实状态（`mcp__*` 之外的宿主工具
      // 一旦漏进 allowlist 就这样丢），两张表分开才能看出差别。
      registeredTools: session
        .getAllTools()
        .map((tool) => tool.name)
        .sort(),
      extensions: extensions.extensions.map((extension) =>
        extension.path.replace(/^<inline:(.*)>$/, "$1"),
      ),
      resources: {
        inheritHostResources,
        agentDir: loaderOptions.agentDir,
        hostAgentDir: config.agentDir,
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
      purpose: config.purpose ?? "worker",
      ...(brainMode ? { brainHistorySeeded } : {}),
      ...(situation ? { situation } : {}),
      ...(projectContext ? { projectContext } : {}),
      profile: config.profile,
    },
  });
}

async function prompt(command) {
  prompting = true;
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
  const promptSteerIds = brainMode ? steerMarkerIds(command.text) : [];
  if (!brainMode || promptSteerIds.length === 0)
    line({ type: "input_delivered", id: command.id, messageId: command.messageId });
  try {
    if (brainMode) {
      if (command.turnContext) throw new Error("brain prompt must not carry turn context");
      await session.prompt(command.text, { expandPromptTemplates: false, source: "rpc" });
    } else
      await promptWithTurnContext(
        session,
        command,
        turnContextPromptInputSchema,
        submittedContexts,
        line,
      );
    for (const messageId of [...queuedBrainSteerMessageIds]) {
      if (!consumedBrainSteerMessageIds.has(messageId))
        queuedBrainSteerMessageIds.delete(messageId);
    }
    const assistants = assistantMessages();
    const text = replyText();
    const usage = brainMode ? brainUsage(assistants) : undefined;
    const failed = assistants.find(
      (entry) => entry.stopReason === "error" || entry.stopReason === "aborted",
    );
    if (failed) {
      failure(
        command.id,
        failed.stopReason === "error" ? "model_error" : "model_aborted",
        "Pi 模型未正常完成本轮",
        failed.stopReason,
        text,
        usage,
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
        brainUsage(assistantMessages()),
      );
      return;
    }
    if (!text && !brainMode) {
      failure(command.id, "invalid_reply", "Pi 回复为空", last.stopReason);
      return;
    }
    line({
      type: "settled",
      id: command.id,
      text,
      stopReason: last.stopReason,
      ...(usage ? { usage } : {}),
    });
  } catch {
    failure(command.id, "prompt_failed", "Pi prompt 调用失败", undefined, replyText(), brainUsage(assistantMessages()));
  } finally {
    prompting = false;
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
      (!assistantMode ||
        context.runId !== command.id ||
        context.messageId !== command.messageId ||
        Buffer.byteLength(context.serializedText, "utf8") > 8192 ||
        createHash("sha256").update(context.serializedText).digest("hex") !== context.contentHash)
    )
      throw new Error("assistant_context_identity_mismatch");
    const marker = brainMode ? `[brain_steer:${command.messageId}]\n` : "";
    const base = context ? `${context.serializedText}\n\n${command.text}` : command.text;
    const text = `${marker}${base}`;
    const alreadyInContext =
      brainMode &&
      session.messages.some((entry) =>
        JSON.stringify(entry).includes(`[brain_steer:${command.messageId}]`),
      );
    if (brainMode) {
      if (alreadyInContext) {
        if (!consumedBrainSteerMessageIds.has(command.messageId)) {
          consumedBrainSteerMessageIds.add(command.messageId);
          line({ type: "input_consumed", id: command.id, messageId: command.messageId });
        }
        return;
      }
      if (!queuedBrainSteerMessageIds.has(command.messageId)) {
        queuedBrainSteerMessageIds.add(command.messageId);
        try {
          await session.steer(text, undefined, { source: "rpc" });
        } catch (error) {
          queuedBrainSteerMessageIds.delete(command.messageId);
          throw error;
        }
      }
      line({ type: "input_queued", id: command.id, messageId: command.messageId });
      return;
    }
    if (!alreadyInContext) await session.steer(text, undefined, { source: "rpc" });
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
  try {
    await session?.abort();
  } finally {
    session?.dispose();
    releaseBrainSessionLock();
    cleanupMemory();
    input.close();
    process.exit(0);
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
        "magpie 需要",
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
      releaseBrainSessionLock();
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
