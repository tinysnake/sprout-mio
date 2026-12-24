import { and, desc, eq } from "drizzle-orm";
import {
  assistantBrainCollabState,
  assistantBrainCollabStatusLabel,
  assistantBrainCollabViewSchema,
  type AssistantBrainCollabView,
} from "../contracts/assistant-brain-collab";
import type { CollabEntryCard } from "../contracts/collab";
import { db } from "../db";
import {
  agentInstance,
  agentProfile,
  assistantBrain,
  assistantBrainTask,
  chat,
  collabParticipant,
} from "../db/schema";
import type { AssistantBrainTask } from "../contracts/assistant-brain";
import { assertProjectAccess, type ProjectContext } from "./access";
import {
  AssistantBrainError,
  cancelAssistantBrainTask,
  getAssistantBrainResultForTask,
  listAssistantBrainAttempts,
  listAssistantBrainSteers,
  listAssistantBrainTasks,
} from "./assistant-brain";

type AssistantDm = {
  chat: typeof chat.$inferSelect;
  profile: typeof agentProfile.$inferSelect;
};

function readHumanAssistantDm(assistantChatId: string, ctx: ProjectContext): AssistantDm {
  if (ctx.agent) throw new AssistantBrainError("conflict", "只有人类可以查看或取消大脑任务");
  const row = db
    .select({ chat, profile: agentProfile })
    .from(chat)
    .innerJoin(agentInstance, eq(agentInstance.chatId, chat.id))
    .innerJoin(agentProfile, eq(agentProfile.id, agentInstance.agentProfileId))
    .where(
      and(
        eq(chat.id, assistantChatId),
        eq(chat.kind, "dm"),
        eq(chat.ownerKind, "human"),
        eq(chat.ownerId, ctx.userId),
        eq(agentProfile.chatSideEnabled, true),
      ),
    )
    .get();
  if (!row) throw new AssistantBrainError("not_found", "助理会话不存在");
  return row;
}

function publicTask(task: AssistantBrainTask) {
  return {
    id: task.id,
    sequence: task.sequence,
    status: task.status,
    brief: task.brief,
    model: task.model,
    effort: task.effort,
    attemptCount: task.attemptCount,
    usage: task.usage,
    errorCode: task.errorCode,
    errorMessage: task.errorMessage,
    cancelReason: task.cancelReason,
    queuedAt: task.queuedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    nextAttemptAt: task.nextAttemptAt,
    updatedAt: task.updatedAt,
    steers: listAssistantBrainSteers(task.id).map((steer) => ({
      id: steer.id,
      sequence: steer.sequence,
      body: steer.body,
      createdAt: steer.createdAt,
    })),
    attempts: listAssistantBrainAttempts(task.id).map((attempt) => ({
      attemptNumber: attempt.attemptNumber,
      status: attempt.status,
      phase: attempt.phase,
      model: attempt.model,
      effort: attempt.effort,
      usage: attempt.usage,
      errorCode: attempt.errorCode,
      errorMessage: attempt.errorMessage,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
    })),
    result: getAssistantBrainResultForTask(task.id),
  };
}

function readCollab(projectId: string, collabChatId: string, ctx: ProjectContext) {
  assertProjectAccess(ctx, projectId);
  const collab = db
    .select()
    .from(chat)
    .where(
      and(
        eq(chat.id, collabChatId),
        eq(chat.projectId, projectId),
        eq(chat.kind, "collab"),
        eq(chat.collabKind, "brain"),
      ),
    )
    .get();
  if (!collab) throw new AssistantBrainError("not_found", "大脑协作记录不存在");
  const candidates: AssistantDm[] = db
    .select({ chat, profile: agentProfile })
    .from(collabParticipant)
    .innerJoin(chat, eq(chat.id, collabParticipant.entryChatId))
    .innerJoin(agentInstance, eq(agentInstance.chatId, chat.id))
    .innerJoin(agentProfile, eq(agentProfile.id, agentInstance.agentProfileId))
    .where(
      and(
        eq(collabParticipant.collabChatId, collabChatId),
        eq(collabParticipant.endpointKind, "agent"),
        eq(collabParticipant.projectId, projectId),
        eq(chat.projectId, projectId),
        eq(chat.kind, "dm"),
        eq(chat.ownerKind, "human"),
        eq(chat.ownerId, ctx.userId),
        eq(agentProfile.chatSideEnabled, true),
      ),
    )
    .all();
  const assistant = candidates.find(
    (row) => readHumanAssistantDm(row.chat.id, ctx).chat.id === row.chat.id,
  );
  if (!assistant) throw new AssistantBrainError("not_found", "大脑协作记录不存在");
  return { collab, assistant };
}

