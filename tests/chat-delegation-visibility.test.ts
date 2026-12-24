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
const { completeDelegation, dispatchDelegation } = await import("../src/domain/delegation");
const { listChatUnread, markChatRead } = await import("../src/domain/chat-read");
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
