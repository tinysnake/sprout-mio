import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

process.env.DATABASE_URL = join(mkdtempSync(join(tmpdir(), "child-sessions-")), "child.sqlite");
const { createCrewChat, crewInput } = await import("./fixtures/crew-chat");
const { migrateDatabase } = await import("../src/db/migrate");
const { db, sqlite } = await import("../src/db");
const { ID_PREFIXES, newId } = await import("../src/contracts/ids");
const { createProject } = await import("../src/domain/project");
const { addProjectMember, createAgentProfile, getAgentProfile } =
  await import("../src/domain/agent");
const { createDirectChat, sendMessage } = await import("../src/domain/chat");
const { createThread } = await import("../src/domain/thread");
const { dispatchDelegation } = await import("../src/domain/delegation");
const { listChildSessions } = await import("../src/domain/child-sessions");
const { agentRun, chat } = await import("../src/db/schema");
type ProjectContext = import("../src/domain/access").ProjectContext;

migrateDatabase();
const userId = "usr_child_owner";
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(userId, "Owner", "{{EMAIL_child_sessions}}");
const human: ProjectContext = { userId, requestId: newId(ID_PREFIXES.request) };
const project = createProject({ name: "Child Sessions" }, human);
const lead = createAgentProfile({ name: "Lead", persona: "", harness: "pi" }, human);
const worker = createAgentProfile({ name: "Worker", persona: "", harness: "pi" }, human);
const other = createAgentProfile({ name: "Other", persona: "", harness: "pi" }, human);
const assistant = getAgentProfile(project.leadProfileId!, human);
for (const agent of [lead, worker, other]) addProjectMember(project.id, agent.id, human);
const crew = createCrewChat(
  project.id,
  crewInput({
    projectId: project.id,
    title: "Child Crew",
    members: [
      { kind: "human", id: userId },
      { kind: "agent", id: assistant.id },
      { kind: "agent", id: lead.id },
      { kind: "agent", id: worker.id },
      { kind: "agent", id: other.id },
    ],
    initialOwner: { kind: "agent", id: assistant.id },
  }),
  { kind: "human", userId, ctx: human },
);

function readInstanceId(chatId: string, agentProfileId: string): string {
  const row = sqlite
    .prepare("SELECT id FROM agent_instance WHERE chat_id = ? AND agent_profile_id = ?")
    .get(chatId, agentProfileId) as { id: string } | undefined;
  if (!row) throw new Error("instance missing");
  return row.id;
}

function workerContextFor(chatId: string, agentProfileId: string): ProjectContext {
  const run = db
    .select()
    .from(agentRun)
    .where(eq(agentRun.chatId, chatId))
    .all()
    .find(
      (item: typeof agentRun.$inferSelect) =>
        item.instanceId === readInstanceId(chatId, agentProfileId),
    );
  if (!run) throw new Error("run missing");
  return {
    userId,
    requestId: newId(ID_PREFIXES.request),
    agent: { agentProfileId, instanceId: run.instanceId, runId: run.id },
  };
}

describe("Child session rails", () => {
  it("lists only direct topics and delegations, and topics stay leaves", () => {
    const topic = createThread({ parentChatId: crew.id }, human);
    db.update(chat).set({ archivedAt: new Date() }).where(eq(chat.id, topic.chat.id)).run();
    const parent = dispatchDelegation(
      {
        chatId: crew.id,
        workerProfileId: worker.id,
        request: "父委派",
        clientRequestId: "child-parent-1",
      },
      human,
    );
    const parentWorker = workerContextFor(parent.childChatId, worker.id);
    const nested = dispatchDelegation(
      {
        chatId: parent.childChatId,
        workerProfileId: other.id,
        request: "子委派",
        clientRequestId: "child-nested-1",
      },
      parentWorker,
    );
    const rootRail = listChildSessions({ projectId: project.id, chatId: crew.id }, human);
    expect(rootRail.topics.map((card) => card.chatId)).toEqual([topic.chat.id]);
    expect(rootRail.topics[0]?.archivedAt).not.toBeNull();
    expect(rootRail.delegations.active.map((card) => card.childChatId)).toEqual([
      parent.childChatId,
    ]);
    expect(rootRail.delegations.active.map((card) => card.childChatId)).not.toContain(
      nested.childChatId,
    );
    const nestedRail = listChildSessions(
      { projectId: project.id, chatId: parent.childChatId },
      parentWorker,
    );
    expect(nestedRail.topics).toEqual([]);
    expect(nestedRail.delegations.active.map((card) => card.childChatId)).toEqual([
      nested.childChatId,
    ]);
    const dm = createDirectChat(project.id, lead.id, human);
    const dmTopic = createThread({ parentChatId: dm.chat.id }, human);
    sendMessage(dm.chat.id, { senderKind: "human", senderId: userId, body: "DM 话题锚点" }, human);
    const dmRail = listChildSessions({ projectId: project.id, chatId: dm.chat.id }, human);
    expect(dmRail.topics.map((card) => card.chatId)).toEqual([dmTopic.chat.id]);
    expect(dmRail.delegations.active).toEqual([]);
    expect(() => createThread({ parentChatId: parent.childChatId }, human)).toThrow(
      /只能从 DM 或 Crew 开启话题/,
    );
    const assistantDm = createDirectChat(project.id, assistant.id, human);
    const assistantTopic = createThread({ parentChatId: assistantDm.chat.id }, human);
    expect(assistantTopic.chat.kind).toBe("thread");
    const assistantRail = listChildSessions(
      { projectId: project.id, chatId: assistantDm.chat.id },
      human,
    );
    expect(assistantRail.topics.map((card) => card.chatId)).toEqual([assistantTopic.chat.id]);
    expect(assistantRail.delegations.active).toEqual([]);
  });
});
