import { z } from "zod";
import type { AgentRunStatus } from "./agent-run";
import { retrospectCallInputSchema, RETROSPECT_TOOL_DESCRIPTION } from "./retrospect";
import { skillNameSchema } from "./skill";

export const assistantInputContextSchema = z.strictObject({
  runId: z.string(),
  messageId: z.string(),
  serializedText: z.string().max(8192),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AssistantInputContext = z.infer<typeof assistantInputContextSchema>;

/** 历史提案与通知记录仍引用的目标形状；Stage 2 的新工具不再接收它。 */
export const assistantTargetSchema = z.strictObject({
  kind: z.literal("project_lead"),
  projectId: z.string(),
  chatId: z.string().optional(),
});
export type AssistantTarget = z.infer<typeof assistantTargetSchema>;

export const OBSERVE_LIMITS = {
  pageDefault: 20,
  pageMax: 50,
  messageDefault: 20,
  messageMax: 50,
  childDefault: 20,
  childMax: 50,
  runDefault: 10,
  runMax: 20,
  delegationDefault: 20,
  delegationMax: 50,
  attentionDefault: 20,
  attentionMax: 50,
  messageChars: 2000,
  bodyChars: 4000,
  detailChars: 2000,
  titleChars: 200,
  activityDefault: 10,
  activityDetailChars: 500,
  checklistDefault: 50,
  checklistItemChars: 500,
} as const;

const cursor = z.string().min(1).max(1024);
const observeProject = z.strictObject({
  view: z.literal("project"),
  agentCursor: cursor.optional(),
  chatCursor: cursor.optional(),
});
const observeChat = z.strictObject({
  view: z.literal("chat"),
  chatId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128).optional(),
  messageCursor: cursor.optional(),
  childCursor: cursor.optional(),
  runCursor: cursor.optional(),
  delegationCursor: cursor.optional(),
});
const observeTask = z.strictObject({
  view: z.literal("task"),
  taskId: z.string().min(1).max(128).optional(),
  taskCursor: cursor.optional(),
});
const observeAttention = z.strictObject({
  view: z.literal("attention"),
  approvalCursor: cursor.optional(),
  leaseCursor: cursor.optional(),
  blockerCursor: cursor.optional(),
});
export const observeInputSchema = z.discriminatedUnion("view", [
  observeProject,
  observeChat,
  observeTask,
  observeAttention,
]);
export type ObserveInput = z.infer<typeof observeInputSchema>;

export const watchInputSchema = z
  .strictObject({
    chatId: z.string().min(1).max(128),
    active: z.boolean().optional(),
    intervalSeconds: z.number().int().min(60).max(86400).optional(),
  })
  .refine((value) => value.active !== false || value.intervalSeconds === undefined, {
    message: "停止关注时不要同时携带周期",
    path: ["intervalSeconds"],
  });
export type WatchInput = z.infer<typeof watchInputSchema>;

export const loadSkillInputSchema = z.strictObject({ name: skillNameSchema });
export type LoadSkillInput = z.infer<typeof loadSkillInputSchema>;

export const ASSISTANT_TOOL_SPEC = {
  sprout_retrospect: {
    call: "retrospect",
    description: RETROSPECT_TOOL_DESCRIPTION,
    input: retrospectCallInputSchema,
  },
  sprout_observe: {
    call: "observe",
    description:
      'Read the current Project within the Human\'s current read permissions. Choose view by the user\'s question: "who is doing what" → project (Agents, top-level Chats and one level of direct sub-Chats); "where is this conversation" → chat (select chatId, optionally runId for that run\'s bounded activity); "what is this task\'s status" → task (omit taskId to list, or pass taskId for detail and blockers); "what needs me" → attention (pending approvals, relevant leases/pending mutations, and existing blockers). Results are bounded pages with observedAt; pass the returned cursor fields to continue each list. Inputs never select another Project. Does not execute work or change state.',
    input: observeInputSchema,
  },
  sprout_watch: {
    call: "watch",
    description:
      "Manage a periodic summary watch on one Chat in this assistant DM's current Project. Pass chatId. Omit active or pass true with an optional intervalSeconds (60..86400, default 300) to start or adjust; pass active:false to stop immediately and idempotently without affecting work. Clear Human instructions take effect directly; ask for clarification when the target is ambiguous. The receipt reports target, current state and interval. Summaries are delivered only to this assistant DM and recheck visibility and watch state.",
    input: watchInputSchema,
  },
  sprout_load_skill: {
    call: "load_skill",
    description:
      "Load the full instructions for one skill in this assistant chat's current Project by name. Use when the Human explicitly invoked a skill or the task matches a visible skill description and you will answer in this chat. Hidden skills are loadable only when the Human message invoked them. Returns the skill name, description and full instruction body; never exposes file paths.",
    input: loadSkillInputSchema,
  },
} as const;

export const assistantCallSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("observe"), input: observeInputSchema }),
  z.strictObject({ type: z.literal("watch"), input: watchInputSchema }),
  z.strictObject({ type: z.literal("load_skill"), input: loadSkillInputSchema }),
]);
export type AssistantCall = z.infer<typeof assistantCallSchema>;
export type AssistantNativeSource =
  | { kind: "assistant_event"; eventId: string }
  | { kind: "assistant_work"; proposalId: string };
export type AssistantWatchWindow = {
  messages: { id: string; senderKind: string; body: string }[];
  runs: {
    id: string;
    status: AgentRunStatus;
    error: string | null;
    activity: import("./agent-run").RunActivity | null;
  }[];
};
export type AssistantFact = {
  kind: "decision" | "periodic" | "completed" | "intervention";
  targetProjectId: string;
  targetChatId: string;
  runId?: string;
  proposalId?: string;
  watchIntent?: boolean;
  watchId?: string;
  watchWindow?: AssistantWatchWindow;
  digest?: {
    windowStartedAt: string;
    windowEndedAt: string;
    messageIds: string[];
    runIds: string[];
    truncated: boolean;
  };
  intervalSeconds?: number;
  runState?: { status: AgentRunStatus; elapsedSeconds: number };
  action?: { label: string; elapsedSeconds?: number };
  body: string;
  sampledAt: string;
};
