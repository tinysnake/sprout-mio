import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "chat-delegation-visibility-"));
process.env.DATABASE_URL = join(directory, "visibility.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createCrewChat, crewInput } = await import("./fixtures/crew-chat");
const { createProject } = await import("../src/domain/project");
const { addProjectMember, createAgentProfile } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const tasks = await import("../src/domain/task");
const { completeDelegation, dispatchDelegation } = await import("../src/domain/delegation");
const { listChatUnread, markChatRead } = await import("../src/domain/chat-read");
const { listChildSessions } = await import("../src/domain/child-sessions");
const { getThread, readChat, createThread } = await import("../src/domain/thread");
import type { ProjectContext } from "../src/domain/access";

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

const userId = "usr_visibility_human";
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(userId, "Human", "visibility@test.example");
const human: ProjectContext = { userId, requestId: "req_visibility_123" };
const project = createProject({ name: "Visibility Project" }, human);
const lead = createAgentProfile({ name: "Lead", persona: "", harness: "pi" }, human);
const worker = createAgentProfile({ name: "Worker", persona: "", harness: "pi" }, human);
for (const profile of [lead, worker]) addProjectMember(project.id, profile.id, human);

function makeCrew(targetProjectId: string, title: string) {
  return createCrewChat(
    targetProjectId,
    crewInput({
      projectId: targetProjectId,
      title,
      members: [
        { kind: "human", id: userId },
        { kind: "agent", id: lead.id },
        { kind: "agent", id: worker.id },
      ],
      initialOwner: { kind: "agent", id: lead.id },
    }),
    { kind: "human", userId, ctx: human },
  );
}

function workerContext(delegationId: string): ProjectContext {
  const childChatId = (
    sqlite
      .prepare("SELECT child_chat_id AS child FROM delegation WHERE id=?")
      .get(delegationId) as { child: string }
  ).child;
  const instance = sqlite
    .prepare("SELECT id FROM agent_instance WHERE chat_id=? AND agent_profile_id=?")
    .get(childChatId, worker.id) as { id: string } | undefined;
  if (!instance) throw new Error("worker instance missing");
  const run = sqlite
    .prepare(
      "SELECT id FROM agent_run WHERE chat_id=? AND instance_id=? ORDER BY queued_at DESC LIMIT 1",
    )
    .get(childChatId, instance.id) as { id: string } | undefined;
  if (!run) throw new Error("worker run missing");
  return {
    userId,
    requestId: "req_visibility_worker",
    agent: { agentProfileId: worker.id, instanceId: instance.id, runId: run.id },
  };
}

describe("delegation completion visibility across chat reads", () => {
  it("keeps progress but hides its completion reference when the delegated Chat is archived", () => {
    const crew = makeCrew(project.id, "Task references");
    const delegation = dispatchDelegation(
      {
        chatId: crew.id,
        workerProfileId: worker.id,
        request: "Check progress",
        clientRequestId: "task-reference-work",
      },
      human,
    );
    completeDelegation(
      delegation.delegationId,
      { summary: "Delegated result" },
      workerContext(delegation.delegationId),
    );
    const event = chats
      .listMessages(crew.id, human)
      .find((m) => m.senderKind === "delegation_event")!;
    const { task } = tasks.createTask(
      {
        projectId: project.id,
        title: "Review result",
        description: "Review delegated work",
        constraints: "",
        completionRequirements: "Record progress",
        checklist: [],
      },
      human,
    ).detail;
    const assigned = tasks.assignTask(
      { taskId: task.id, expectedRevision: task.revision, targetChatId: crew.id },
      human,
    ).detail;
    const body = "Reviewed the result";
    const progress = tasks.appendTaskRecord(
      {
        taskId: task.id,
        expectedRevision: assigned.task.revision,
        body,
        referenceMessageId: event.id,
      },
      human,
    ).detail;
    tasks.completeTask({ taskId: task.id, expectedRevision: progress.task.revision }, human);

    function readRecords() {
      const detail = tasks.getTaskDetail(task.id, human);
      const entry = chats.listMessages(crew.id, human).find((m) => m.body === body);
      expect(entry?.body).toBe(body);
      return [
        detail.records[0],
        detail.lastRecord,
        detail.completionRecord,
        detail.completionHistory[0]?.record,
        entry?.taskRecord,
      ];
    }
    for (const record of readRecords()) {
      expect(record).toMatchObject({ taskId: task.id, referenceMessageId: event.id });
    }
    sqlite
      .prepare("UPDATE chat SET archived_at=unixepoch() WHERE id=?")
      .run(delegation.childChatId);
    for (const record of readRecords()) {
      expect(record).toMatchObject({ taskId: task.id, seq: 1 });
      expect.soft(record).not.toHaveProperty("referenceMessageId");
    }
  });

  it("filters hidden and corrupt delegation events before window, counts, and preview while keeping visible ones", () => {
    const crew = makeCrew(project.id, "Visible crew");
    const visibleDelegation = dispatchDelegation(
      {
        chatId: crew.id,
        workerProfileId: worker.id,
        request: "Visible work",
        clientRequestId: "visible-work-1",
      },
      human,
    );
    completeDelegation(
      visibleDelegation.delegationId,
      { summary: "Visible completion summary" },
      workerContext(visibleDelegation.delegationId),
    );
    const visibleMessages = chats.listMessages(crew.id, human);
    const visibleEvent = visibleMessages.find(
      (entry) => entry.senderKind === "delegation_event",
    ) as any;
    expect(visibleEvent).toBeDefined();
    expect(visibleEvent.delegation.delegationId).toBe(visibleDelegation.delegationId);
    expect(visibleEvent.body).toBe("Visible completion summary");
    expect(visibleEvent.delegation.summary).toBe("Visible completion summary");
    const visibleUnread = listChatUnread(project.id, human).find((item) => item.chatId === crew.id);
    expect(visibleUnread).toMatchObject({
      unreadCount: 1,
      lastMessage: { senderLabel: "委派", preview: "Visible completion summary" },
    });
    markChatRead(crew.id, visibleEvent.id, human);

    const hiddenDelegation = dispatchDelegation(
      {
        chatId: crew.id,
        workerProfileId: worker.id,
        request: "Hidden work",
        clientRequestId: "hidden-work-1",
      },
      human,
    );
    // An earlier visible message stays unread while the hidden completion arrives later.
    const visibleEarlierId = "msg_visibility0001";
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,?,?,?,unixepoch())",
      )
      .run(visibleEarlierId, crew.id, "agent", lead.id, "Visible before hidden");
    completeDelegation(
      hiddenDelegation.delegationId,
      { summary: "Hidden completion summary" },
      workerContext(hiddenDelegation.delegationId),
    );
    const hiddenEvent = sqlite
      .prepare(
        "SELECT id,body FROM message WHERE delegation_id=? AND sender_kind='delegation_event'",
      )
      .get(hiddenDelegation.delegationId) as { id: string; body: string };
    sqlite
      .prepare("UPDATE chat SET archived_at=unixepoch() WHERE id=?")
      .run(hiddenDelegation.childChatId);

    // Corrupt references and a delegation owned by another Project are excluded safely.
    const missingDelegationId = "dlg_missing_reference";
    const corruptId = "msg_visibility_corrupt";
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,delegation_id,created_at) VALUES (?,?,?,?,?,?,unixepoch())",
      )
      .run(
        corruptId,
        crew.id,
        "delegation_event",
        missingDelegationId,
        "Corrupt secret summary",
        missingDelegationId,
      );
    const projectB = createProject({ name: "Visibility Project B" }, human);
    for (const profile of [lead, worker]) addProjectMember(projectB.id, profile.id, human);
    const crewB = makeCrew(projectB.id, "Other crew");
    const crossDelegation = dispatchDelegation(
      {
        chatId: crewB.id,
        workerProfileId: worker.id,
        request: "Cross project work",
        clientRequestId: "cross-work-1",
      },
      human,
    );
    const crossMessageId = "msg_visibility_cross";
    sqlite
      .prepare(
        "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,delegation_id,created_at) VALUES (?,?,?,?,?,?,unixepoch())",
      )
      .run(
        crossMessageId,
        crew.id,
        "delegation_event",
        crossDelegation.delegationId,
        "Cross project secret summary",
        crossDelegation.delegationId,
      );

    const forbiddenIds = [
      hiddenDelegation.delegationId,
      hiddenEvent.id,
      corruptId,
      crossMessageId,
      missingDelegationId,
      crossDelegation.delegationId,
    ];
    const forbiddenBodies = [
      "Hidden completion summary",
      "Corrupt secret summary",
      "Cross project secret summary",
    ];
    const assertNoLeak = (value: unknown) => {
      const serialized = JSON.stringify(value);
      for (const text of [...forbiddenIds, ...forbiddenBodies])
        expect(serialized).not.toContain(text);
    };

    const allMessages = chats.listMessages(crew.id, human);
    assertNoLeak(allMessages);
    expect(allMessages.map((entry) => entry.id)).toContain(visibleEvent.id);
    expect(allMessages.map((entry) => entry.body)).toContain("Visible before hidden");
    expect(allMessages.map((entry) => entry.body)).toContain("Visible completion summary");

    // Paginate the ordinary chat window with small pages; hidden completion never occupies a page slot.
    const pagedIds: string[] = [];
    let before: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const window = chats.listMessageWindow(crew.id, human, {
        limit: 2,
        ...(before ? { before } : {}),
      });
      assertNoLeak(window);
      pagedIds.push(...window.messages.map((entry) => entry.id));
      if (!window.hasOlder || !window.olderCursor) break;
      before = window.olderCursor;
    }
    expect(new Set(pagedIds).size).toBe(allMessages.length);
    expect(pagedIds).toContain(visibleEvent.id);
    expect(pagedIds).toContain(visibleEarlierId);
    expect(allMessages.length).toBeLessThanOrEqual(4);

    // Latest unread preview skips the hidden completion and points to the earlier visible message.
    const unreadWithFallback = listChatUnread(project.id, human).find(
      (item) => item.chatId === crew.id,
    );
    expect(unreadWithFallback).toMatchObject({
      unreadCount: 1,
      lastMessage: { senderLabel: "Lead", preview: "Visible before hidden", id: visibleEarlierId },
    });
    assertNoLeak(unreadWithFallback);

    // Once the earlier visible message is read, the hidden completion contributes no unread count.
    expect(markChatRead(crew.id, visibleEarlierId, human)).toEqual({
      chatId: crew.id,
      unreadCount: 0,
    });
    const afterRead = listChatUnread(project.id, human).find((item) => item.chatId === crew.id);
    expect(afterRead).toBeUndefined();
    expect(() => markChatRead(crew.id, hiddenEvent.id, human)).toThrow();
  });
});

