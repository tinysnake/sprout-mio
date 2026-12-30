import { z } from "zod";
import type { AssistantInputContext } from "../../contracts/assistant";
import type { InheritedResources } from "../../contracts/skill";
import {
  turnContextSubmittedEventSchema,
  type TurnContextPromptInput,
} from "../../contracts/turn-context";
import type { InfoHubHint } from "../../contracts/info-hub-hint";
import type { RunConfigSnapshot } from "../../contracts/agent-run";
import { RUN_ACTIVITY_KINDS } from "../../contracts/agent-run";
import {
  projectContextSchema,
  situationSchema,
  type Situation,
  type ProjectContext,
} from "../../contracts/prompt";
import type { RemoteToolGrant } from "../../contracts/remote";
import { agentSideSchema, type AgentSide } from "../../contracts/agent-execution";
import { chatSideContextSchema, type ChatSideContext } from "../../contracts/chat-side";
import { piRequestUsageReportListSchema } from "../../contracts/pi-request-usage";
import { sessionHandoffSchema, type SessionHandoff } from "../../contracts/session-continuity";

export type OpenSession = {
  type: "open";
  side: AgentSide;
  id: string;
  instanceId: string;
  sessionId: string;
  sessionFile?: string;
  sessionDirectory: string;
  cwd: string;
  /** 宿主 Pi agentDir：只提供全局安装的 Pi SDK/version。 */
  agentDir: string;
  /** Project Pi profile：settings/pi-magpie/扩展、skills 与 prompts。 */
  profileDir: string;
  /** 当前账号的 Pi provider 目录：auth.json、models.json 与 models-store.json。 */
  providerDir: string;
  extensionPath: string;
  /**
   * 是否让宿主 skills 与 prompt templates 进入分身的 resource loader。
   * 默认（缺省或 false）与 P3 相同：只加载 Sprout extension 与四个基础工具。
   */
  resources: InheritedResources;
  /** Absolute extension entry paths materialized into this Project profile; working sessions only. */
  projectExtensions?: string[];
  /** Project-scoped Pi mcp.json; working sessions only. */
  projectMcpConfigPath?: string;
  purpose: "worker" | "assistant";
  profile: RunConfigSnapshot["profile"];
  /** 与 `profile` 平级：应由服务端认定的运行处境，旧宿主可能缺省。 */
  situation?: Situation;
  projectContext?: ProjectContext;
  /** 当前 run 的 Agent 是否为本 Project 的 项目负责人（用于提示词职责注入）。 */
  projectLead?: boolean;
  /** Server-computed chat-side context; absent for working-side runs. */
  chatSide?: ChatSideContext;
  /** 仅切换新 session 时传入的交接材料；普通续聊缺省。 */
  handoff?: SessionHandoff;
  remote: RemoteToolGrant;
};
export type PiHostCommand =
  | OpenSession
  | {
      type: "prompt";
      id: string;
      messageId: string;
      text: string;
      turnContext?: TurnContextPromptInput;
    }
  | { type: "info_hub_hint"; id: string; hint: InfoHubHint }
  | {
      type: "steer";
      id: string;
      messageId: string;
      text: string;
      assistantContext?: AssistantInputContext;
    }
  | {
      type: "summarize";
      id: string;
      instruction: string;
      maxOutputTokens: number;
    }
  | { type: "abort" | "close"; id: string };

