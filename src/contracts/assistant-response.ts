import { z } from "zod";
import { skillNameSchema } from "./skill";
const iso = z.iso.datetime();
const nullableIso = iso.nullable();
const chatKind = z.enum(["dm", "crew", "delegation", "thread", "collab"]);
const agentProfileId = z.string();
const chatId = z.string();
const chatRef = z.strictObject({
  chatId,
  kind: chatKind,
  title: z.string().nullable(),
});
const relationSchema = z.enum(["collab", "thread", "delegation"]);
const parentChat = chatRef.extend({ relation: relationSchema });
const listMeta = {
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
  truncated: z.boolean().optional(),
};
const page = <T extends z.ZodTypeAny>(item: T, max: number) =>
  z.strictObject({
    items: z.array(item).max(max),
    ...listMeta,
  });
const agentItem = z.strictObject({
  agentProfileId,
  name: z.string(),
  jobTitle: z.string().nullable(),
  description: z.string().nullable(),
  chatSideEnabled: z.boolean(),
  chatSideAssistant: z.boolean(),
  dmChatId: chatId.nullable(),
});
const childChat = chatRef.extend({
  name: z.string(),
  relation: relationSchema,
  parentKind: relationSchema.nullable(),
  hasChildren: z.boolean(),
  archived: z.boolean(),
});
const chatItem = z.strictObject({
  chatId,
  kind: chatKind,
  name: z.string(),
  title: z.string().nullable(),
  parentChatIds: z.array(chatId).max(8),
  primaryAgentProfileId: agentProfileId.nullable(),
  leadProfileId: agentProfileId.nullable(),
  workerProfileId: agentProfileId.nullable(),
  archived: z.boolean(),
  hasChildren: z.boolean(),
  children: z.array(childChat).max(50),
  childrenNextCursor: z.string().nullable(),
  updatedAt: iso,
});
const messageItem = z.strictObject({
  messageId: z.string(),
  senderKind: z.enum([
    "human",
    "agent",
    "automation",
    "assistant_event",
    "assistant_work",
    "delegation_event",
    "system_event",
  ]),
  senderId: z.string(),
  senderName: z.string().nullable(),
  body: z.string(),
  truncated: z.boolean(),
  createdAt: iso,
});
const runSummary = z.strictObject({
  runId: z.string(),
  instanceId: z.string(),
  agentProfileId: agentProfileId.nullable(),
  side: z.enum(["working", "chat"]),
  status: z.string(),
  queuedAt: iso,
  startedAt: nullableIso,
  settledAt: nullableIso,
});
const delegationSummary = z.strictObject({
  delegationId: z.string(),
  parentCrewChatId: chatId,
  childChatId: chatId,
  workerProfileId: agentProfileId,
  workerName: z.string().nullable(),
  requestSummary: z.string(),
  status: z.enum(["queued", "running", "blocked", "completed", "failed", "canceling", "canceled"]),
  attempt: z.number().int(),
  resultRevision: z.number().int(),
  blockerReason: z.string().nullable(),
  updatedAt: iso,
  settledAt: nullableIso,
});
const taskBlocker = z.strictObject({
  kind: z.string(),
  source: z.string(),
  sourceId: z.string(),
  summary: z.string(),
  recordedAt: nullableIso,
});
const taskSummary = z.strictObject({
  taskId: z.string(),
  status: z.enum(["proposed", "assigned", "finished", "canceled"]),
  title: z.string(),
  revision: z.number().int(),
  chatId: chatId.nullable(),
  responsibility: z
    .union([
      z.strictObject({ kind: z.literal("human"), userId: z.string() }),
      z.strictObject({
        kind: z.literal("agent"),
        agentProfileId: z.string(),
        name: z.string(),
        instanceId: z.string().nullable(),
      }),
    ])
    .nullable(),
  checklist: z.strictObject({ total: z.number().int(), checked: z.number().int() }),
  recordCount: z.number().int(),
  lastRecordRef: z.string().nullable(),
  updatedAt: iso,
});
const taskDetail = taskSummary.extend({
  truncated: z.boolean(),
  description: z.string(),
  constraints: z.string(),
  completionRequirements: z.string(),
  chat: chatRef.nullable(),
  checklistItems: z
    .array(
      z.strictObject({
        id: z.string(),
        body: z.string(),
        checked: z.boolean(),
        position: z.number().int(),
      }),
    )
    .max(100),
  blockers: z.array(taskBlocker).max(50),
});
const approvalSummary = z.strictObject({
  cardId: z.string(),
  kind: z.string(),
  status: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
  chatId: chatId.nullable(),
  deadlineAt: nullableIso,
  createdAt: iso,
  blocking: z.boolean(),
});
const leaseSummary = z.strictObject({
  environmentId: z.string(),
  state: z.enum(["held", "fencing", "free"]).nullable(),
  holderKind: z.enum(["instance", "crew"]).nullable(),
  holderInstanceId: z.string().nullable(),
  holderCrewChatId: chatId.nullable(),
  generation: z.number().int().nullable(),
  pendingMutation: z
    .strictObject({
      mutationId: z.string(),
      action: z.string(),
      state: z.string(),
      createdAt: iso,
    })
    .nullable(),
  changedAt: nullableIso,
});

export const observeResponseSchema = z.strictObject({
  view: z.enum(["project", "chat", "task", "attention"]),
  projectId: z.string(),
  observedAt: iso,
  project: z
    .strictObject({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      description: z.string().nullable(),
      agentPrompt: z.string().nullable(),
    })
    .optional(),
  agents: page(agentItem, 50).optional(),
  chats: page(chatItem, 50).optional(),
  chat: chatItem
    .extend({
      collabParticipants: z.array(chatRef).max(8).optional(),
    })
    .optional(),
  parents: z.array(parentChat).max(8).optional(),
  children: page(childChat, 50).optional(),
  messages: page(messageItem, 50).optional(),
  runs: page(runSummary, 20).optional(),
  delegations: page(delegationSummary, 50).optional(),
  run: z
    .strictObject({
      ...runSummary.shape,
      errorCode: z.string().nullable(),
      errorMessage: z.string().nullable(),
      assistantMessageId: z.string().nullable(),
    })
    .optional(),
  activity: z.unknown().nullable().optional(),
  basis: z.enum(["live", "settled"]).optional(),
  tasks: page(taskSummary, 50).optional(),
  task: taskDetail.optional(),
  approvals: page(approvalSummary, 50).optional(),
  leases: page(leaseSummary, 50).optional(),
  blockers: page(taskBlocker, 50).optional(),
});
export type ObserveResponse = z.infer<typeof observeResponseSchema>;

export const watchResponseSchema = z.strictObject({
  action: z.enum(["enabled", "updated", "stopped"]),
  projectId: z.string(),
  target: z.strictObject({ chatId, kind: chatKind, title: z.string().nullable() }),
  active: z.boolean(),
  intervalSeconds: z.number().int().min(60).max(86400),
});
export type WatchResponse = z.infer<typeof watchResponseSchema>;

export const loadSkillResponseSchema = z.strictObject({
  name: skillNameSchema,
  description: z.string(),
  content: z.string(),
});
export type LoadSkillResponse = z.infer<typeof loadSkillResponseSchema>;

export type AssistantResponse = ObserveResponse | WatchResponse | LoadSkillResponse;