describe("hidden delegation completion anchors", () => {
  it("hides archived delegation anchors from topic rails, thread detail, readChat, and createThread", () => {
    const crew = makeCrew(project.id, "Topic crew");
    const delegation = dispatchDelegation(
      {
        chatId: crew.id,
        workerProfileId: worker.id,
        request: "Topic work",
        clientRequestId: "topic-work-1",
      },
      human,
    );
    completeDelegation(
      delegation.delegationId,
      { summary: "Topic completion secret" },
      workerContext(delegation.delegationId),
    );
    const completion = sqlite
      .prepare(
        "SELECT id, body FROM message WHERE delegation_id=? AND sender_kind='delegation_event'",
      )
      .get(delegation.delegationId) as { id: string; body: string };
    const topic = createThread(
      { parentChatId: crew.id, anchorMessageId: completion.id, body: "整理完成消息" },
      human,
    );

    // Visible while the delegation child Chat is active.
    const visibleRail = listChildSessions({ projectId: project.id, chatId: crew.id }, human);
    expect(visibleRail.topics.find((card) => card.chatId === topic.chat.id)).toMatchObject({
      anchorMessageId: completion.id,
      anchorPreview: "Topic completion secret",
    });
    expect(getThread(topic.chat.id, human).anchorMessageId).toBe(completion.id);
    expect(
      readChat({ chatId: crew.id, anchorMessageId: completion.id, limit: 10 }, human).messages.map(
        (row) => row.id,
      ),
    ).toContain(completion.id);

    sqlite
      .prepare("UPDATE chat SET archived_at=unixepoch() WHERE id=?")
      .run(delegation.childChatId);

    const assertNoLeak = (value: unknown) => {
      const serialized = JSON.stringify(value);
      expect(serialized).not.toContain(completion.id);
      expect(serialized).not.toContain("Topic completion secret");
    };
    const hiddenRail = listChildSessions({ projectId: project.id, chatId: crew.id }, human);
    const hiddenTopic = hiddenRail.topics.find((card) => card.chatId === topic.chat.id);
    expect(hiddenTopic).toBeDefined();
    expect(hiddenTopic).toMatchObject({ anchorMessageId: null, anchorPreview: null });
    assertNoLeak(hiddenRail.topics);

    const hiddenThread = getThread(topic.chat.id, human);
    expect(hiddenThread.anchorMessageId).toBeUndefined();
    assertNoLeak(hiddenThread);
    const hiddenDetail = chats.getChat(topic.chat.id, human);
    expect(hiddenDetail.thread?.anchorMessageId).toBeUndefined();
    assertNoLeak(hiddenDetail);

    expect(() =>
      readChat({ chatId: crew.id, anchorMessageId: completion.id, limit: 10 }, human),
    ).toThrow(/消息不存在/);
    expect(() =>
      readChat({ chatId: crew.id, anchorMessageId: "msg_missing_anchor", limit: 10 }, human),
    ).toThrow(/消息不存在/);
    expect(() =>
      createThread(
        { parentChatId: crew.id, anchorMessageId: completion.id, body: "伪造话题" },
        human,
      ),
    ).toThrow(/锚点消息不存在/);
    expect(() =>
      createThread(
        { parentChatId: crew.id, anchorMessageId: "msg_missing_anchor", body: "不存在锚点" },
        human,
      ),
    ).toThrow(/锚点消息不存在/);
    // The hidden message still is not in ordinary history after the failed anchor attempts.
    assertNoLeak(readChat({ chatId: crew.id, limit: 20 }, human));
  });
});