const snapshotSchema = z.object({
  purpose: z.enum(["worker", "assistant"]).optional(),
  // 与 `profile` 平级。与 OpenSession 共用同一个 schema，抄一份形状会让字段在
  // ready 事件校验时被静默剥掉。旧快照没有，所以可选。
  situation: situationSchema.optional(),
  projectContext: projectContextSchema.optional(),
  model: z.string().min(1),
  provider: z.string().min(1),
  thinking: z.string().min(1),
  tools: z.array(z.string()),
  // registry 里注册的工具；`tools` 是真正声明给模型的那一份。旧快照没有，可选。
  registeredTools: z.array(z.string()).optional(),
  extensions: z.array(z.string()),
  // 继承边界的实测结果（runner 从 loader 自己读出）。旧快照没有这一段，所以可选。
  resources: z
    .object({
      resourcesEnabled: z.boolean(),
      agentDir: z.string().min(1),
      hostAgentDir: z.string().min(1),
      /** 新快照记录本轮 Project profile；旧快照缺省时读取侧按 projectId 回退。 */
      profileDir: z.string().min(1).optional(),
      /** 新快照记录本轮使用的账号 provider 目录；旧快照缺省时读取侧按 Project 所有者回退。 */
      providerDir: z.string().min(1).optional(),
      skillPaths: z.array(z.string()),
      promptPaths: z.array(z.string()),
      skills: z.array(z.string()),
      prompts: z.array(z.string()),
      themes: z.array(z.string()),
      contextFiles: z.array(z.string()),
      systemPromptChars: z.number().int().nonnegative(),
    })
    .optional(),
  sessionId: z.string().min(1),
  sessionFile: z.string().min(1),
  cwd: z.string().min(1),
  sdkVersion: z.string().min(1),
  side: agentSideSchema.optional(),
  // 摘要请求复用最后一次请求前缀所需的重开输入；旧快照没有时读取侧回退当前 profile。
  resourcesInput: z
    .union([
      z.object({ kind: z.literal("disabled") }),
      z.object({
        kind: z.literal("enabled"),
        skillRevision: z.string(),
        skillPaths: z.array(z.string()),
        promptPaths: z.array(z.string()),
      }),
    ])
    .optional(),
  projectExtensions: z.array(z.string()).optional(),
  projectMcpConfigPath: z.string().min(1).optional(),
  projectLead: z.boolean().optional(),
  chatSide: chatSideContextSchema.optional(),
  handoff: sessionHandoffSchema.optional(),
  profile: z.object({
    purpose: z.enum(["worker", "assistant"]).optional(),
    id: z.string(),
    name: z.string(),
    persona: z.string(),
    description: z.string().max(500).optional(),
    harness: z.literal("pi"),
    model: z.string().optional(),
    effort: z.string().optional(),
    updatedAt: z.string(),
  }),
});

export const piHostEvent = z.discriminatedUnion("type", [
  turnContextSubmittedEventSchema.extend({ id: z.string() }),
  z.object({
    type: z.literal("progress"),
    id: z.string(),
    kind: z.enum(["text_delta", "text_end", "tool_start", "tool_end", "mcp_surface_failed"]),
    text: z.string().optional(),
    toolName: z.string().max(200).optional(),
    toolCallId: z.string().max(200).optional(),
    parentToolCallId: z.string().max(200).optional(),
    /** 工具开始时由 runner 生成的一句话活动描述，工具结束时可以缺省。 */
    activity: z
      .object({
        kind: z.enum(RUN_ACTIVITY_KINDS),
        label: z.string().min(1).max(80),
        detail: z.string().max(200).optional(),
        toolName: z.string().min(1).max(200),
      })
      .optional(),
    isError: z.boolean().optional(),
    durationMs: z.number().nonnegative().optional(),
    message: z.string().max(500).optional(),
  }),
  z.object({ type: z.literal("ready"), id: z.string(), snapshot: snapshotSchema }),
  z.object({
    type: z.literal("input_delivered"),
    id: z.string(),
    messageId: z.string(),
    assistantContextHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  z.object({
    type: z.literal("input_rejected"),
    id: z.string(),
    messageId: z.string(),
    reason: z.string().min(1).max(500),
  }),
  z.object({
    type: z.literal("request_usage"),
    id: z.string(),
    reports: piRequestUsageReportListSchema,
  }),
  z.object({ type: z.literal("summary_requested"), id: z.string() }),
  z.object({
    type: z.literal("summary_result"),
    id: z.string(),
    ok: z.boolean(),
    text: z.string().optional(),
    reports: piRequestUsageReportListSchema.optional(),
    coverage: z
      .object({
        entryId: z.string().min(1).nullable(),
        at: z.number().int().nonnegative().nullable(),
        line: z.number().int().positive().nullable().optional(),
      })
      .optional(),
    errorCode: z.string().max(100).optional(),
    errorMessage: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("settled"),
    id: z.string(),
    text: z.string(),
    stopReason: z.string(),
    /** 本轮全部实际模型请求用量；runner 关停前补发，宿主按请求序号去重落库。 */
    usage: piRequestUsageReportListSchema.optional(),
  }),
  z.object({ type: z.literal("input_queued"), id: z.string(), messageId: z.string() }),
  z.object({ type: z.literal("input_consumed"), id: z.string(), messageId: z.string() }),
  z.object({
    type: z.literal("failure"),
    id: z.string(),
    code: z.string().max(100),
    message: z.string().max(500),
    stopReason: z.string().optional(),
    text: z.string().optional(),
    usage: piRequestUsageReportListSchema.optional(),
  }),
]);
export type PiHostEvent = z.infer<typeof piHostEvent>;
export type PiHostProgress = Extract<PiHostEvent, { type: "progress" }>;
export type PiHostSummaryResult = Extract<PiHostEvent, { type: "summary_result" }>;
