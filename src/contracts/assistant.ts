import { z } from "zod";
import type { AgentRunStatus } from "./agent-run";

export const assistantInputContextSchema = z.strictObject({
  runId: z.string(),
  messageId: z.string(),
  serializedText: z.string().max(8192),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AssistantInputContext = z.infer<typeof assistantInputContextSchema>;

/** 小助手的主动项目沟通只指向 Project Lead；普通 Agent 或 Crew 不再作为提案目标。 */
export const assistantTargetSchema = z.strictObject({
  kind: z.literal("project_lead"),
  projectId: z.string(),
  /** 仅用于服务端回填该次普通协作的 Chat ID；提案输入里即使出现也会被服务端重建。 */
  chatId: z.string().optional(),
});
export type AssistantTarget = z.infer<typeof assistantTargetSchema>;
const observe = z.strictObject({
  projectId: z.string(),
  targetProjectId: z.string().optional(),
  chatId: z.string().optional(),
  runId: z.string().optional(),
  offset: z.number().int().min(0).max(10000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
});
const propose = z.strictObject({
  projectId: z.string(),
  target: assistantTargetSchema,
  body: z.string().trim().min(1).max(8000),
});
const watch = z.strictObject({
  projectId: z.string(),
  targetProjectId: z.string(),
  chatId: z.string(),
  active: z.boolean().optional(),
  intervalSeconds: z.number().int().min(60).max(86400).optional(),
});
export const ASSISTANT_TOOL_SPEC = {
  sprout_assistant_observe: {
    call: "assistant_observe",
    description:
      "Read bounded Projects, effective worker Agents (with agentProfileId even without a DM), Chats, messages and run activity visible to the Human. Omit targetProjectId to list Projects; provide it to list workers/Chats. Does not execute work.",
    input: observe,
  },
  sprout_assistant_propose: {
    call: "assistant_propose",
    description:
      "Create an immutable concrete work proposal in this DM addressed only to the target Project's current Project Lead in a dedicated ordinary Agent collaboration (never a system-event collaboration). Use target { kind: \"project_lead\", projectId } and omit chatId; direct targets to ordinary Agents or Crew are rejected. It fails if the Project has no eligible Lead or the Lead/membership changes before Human confirmation. Write body as a concise concrete work instruction, without internal IDs, routing metadata or forwarding commentary. Only the Human can confirm it; confirmation records the work message in that collaboration and wakes the Lead by the normal delivery path. No work starts before confirmation.",
    input: propose,
  },
  sprout_assistant_watch: {
    call: "assistant_watch",
    description:
      "Watch a Chat in this assistant DM: omit active (or use true) to request Human consent, or update an already authorized interval (integer 60..86400, default 300). Reports combine the window's messages and work activity; never notify per run. active:false STOPS the current Human's watch of that target in this DM immediately, including pending intents; it needs no new consent, is idempotent, and does not cancel work. Only a fresh native Human confirmation can re-enable a stopped watch.",
    input: watch,
  },
} as const;
export const assistantCallSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("assistant_observe"), input: observe }),
  z.strictObject({ type: z.literal("assistant_propose"), input: propose }),
  z.strictObject({ type: z.literal("assistant_watch"), input: watch }),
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
