import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { AGENT_SIDE } from "../contracts/agent-execution";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { currentHistoryRevision } from "./chat-history";
import { agentInstance, agentRun, agentRunInput, chat, message } from "../db/schema";
import type { MessageSkillSpan } from "../contracts/skill";
import type { ProjectContext } from "./access";
import { allocateRunFor } from "./agent-run";
import { assistantSource, chatSidePrincipal } from "./assistant";
import { AssistantError } from "./assistant-errors";
import { signalSchedulerChange } from "./scheduler-signal";
import { writeMessageSkills } from "./message-skill";
import { attachInvokedSkills, invokedHumanSkillNames } from "./assistant-skill";

type Run = typeof agentRun.$inferSelect;

function enqueueInput(
  source: Run,
  body: string,
  side: Run["side"],
  now: Date,
  skills: readonly MessageSkillSpan[] = [],
) {
  const senderId =
    side === AGENT_SIDE.working
      ? `${source.id}:${createHash("sha256").update(body).digest("hex")}`
      : source.id;
  const inserted = db
    .insert(message)
    .values({
      id: newId(ID_PREFIXES.message),
      chatId: source.chatId,
      historyRevision: currentHistoryRevision(source.chatId),
      senderKind: "assistant_work_input",
      senderId,
      body,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: message.id })
    .get();
  if (!inserted) {
    const previous = db
      .select({ runId: agentRunInput.runId, body: message.body })
      .from(message)
      .innerJoin(agentRunInput, eq(agentRunInput.messageId, message.id))
      .where(
        and(
          eq(message.chatId, source.chatId),
          eq(message.senderKind, "assistant_work_input"),
          eq(message.senderId, senderId),
        ),
      )
      .get();
    if (!previous || (side === AGENT_SIDE.working && previous.body !== body))
      throw new AssistantError("conflict", "本轮交办已经提交");
    return { runId: previous.runId };
  }
  if (skills.length) writeMessageSkills(source.chatId, inserted.id, skills);
  const run = allocateRunFor(
    {
      instanceId: source.instanceId,
      chatId: source.chatId,
      projectId: source.projectId,
      side,
      ...(side === AGENT_SIDE.working ? { originRunId: source.id } : {}),
    },
    source.requestId,
    now,
  );
  db.insert(agentRunInput)
    .values({ runId: run.id, messageId: inserted.id, disposition: "pending" })
    .run();
  return { runId: run.id };
}

export function dispatchAssistantWork(runId: string, body: string, ctx: ProjectContext) {
  if (!body.trim()) throw new AssistantError("conflict", "交办内容不能为空");
  const result = sqlite
    .transaction(() => {
      const { run } = chatSidePrincipal(runId, ctx.userId, ctx.requestId, { watch: true });
      if (ctx.agent && ctx.agent.runId !== run.id) throw new AssistantError("forbidden");
      const { profile } = assistantSource(run.chatId, {
        userId: ctx.userId,
        requestId: ctx.requestId,
      });
      if (profile.purpose !== "assistant") throw new AssistantError("forbidden");
      const attached = attachInvokedSkills(body.trim(), invokedHumanSkillNames(run.id));
      return enqueueInput(run, attached.body, AGENT_SIDE.working, new Date(), attached.spans);
    })
    .immediate();
  signalSchedulerChange();
  return result;
}

export function isAssistantWorkingDm(source: Run): boolean {
  if (source.side !== AGENT_SIDE.working) return false;
  const current = db.select().from(chat).where(eq(chat.id, source.chatId)).get();
  if (current?.kind !== "dm" || current.ownerKind !== "human" || current.archivedAt) return false;
  const instance = db
    .select()
    .from(agentInstance)
    .where(eq(agentInstance.id, source.instanceId))
    .get();
  if (!instance || instance.chatId !== current.id || instance.projectId !== current.projectId)
    return false;
  const ctx = { userId: current.ownerId, requestId: source.requestId };
  try {
    const { profile } = assistantSource(current.id, ctx);
    return profile.purpose === "assistant" && instance.agentProfileId === profile.id;
  } catch (error) {
    if (error instanceof AssistantError && error.code === "not_found") return false;
    throw error;
  }
}

export function relayAssistantWork(source: Run, summary: string, now: Date, question = false) {
  if (!isAssistantWorkingDm(source)) return;
  const state = question ? "需要 Human 回答" : source.status;
  const body = `这是你自己的工作侧回传。工作记录 ${source.id}，状态 ${state}。请主动向 Human 回复一次，全文可在对应工作记录展开查看。\n${summary.slice(-1200)}`;
  enqueueInput(source, body, AGENT_SIDE.chat, now);
}