function buildView(
  projectId: string,
  collab: typeof chat.$inferSelect,
  assistant: AssistantDm,
): AssistantBrainCollabView {
  const tasks = listAssistantBrainTasks(assistant.chat.id).map(publicTask);
  return assistantBrainCollabViewSchema.parse({
    projectId,
    collabChatId: collab.id,
    assistantChatId: assistant.chat.id,
    assistantProfileId: assistant.profile.id,
    assistantName: assistant.profile.name,
    title: collab.title ?? "大脑",
    state: assistantBrainCollabState(tasks),
    tasks,
  });
}

export function getAssistantBrainCollabView(
  input: { projectId: string; collabChatId: string },
  ctx: ProjectContext,
): AssistantBrainCollabView {
  const { collab, assistant } = readCollab(input.projectId, input.collabChatId, ctx);
  return buildView(input.projectId, collab, assistant);
}

export function cancelAssistantBrainCollabTask(
  input: { projectId: string; collabChatId: string; taskId: string },
  ctx: ProjectContext,
  now = new Date(),
): AssistantBrainCollabView {
  const { collab, assistant } = readCollab(input.projectId, input.collabChatId, ctx);
  if (assistant.chat.archivedAt) {
    throw new AssistantBrainError("conflict", "助理会话已归档，不能再取消大脑任务");
  }
  const task = db
    .select({ id: assistantBrainTask.id })
    .from(assistantBrainTask)
    .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainTask.brainId))
    .where(
      and(
        eq(assistantBrainTask.id, input.taskId),
        eq(assistantBrain.assistantChatId, assistant.chat.id),
      ),
    )
    .get();
  if (!task) throw new AssistantBrainError("not_found", "大脑任务不存在");
  cancelAssistantBrainTask(task.id, "user", now);
  return buildView(input.projectId, collab, assistant);
}

/** 助理 DM 右栏的稳定「大脑」协作卡片；普通协作不依赖或替代它。 */
export function listAssistantBrainCollabCards(
  projectId: string,
  entryChatId: string,
  ctx: ProjectContext,
): CollabEntryCard[] {
  if (ctx.agent) return [];
  const entry = db.select().from(chat).where(eq(chat.id, entryChatId)).get();
  if (
    !entry ||
    entry.projectId !== projectId ||
    entry.kind !== "dm" ||
    entry.ownerKind !== "human" ||
    entry.ownerId !== ctx.userId
  )
    return [];
  const rows: Array<{
    chat: typeof chat.$inferSelect;
    participant: typeof collabParticipant.$inferSelect;
  }> = db
    .select({ chat, participant: collabParticipant })
    .from(collabParticipant)
    .innerJoin(chat, eq(chat.id, collabParticipant.collabChatId))
    .where(
      and(
        eq(collabParticipant.projectId, projectId),
        eq(collabParticipant.entryChatId, entryChatId),
        eq(chat.projectId, projectId),
        eq(chat.kind, "collab"),
        eq(chat.collabKind, "brain"),
      ),
    )
    .orderBy(desc(chat.updatedAt))
    .all();
  return rows.map(({ chat: collab, participant }) => {
    const tasks: Array<{ status: (typeof assistantBrainTask.$inferSelect)["status"] }> = db
      .select({ status: assistantBrainTask.status })
      .from(assistantBrainTask)
      .innerJoin(assistantBrain, eq(assistantBrain.id, assistantBrainTask.brainId))
      .where(eq(assistantBrain.assistantChatId, entryChatId))
      .all();
    const state = assistantBrainCollabState(tasks);
    const queuedCount = tasks.filter((task) => task.status === "queued").length;
    return {
      chatId: collab.id,
      projectId,
      kind: "brain",
      title: collab.title ?? "大脑",
      participantSide: participant.side,
      counterpartLabel: assistantBrainCollabStatusLabel({ state, queuedCount }),
      updatedAt: collab.updatedAt.toISOString(),
      lastMessagePreview: null,
      lastDeliveryStatus: null,
    };
  });
}
