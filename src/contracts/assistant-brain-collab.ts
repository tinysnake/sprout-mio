import { z } from "zod";
import {
  assistantBrainAttemptSchema,
  assistantBrainResultRecordSchema,
  assistantBrainSteerSchema,
  assistantBrainTaskSchema,
  assistantBrainTimestampSchema,
  assistantBrainUsageSchema,
} from "./assistant-brain";
import { appIdPattern, ID_PREFIXES } from "./ids";

const projectId = z.string().regex(appIdPattern(ID_PREFIXES.project));
const collabChatId = z.string().regex(appIdPattern(ID_PREFIXES.collab));
const brainTaskId = z.string().regex(appIdPattern(ID_PREFIXES.assistantBrainTask));

export const assistantBrainCollabInputSchema = z.strictObject({
  projectId,
  collabChatId,
});
export type AssistantBrainCollabInput = z.infer<typeof assistantBrainCollabInputSchema>;

export const cancelAssistantBrainCollabTaskInputSchema = z.strictObject({
  projectId,
  collabChatId,
  taskId: brainTaskId,
});
export type CancelAssistantBrainCollabTaskInput = z.infer<
  typeof cancelAssistantBrainCollabTaskInputSchema
>;

/** 任务记录只公开状态与可核对的工作事实；内部 context、运行凭证与推理过程不进入读模型。 */
export const assistantBrainCollabAttemptSchema = z.strictObject({
  attemptNumber: assistantBrainAttemptSchema.shape.attemptNumber,
  status: assistantBrainAttemptSchema.shape.status,
  phase: assistantBrainAttemptSchema.shape.phase,
  model: assistantBrainAttemptSchema.shape.model,
  effort: assistantBrainAttemptSchema.shape.effort,
  usage: assistantBrainUsageSchema,
  errorCode: assistantBrainAttemptSchema.shape.errorCode,
  errorMessage: assistantBrainAttemptSchema.shape.errorMessage,
  startedAt: assistantBrainTimestampSchema,
  finishedAt: assistantBrainTimestampSchema.nullable(),
});
export type AssistantBrainCollabAttempt = z.infer<typeof assistantBrainCollabAttemptSchema>;

export const assistantBrainCollabTaskSchema = assistantBrainTaskSchema
  .omit({ context: true, brainId: true })
  .extend({
    steers: z.array(assistantBrainSteerSchema.omit({ taskId: true })),
    attempts: z.array(assistantBrainCollabAttemptSchema),
    result: assistantBrainResultRecordSchema.nullable(),
  });
export type AssistantBrainCollabTask = z.infer<typeof assistantBrainCollabTaskSchema>;

export const ASSISTANT_BRAIN_COLLAB_STATES = ["idle", "processing", "queued"] as const;
export type AssistantBrainCollabState = (typeof ASSISTANT_BRAIN_COLLAB_STATES)[number];

export const assistantBrainCollabViewSchema = z.strictObject({
  projectId,
  collabChatId,
  assistantChatId: z.string().regex(appIdPattern(ID_PREFIXES.chat)),
  assistantProfileId: z.string().regex(appIdPattern(ID_PREFIXES.agentProfile)),
  assistantName: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(80),
  state: z.enum(ASSISTANT_BRAIN_COLLAB_STATES),
  tasks: z.array(assistantBrainCollabTaskSchema),
});
export type AssistantBrainCollabView = z.infer<typeof assistantBrainCollabViewSchema>;

export function assistantBrainCollabState(
  tasks: readonly Pick<AssistantBrainCollabTask, "status">[],
): AssistantBrainCollabState {
  if (tasks.some((task) => task.status === "running" || task.status === "retrying")) {
    return "processing";
  }
  if (tasks.some((task) => task.status === "queued")) return "queued";
  return "idle";
}

export function assistantBrainCollabStatusLabel(input: {
  state: AssistantBrainCollabState;
  queuedCount: number;
}): string {
  if (input.state === "processing") return "处理中";
  if (input.state === "queued") return `排队 ${input.queuedCount}`;
  return "空闲";
}
