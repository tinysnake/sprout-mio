import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "chat-side-stage2-"));
process.env.DATABASE_URL = join(directory, "observe.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { allocateRunFor } = await import("../src/domain/agent-run");
const { observeProject } = await import("../src/domain/assistant-observe");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const { mutateTask } = await import("../src/domain/task");
const { applyAssistantWatch } = await import("../src/domain/assistant-watch-control");
const { watchInputSchema } = await import("../src/contracts/assistant");
const { observeResponseSchema } = await import("../src/contracts/assistant-response");
const { AssistantError } = await import("../src/domain/assistant-errors");

const ctx = { userId: "observe-human", requestId: "req_00000001" };
const now = new Date("2026-12-01T10:00:00.000Z");
for (const [id, name, email] of [
  [ctx.userId, "Human", "observe@test.example"],
  ["other-human", "Other", "other-observe@test.example"],
] as const)
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(id, name, email);

const project = createProject(
  { name: "Observe Alpha", description: "Alpha config", agentPrompt: "Alpha instructions" },
  ctx,
);
const otherProject = createProject(
  { name: "Other Beta" },
  { userId: "other-human", requestId: "req_other" },
);
const worker = createAgentProfile({ name: "Worker", description: "Does work" }, ctx);
const helper = createAgentProfile({ name: "Helper", description: "Assists" }, ctx);
const fresh = createAgentProfile({ name: "Fresh" }, ctx);
const archivedAgent = createAgentProfile({ name: "Archived Agent" }, ctx);
for (const profile of [worker, helper, fresh, archivedAgent])
  addProjectMember(project.id, profile.id, ctx);
const helperDmDetail = chats.createDirectChat(project.id, helper.id, ctx);
const helperDm = helperDmDetail.chat;
const workerDm = chats.createDirectChat(project.id, worker.id, ctx).chat;
const archivedAgentDm = chats.createDirectChat(project.id, archivedAgent.id, ctx).chat;
sqlite
  .prepare("UPDATE chat SET archived_at=? WHERE id=?")
  .run(Math.floor(now.getTime() / 1000), archivedAgentDm.id);

function insertChat(
  id: string,
  input: {
    projectId?: string;
    kind: "dm" | "crew" | "delegation" | "thread" | "collab";
    title?: string;
    parentCrewChatId?: string;
    collabKind?: "agent";
    createdBy?: string;
    archived?: boolean;
    updatedAt?: number;
  },
) {
  sqlite
    .prepare(
      `INSERT INTO chat(id,project_id,kind,collab_kind,title,parent_crew_chat_id,archived_at,owner_kind,owner_id,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,'human',?,?,?,?)`,
    )
    .run(
      id,
      input.projectId ?? project.id,
      input.kind,
      input.collabKind ?? null,
      input.title ?? null,
      input.parentCrewChatId ?? null,
      input.archived ? Math.floor(now.getTime() / 1000) : null,
      input.createdBy ?? ctx.userId,
      input.createdBy ?? ctx.userId,
      Math.floor(now.getTime() / 1000),
      Math.floor((input.updatedAt ?? now.getTime()) / 1000),
    );
}

const crewId = "cnv_observecrew0001";
insertChat(crewId, { kind: "crew", title: "Crew" });
const delegationId = "cnv_observedel00001";
insertChat(delegationId, {
  kind: "delegation",
  parentCrewChatId: crewId,
  title: "Direct delegation",
});
sqlite
  .prepare(
    `INSERT INTO delegation(id,project_id,parent_crew_chat_id,child_chat_id,dispatch_lead_profile_id,crew_epoch,worker_profile_id,request_summary,status,client_request_id,terminal_summary,updated_at)
     VALUES (?,?,?,?,?,0,?,?,?,'legacy-req-1',?,?)`,
  )
  .run(
    "dlg_observe000001",
    project.id,
    crewId,
    delegationId,
    worker.id,
    worker.id,
    "Do alpha",
    "blocked",
    "Waiting for resource",
    Math.floor(now.getTime() / 1000),
  );
const delegationInstance = chats.ensureInstance(delegationId, worker.id, ctx);
const delegationRun = allocateRunFor(
  { instanceId: delegationInstance.id, chatId: delegationId, projectId: project.id },
  "req_delegation_run",
  now,
);
const grandchildId = "cnv_observedel00002";
insertChat(grandchildId, {
  kind: "delegation",
  parentCrewChatId: delegationId,
  title: "Nested delegation",
});
sqlite
  .prepare(
    `INSERT INTO delegation(id,project_id,parent_crew_chat_id,child_chat_id,dispatch_lead_profile_id,crew_epoch,worker_profile_id,request_summary,status,client_request_id,updated_at)
     VALUES (?,?,?,?,?,0,?,?,?,?,?)`,
  )
  .run(
    "dlg_observe000002",
    project.id,
    delegationId,
    grandchildId,
    worker.id,
    fresh.id,
    "Nested",
    "queued",
    "legacy-req-2",
    Math.floor(now.getTime() / 1000),
  );
const helperBlockedDelegationId = "cnv_observehdel00001";
insertChat(helperBlockedDelegationId, {
  kind: "delegation",
  parentCrewChatId: helperDm.id,
  title: "Task blocker",
});
sqlite
  .prepare(
    `INSERT INTO delegation(id,project_id,parent_crew_chat_id,child_chat_id,dispatch_lead_profile_id,crew_epoch,worker_profile_id,request_summary,status,client_request_id,terminal_summary,updated_at)
     VALUES (?,?,?,?,?,0,?,?,?,'legacy-req-3',?,?)`,
  )
  .run(
    "dlg_observe000003",
    project.id,
    helperDm.id,
    helperBlockedDelegationId,
    worker.id,
    worker.id,
    "Blocked work",
    "blocked",
    "Blocked reason",
    Math.floor(now.getTime() / 1000),
  );
const archivedCrewId = "cnv_observecrew0099";
insertChat(archivedCrewId, { kind: "crew", title: "Archived Crew", archived: true });
const orphanDelegationId = "cnv_00000009";
insertChat(orphanDelegationId, {
  kind: "delegation",
  parentCrewChatId: archivedCrewId,
  title: "Visible orphan",
});
sqlite
  .prepare(
    `INSERT INTO delegation(id,project_id,parent_crew_chat_id,child_chat_id,dispatch_lead_profile_id,crew_epoch,worker_profile_id,request_summary,status,client_request_id,terminal_summary,updated_at)
     VALUES (?,?,?,?,?,0,?,?,?,'legacy-req-orphan',?,?)`,
  )
  .run(
    "dlg_observe000009",
    project.id,
    archivedCrewId,
    orphanDelegationId,
    worker.id,
    worker.id,
    "Orphan work",
    "blocked",
    "Archived parent blocked summary",
    Math.floor(now.getTime() / 1000),
  );
const threadId = "cnv_observethr00001";
insertChat(threadId, { kind: "thread", title: "Thread" });
sqlite
  .prepare(
    "INSERT INTO chat_thread(chat_id,project_id,parent_chat_id,agent_profile_id,last_activity_at) VALUES (?,?,?,?,?)",
  )
  .run(threadId, project.id, workerDm.id, worker.id, Math.floor(now.getTime() / 1000));
const collabId = "cnv_observecollab1";
insertChat(collabId, { kind: "collab", collabKind: "agent", title: "Shared collaboration" });
sqlite
  .prepare(
    "INSERT INTO collab_participant(id,collab_chat_id,project_id,side,endpoint_kind,endpoint_profile_id,entry_chat_id) VALUES (?,?,?,?,?,?,?)",
  )
  .run("sep_observe000001", collabId, project.id, "initiator", "agent", helper.id, helperDm.id);
sqlite
  .prepare(
    "INSERT INTO collab_participant(id,collab_chat_id,project_id,side,endpoint_kind,endpoint_profile_id,entry_chat_id) VALUES (?,?,?,?,?,?,?)",
  )
  .run("sep_observe000002", collabId, project.id, "target", "agent", worker.id, workerDm.id);
const archivedId = "cnv_observearch0001";
insertChat(archivedId, { kind: "dm", title: "Archived", archived: true });
const otherChatId = "cnv_observeother01";
insertChat(otherChatId, {
  kind: "dm",
  title: "Other project chat",
  projectId: otherProject.id,
  createdBy: "other-human",
});

for (let index = 0; index < 24; index += 1)
  insertChat(`cnv_observemany${String(index).padStart(4, "0")}`, {
    kind: "dm",
    title: `Extra ${index}`,
    updatedAt: now.getTime() - index * 1000,
  });

// Long bodies and enough messages to exercise chat paging and text budgets.
for (let index = 0; index < 25; index += 1)
  chats.sendMessage(
    helperDm.id,
    {
      senderKind: "human",
      senderId: ctx.userId,
      body: `message-${index} ${"x".repeat(4500)}`,
    },
    ctx,
  );
const helperRuns = sqlite
  .prepare("SELECT id, instance_id FROM agent_run WHERE chat_id=? ORDER BY queued_at DESC,id DESC")
  .all(helperDm.id) as { id: string; instance_id: string }[];
chats.sendMessage(
  workerDm.id,
  { senderKind: "human", senderId: ctx.userId, body: "Worker input" },
  ctx,
);
const workerRuns = sqlite
  .prepare("SELECT id FROM agent_run WHERE chat_id=? ORDER BY queued_at DESC,id DESC")
  .all(workerDm.id) as { id: string }[];

// Task list plus an assigned task whose chat carries existing blockers.
const createdTasks: { id: string; title: string; revision: number }[] = [];
for (let index = 0; index < 22; index += 1) {
  const detail = mutateTask(
    "create",
    {
      projectId: project.id,
      title: `Task ${index}`,
      description: index === 0 ? "d".repeat(5000) : undefined,
      checklist: index === 0 ? Array.from({ length: 55 }, (_, i) => `item-${i}`) : undefined,
    },
    ctx,
  ).detail;
  createdTasks.push({
    id: detail.task.id,
    title: detail.task.title,
    revision: detail.task.revision,
  });
}
const specialTask = createdTasks.find((task) => task.title === "Task 0")!;
mutateTask(
  "assign",
  { taskId: specialTask.id, expectedRevision: specialTask.revision, targetChatId: helperDm.id },
  ctx,
);
const proposedTask = createdTasks.find((task) => task.title === "Task 1")!;
const orphanTask = createdTasks.find((task) => task.title === "Task 2")!;
// Existing assigned task whose visible chat is the child of an archived Crew.
sqlite
  .prepare(
    "UPDATE task SET chat_id=?, status='assigned', revision=revision+1, assignment_revision=assignment_revision+1 WHERE id=?",
  )
  .run(orphanDelegationId, orphanTask.id);

const pendingRunId = helperRuns[0].id;
sqlite
  .prepare("UPDATE agent_run SET human_required_at=? WHERE id=?")
  .run(now.getTime(), pendingRunId);
const anchor = chats.listMessages(helperDm.id, ctx)[0];
sqlite
  .prepare(
    `INSERT INTO approval_card(id,project_id,chat_id,anchor_message_id,author_profile_id,author_instance_id,author_run_id,kind,status,title,description,questions,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'[]',?,?)`,
  )
  .run(
    "apc_00000001",
    project.id,
    helperDm.id,
    anchor.id,
    helper.id,
    helperRuns[0].instance_id,
    helperRuns[0].id,
    "blocking",
    "waiting",
    `Approval ${"t".repeat(600)}`,
    "form body should not leak",
    now.getTime(),
    now.getTime(),
  );
function checkSchema(value: unknown) {
  const parsed = observeResponseSchema.safeParse(value);
  if (!parsed.success)
    console.error("SCHEMA_ISSUES", JSON.stringify(parsed.error.issues.slice(0, 12), null, 2));
  expect(parsed.success).toBe(true);
}

function assertNotFound(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AssistantError);
    expect((error as { code: string }).code).toBe("not_found");
    return;
  }
  throw new Error("expected not_found");
}

describe("chat-side stage 2 observe", () => {
  it("resolves the project view with one-level relations, shared collab chatId, cursors and bounded pages", () => {
    const first = observeProject(project.id, ctx, { view: "project" }, now, () => null) as any;
    checkSchema(first);
    expect(first.view).toBe("project");
    expect(first.projectId).toBe(project.id);
    expect(first.observedAt).toBe(now.toISOString());
    expect(first.project).toMatchObject({
      id: project.id,
      name: "Observe Alpha",
      description: "Alpha config",
      agentPrompt: "Alpha instructions",
    });
    expect(first.agents.items.length).toBeLessThanOrEqual(20);
    expect(first.agents.items.map((a: any) => a.agentProfileId)).toContain(fresh.id);
    const agentById = Object.fromEntries(first.agents.items.map((a: any) => [a.agentProfileId, a]));
    expect(agentById[helper.id].dmChatId).toBe(helperDm.id);
    expect(agentById[worker.id].dmChatId).toBe(workerDm.id);
    expect(agentById[fresh.id].dmChatId).toBeNull();
    expect(agentById[archivedAgent.id].dmChatId).toBeNull();
    expect(first.chats.items.length).toBeLessThanOrEqual(20);
    expect(first.chats.hasMore).toBe(true);
    expect(first.chats.nextCursor).toBeTruthy();

    const allChats: any[] = [];
    let cursor: string | null = first.chats.nextCursor;
    allChats.push(...first.chats.items);
    for (let guard = 0; cursor && guard < 10; guard += 1) {
      const page = observeProject(
        project.id,
        ctx,
        { view: "project", chatCursor: cursor },
        now,
        () => null,
      ) as any;
      expect(page.chats.items.length).toBeLessThanOrEqual(20);
      allChats.push(...page.chats.items);
      cursor = page.chats.nextCursor;
    }
    const unique = new Set(allChats.map((c) => c.chatId));
    expect(unique.size).toBe(allChats.length);
    expect(allChats.some((c) => c.chatId === archivedId)).toBe(false);
    expect(allChats.some((c) => c.chatId === otherChatId)).toBe(false);
    expect(JSON.stringify(first)).not.toContain(otherChatId);

    const helperNode =
      first.chats.items.find((c: any) => c.chatId === helperDm.id) ??
      allChats.find((c) => c.chatId === helperDm.id);
    const workerNode =
      first.chats.items.find((c: any) => c.chatId === workerDm.id) ??
      allChats.find((c) => c.chatId === workerDm.id);
    expect(helperNode).toBeTruthy();
    expect(workerNode).toBeTruthy();
    // Ensure nodes are inspected on full first page where present; use direct chat views for child pagination below.
    const helperView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: helperDm.id },
      now,
      () => null,
    ) as any;
    expect(helperView.children.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ chatId: collabId, relation: "collab" })]),
    );
    expect(helperView.children.items.find((c: any) => c.chatId === collabId)).toMatchObject({
      name: "Shared collaboration",
    });
    const workerView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: workerDm.id },
      now,
      () => null,
    ) as any;
    expect(workerView.children.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ chatId: collabId, relation: "collab" }),
        expect.objectContaining({ chatId: threadId, relation: "thread" }),
      ]),
    );
    const crewView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: crewId },
      now,
      () => null,
    ) as any;
    expect(crewView.children.items.map((c: any) => c.chatId)).toEqual([delegationId]);
    expect(JSON.stringify(crewView.children)).not.toContain(grandchildId);
    const delegationView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: delegationId },
      now,
      () => null,
    ) as any;
    expect(delegationView.children.items.map((c: any) => c.chatId)).toEqual([grandchildId]);
    expect(delegationView.parents).toEqual([
      expect.objectContaining({ chatId: crewId, relation: "delegation" }),
    ]);
    checkSchema(delegationView);
    const delegationRunView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: delegationId, runId: delegationRun.id },
      now,
      () => null,
    ) as any;
    checkSchema(delegationRunView);
    expect(delegationRunView.run.runId).toBe(delegationRun.id);
    expect(delegationRunView.parents).toEqual([
      expect.objectContaining({ chatId: crewId, relation: "delegation" }),
    ]);
    const orphanView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: orphanDelegationId },
      now,
      () => null,
    ) as any;
    checkSchema(orphanView);
    expect(orphanView.parents).toEqual([]);
    expect(orphanView.delegations.items).toEqual([]);
    expect(JSON.stringify(orphanView)).not.toContain(archivedCrewId);

    // Cursors are bound to project, view, object and list.
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "project", agentCursor: first.chats.nextCursor },
        now,
        () => null,
      ),
    );
    assertNotFound(() =>
      observeProject(
        otherProject.id,
        { userId: "other-human", requestId: "req_other" },
        { view: "project", chatCursor: first.chats.nextCursor },
        now,
        () => null,
      ),
    );
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "chat", chatId: workerDm.id, childCursor: first.chats.nextCursor },
        now,
        () => null,
      ),
    );
  });

  it("pages chat messages, separates sibling lists, validates run ownership, and bounds text/children", () => {
    const first = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: helperDm.id },
      now,
      () => null,
    ) as any;
    checkSchema(first);
    expect(first.messages.items.length).toBe(20);
    expect(first.messages.hasMore).toBe(true);
    expect(first.messages.nextCursor).toBeTruthy();
    for (const message of first.messages.items) {
      expect(message.body.length).toBeLessThanOrEqual(2001);
      expect(message.truncated).toBe(true);
    }
    const second = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: helperDm.id, messageCursor: first.messages.nextCursor },
      now,
      () => null,
    ) as any;
    expect(second.messages.items.length).toBeGreaterThan(0);
    expect(second.messages.hasMore).toBe(false);
    const ids = new Set(
      [...first.messages.items, ...second.messages.items].map((m: any) => m.messageId),
    );
    expect(ids.size).toBe(first.messages.items.length + second.messages.items.length);
    expect(first.delegations.items.length).toBeLessThanOrEqual(20);
    expect(first.runs.items.length).toBeLessThanOrEqual(10);

    const collabView = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: collabId },
      now,
      () => null,
    ) as any;
    checkSchema(collabView);
    expect(collabView.chat.collabParticipants.map((c: any) => c.chatId).sort()).toEqual(
      [helperDm.id, workerDm.id].sort(),
    );
    expect(first.messages.items[0]).not.toHaveProperty("form");

    assertNotFound(() =>
      observeProject(project.id, ctx, { view: "chat", chatId: archivedId }, now, () => null),
    );
    assertNotFound(() =>
      observeProject(project.id, ctx, { view: "chat", chatId: otherChatId }, now, () => null),
    );
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "chat", chatId: helperDm.id, runId: workerRuns[0].id },
        now,
        () => null,
      ),
    );
    const validRun = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: helperDm.id, runId: helperRuns[0].id },
      now,
      () => ({
        current: {
          id: "step",
          kind: "tool",
          label: "x".repeat(900),
          status: "running",
          detail: "y".repeat(900),
        },
        entries: Array.from({ length: 30 }, (_, i) => ({
          id: `e${i}`,
          kind: "step",
          label: "l",
          status: "done",
        })),
        updatedAt: now.toISOString(),
      }),
    ) as any;
    expect(validRun.basis).toBe("live");
    expect(validRun.activity.entries.length).toBeLessThanOrEqual(10);
    expect(validRun.activity.truncated).toBe(true);
    expect(validRun.activity.current.label.length).toBeLessThanOrEqual(201);
    expect(validRun.activity.current.detail.length).toBeLessThanOrEqual(501);
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "chat", chatId: helperDm.id, runCursor: first.messages.nextCursor },
        now,
        () => null,
      ),
    );
    if (first.runs.nextCursor)
      assertNotFound(() =>
        observeProject(
          project.id,
          ctx,
          { view: "chat", chatId: helperDm.id, messageCursor: first.runs.nextCursor },
          now,
          () => null,
        ),
      );
  });

  it("pages tasks, truncates detail text, and reports existing blockers without sensitive payloads", () => {
    const list = observeProject(project.id, ctx, { view: "task" }, now, () => null) as any;
    checkSchema(list);
    expect(list.tasks.items.length).toBe(20);
    expect(list.tasks.hasMore).toBe(true);
    expect(list.tasks.nextCursor).toBeTruthy();
    const detail = observeProject(
      project.id,
      ctx,
      { view: "task", taskId: specialTask.id },
      now,
      () => null,
    ) as any;
    checkSchema(detail);
    expect(detail.task.title.length).toBeLessThanOrEqual(201);
    expect(detail.task.description.length).toBeLessThanOrEqual(4001);
    expect(detail.task.checklistItems.length).toBe(50);
    expect(detail.task.truncated).toBe(true);
    const kinds = detail.task.blockers.map((b: any) => b.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["delegation_blocked", "approval_blocking", "run_human_required"]),
    );
    expect(detail.task.blockers.every((b: any) => JSON.stringify(b).length < 5000)).toBe(true);
    for (const blocker of detail.task.blockers) {
      expect(blocker).not.toHaveProperty("questions");
      expect(blocker).not.toHaveProperty("answers");
    }
    const orphanTaskDetail = observeProject(
      project.id,
      ctx,
      { view: "task", taskId: orphanTask.id },
      now,
      () => null,
    ) as any;
    checkSchema(orphanTaskDetail);
    expect(orphanTaskDetail.task.chatId).toBe(orphanDelegationId);
    expect(
      orphanTaskDetail.task.blockers.some((b: any) => b.sourceId === "dlg_observe000009"),
    ).toBe(false);
    expect(JSON.stringify(orphanTaskDetail)).not.toContain("Archived parent blocked summary");
    const attention = observeProject(
      project.id,
      ctx,
      { view: "attention" },
      now,
      () => null,
    ) as any;
    checkSchema(attention);
    expect(attention.blockers.items.some((b: any) => b.sourceId === "dlg_observe000009")).toBe(
      false,
    );
    expect(JSON.stringify(attention)).not.toContain("Archived parent blocked summary");
    const proposed = observeProject(
      project.id,
      ctx,
      { view: "task", taskId: proposedTask.id },
      now,
      () => null,
    ) as any;
    expect(proposed.task.blockers.map((b: any) => b.kind)).toContain("awaiting_assignment");

    const otherTask = mutateTask(
      "create",
      { projectId: otherProject.id, title: "Other task" },
      { userId: "other-human", requestId: "req_other" },
    ).detail.task;
    assertNotFound(() =>
      observeProject(project.id, ctx, { view: "task", taskId: otherTask.id }, now, () => null),
    );
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "task", taskCursor: list.tasks.items.length ? "bad" : "bad" },
        now,
        () => null,
      ),
    );
    const next = observeProject(
      project.id,
      ctx,
      { view: "task", taskCursor: list.tasks.nextCursor },
      now,
      () => null,
    ) as any;
    expect(next.tasks.items.length).toBeGreaterThan(0);
    const overlap = next.tasks.items.filter((t: any) =>
      list.tasks.items.some((x: any) => x.taskId === t.taskId),
    );
    expect(overlap).toEqual([]);
  });

  it("projects bounded attention summaries, filters invisible chats, and supports independent cursors", () => {
    const attention = observeProject(
      project.id,
      ctx,
      { view: "attention" },
      now,
      () => null,
    ) as any;
    checkSchema(attention);
    expect(attention.observedAt).toBe(now.toISOString());
    expect(attention.approvals.items).toHaveLength(1);
    expect(attention.approvals.items[0]).toMatchObject({
      cardId: "apc_00000001",
      status: "waiting",
      blocking: true,
    });
    expect(attention.approvals.items[0].summary.length).toBeLessThanOrEqual(2001);
    expect(attention.approvals.items[0]).not.toHaveProperty("questions");
    expect(attention.approvals.items[0]).not.toHaveProperty("description");
    expect(attention.approvals.items[0]).not.toHaveProperty("answers");
    expect(JSON.stringify(attention)).not.toContain("apr_observe000002");
    expect(JSON.stringify(attention)).not.toContain("questions");
    expect(attention.blockers.items.map((b: any) => b.kind)).toEqual(
      expect.arrayContaining(["delegation_blocked", "approval_blocking", "run_human_required"]),
    );
    expect(attention.leases.items).toEqual([]);
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "attention", approvalCursor: "bad" },
        now,
        () => null,
      ),
    );
    const projectCursor = observeProject(
      project.id,
      ctx,
      { view: "project" },
      now,
      () => null,
    ) as any;
    assertNotFound(() =>
      observeProject(
        project.id,
        ctx,
        { view: "attention", blockerCursor: projectCursor.chats.nextCursor },
        now,
        () => null,
      ),
    );
  });

  it("applies watch only for the assistant DM and current project, validates intervals and is idempotent", () => {
    const source = {
      current: { id: helperDm.id, projectId: project.id },
      profile: { chatSideAssistant: true },
      userId: ctx.userId,
    };
    const enabled = applyAssistantWatch(source, { chatId: workerDm.id }, now);
    expect(enabled).toMatchObject({
      action: "enabled",
      projectId: project.id,
      active: true,
      intervalSeconds: 300,
      target: { chatId: workerDm.id },
    });
    expect(
      applyAssistantWatch(source, { chatId: workerDm.id, intervalSeconds: 120 }, now),
    ).toMatchObject({
      action: "updated",
      intervalSeconds: 120,
      active: true,
    });
    expect(applyAssistantWatch(source, { chatId: workerDm.id, active: false }, now)).toMatchObject({
      action: "stopped",
      active: false,
      target: { chatId: workerDm.id },
    });
    expect(applyAssistantWatch(source, { chatId: workerDm.id, active: false }, now)).toMatchObject({
      action: "stopped",
      active: false,
    });
    expect(
      sqlite
        .prepare(
          "SELECT count(*) n FROM assistant_watch WHERE assistant_chat_id=? AND target_chat_id=? AND revoked_at IS NULL",
        )
        .get(helperDm.id, workerDm.id),
    ).toEqual({ n: 0 });
    assertNotFound(() => applyAssistantWatch(source, { chatId: otherChatId }, now));
    assertNotFound(() =>
      applyAssistantWatch(
        {
          current: { id: helperDm.id, projectId: project.id },
          profile: { chatSideAssistant: false },
          userId: ctx.userId,
        },
        { chatId: workerDm.id },
        now,
      ),
    );
    expect(watchInputSchema.safeParse({ chatId: workerDm.id, intervalSeconds: 60 }).success).toBe(
      true,
    );
    expect(
      watchInputSchema.safeParse({ chatId: workerDm.id, intervalSeconds: 86400 }).success,
    ).toBe(true);
    expect(watchInputSchema.safeParse({ chatId: workerDm.id, intervalSeconds: 59 }).success).toBe(
      false,
    );
    expect(
      watchInputSchema.safeParse({ chatId: workerDm.id, intervalSeconds: 86401 }).success,
    ).toBe(false);
    expect(
      watchInputSchema.safeParse({ chatId: workerDm.id, active: false, intervalSeconds: 60 })
        .success,
    ).toBe(false);
  });
});

describe("Chat-side observation recovery counting", () => {
  it("counts a persisted exposure once when the first carrying request was interrupted before any assistant reply", async () => {
    const {
      applyObserveStaleness,
      initialObserveExposureCounts,
      OBSERVE_EXPOSURE_ENTRY_TYPE,
      OBSERVE_STALE_TEXT,
    } = await import("../src/extension/chat-side-observation");
    const result = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "sprout_observe",
        toolCallId: "obs_once",
        content: [{ type: "text", text: "FULL_OBSERVE_ONCE" }],
      },
    };
    const exposure = {
      type: "custom",
      customType: OBSERVE_EXPOSURE_ENTRY_TYPE,
      data: { version: 1, toolCallIds: ["obs_once"] },
    };
    const counts = initialObserveExposureCounts([result, exposure]);
    expect(counts.get("obs_once")).toBe(1);
    const message = result.message;
    const second = applyObserveStaleness([message], counts)[0] as typeof message;
    expect(second.content).toEqual([{ type: "text", text: "FULL_OBSERVE_ONCE" }]);
    const third = applyObserveStaleness([message], counts)[0] as typeof message;
    expect(third.content).toEqual([{ type: "text", text: OBSERVE_STALE_TEXT }]);
  });
  it("counts legacy assistant requests only before the first exposure record and ignores other results", async () => {
    const { initialObserveExposureCounts, OBSERVE_EXPOSURE_ENTRY_TYPE } =
      await import("../src/extension/chat-side-observation");
    const result = (id: string) => ({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "sprout_observe",
        toolCallId: id,
        content: [{ type: "text", text: `FULL_${id}` }],
      },
    });
    const assistant = { type: "message", message: { role: "assistant", content: [] } };
    const exposure = (ids: string[]) => ({
      type: "custom",
      customType: OBSERVE_EXPOSURE_ENTRY_TYPE,
      data: { version: 1, toolCallIds: ids },
    });
    const counts = initialObserveExposureCounts([
      result("obs_legacy"),
      assistant, // legacy model request before exposure records existed
      exposure(["obs_legacy"]),
      assistant,
      exposure(["obs_legacy", "obs_other"]),
      result("obs_other"),
      exposure(["obs_other"]),
    ]);
    expect(counts.get("obs_legacy")).toBe(3);
    expect(counts.get("obs_other")).toBe(1);
  });
  it("filters hidden delegation completion messages before message paging", async () => {
    const { completeDelegation } = await import("../src/domain/delegation");
    const hiddenChildId = "cnv_0000000a";
    insertChat(hiddenChildId, {
      kind: "delegation",
      parentCrewChatId: crewId,
      title: "Hidden child",
      archived: true,
    });
    const hiddenDelegationId = "dlg_observe000010";
    sqlite
      .prepare(
        `INSERT INTO delegation(id,project_id,parent_crew_chat_id,child_chat_id,dispatch_lead_profile_id,crew_epoch,worker_profile_id,worker_instance_id,request_summary,status,client_request_id,updated_at)
         VALUES (?,?,?,?,?,0,?,?,?,?,?,?)`,
      )
      .run(
        hiddenDelegationId,
        project.id,
        crewId,
        hiddenChildId,
        worker.id,
        worker.id,
        delegationInstance.id,
        "Hidden work",
        "running",
        "legacy-req-hidden",
        Math.floor(now.getTime() / 1000),
      );
    completeDelegation(
      hiddenDelegationId,
      { summary: "Hidden child terminal summary" },
      {
        ...ctx,
        agent: {
          agentProfileId: worker.id,
          instanceId: delegationInstance.id,
          runId: "run_hidden",
        },
      },
    );
    const hiddenMessage = sqlite
      .prepare("SELECT id FROM message WHERE delegation_id=? AND sender_kind='delegation_event'")
      .get(hiddenDelegationId) as { id: string };
    const base = Math.floor(now.getTime() / 1000);
    sqlite.prepare("UPDATE message SET created_at=? WHERE id=?").run(base + 20, hiddenMessage.id);
    const visibleIds: string[] = [];
    for (let index = 0; index < 24; index += 1) {
      const id = `msg_${(0x100 + index).toString(16).padStart(8, "0")}`;
      sqlite
        .prepare(
          "INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, crewId, "human", ctx.userId, `visible-crew-${index}`, base + 10 + index);
      visibleIds.push(id);
    }
    const bodies: string[] = [];
    const messageIds: string[] = [];
    let cursor: string | null | undefined;
    for (let pages = 0; pages < 5; pages += 1) {
      const page = observeProject(
        project.id,
        ctx,
        {
          view: "chat",
          chatId: crewId,
          ...(cursor ? { messageCursor: cursor } : {}),
        },
        now,
        () => null,
      ) as any;
      checkSchema(page);
      expect(page.messages.items.length).toBeLessThanOrEqual(20);
      expect(JSON.stringify(page)).not.toContain(hiddenDelegationId);
      expect(JSON.stringify(page)).not.toContain("Hidden child terminal summary");
      for (const item of page.messages.items) {
        bodies.push(item.body);
        messageIds.push(item.messageId);
      }
      cursor = page.messages.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(bodies).toHaveLength(24);
    expect(new Set(bodies).size).toBe(24);
    expect(new Set(messageIds)).toEqual(new Set(visibleIds));
    for (let index = 0; index < 24; index += 1) expect(bodies).toContain(`visible-crew-${index}`);
  });
  it("pages runs with identical queuedAt without gaps or duplicates", () => {
    const paginationDm = chats.createDirectChat(project.id, fresh.id, ctx).chat;
    const instance = chats.ensureInstance(paginationDm.id, fresh.id, ctx);
    const queuedSeconds = Math.floor(now.getTime() / 1000);
    const runIds: string[] = [];
    for (let index = 0; index < 13; index += 1) {
      const run = allocateRunFor(
        { instanceId: instance.id, chatId: paginationDm.id, projectId: project.id },
        `req_runpage_${index}`,
        now,
      );
      sqlite
        .prepare(
          "UPDATE agent_run SET status='aborted', started_at=?, settled_at=?, queued_at=? WHERE id=?",
        )
        .run(queuedSeconds, queuedSeconds + 1, queuedSeconds, run.id);
      runIds.push(run.id);
    }
    const first = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: paginationDm.id },
      now,
      () => null,
    ) as any;
    checkSchema(first);
    expect(first.runs.items.length).toBe(10);
    expect(first.runs.hasMore).toBe(true);
    expect(first.runs.nextCursor).toBeTruthy();
    const second = observeProject(
      project.id,
      ctx,
      { view: "chat", chatId: paginationDm.id, runCursor: first.runs.nextCursor },
      now,
      () => null,
    ) as any;
    checkSchema(second);
    expect(second.runs.items.length).toBe(3);
    expect(second.runs.hasMore).toBe(false);
    expect(second.runs.nextCursor).toBeNull();
    const got = [...first.runs.items, ...second.runs.items].map((item: any) => item.runId);
    expect(got).toHaveLength(13);
    expect(new Set(got).size).toBe(13);
    expect(new Set(got)).toEqual(new Set(runIds));
    expect(got).toEqual([...runIds].sort());
  });
});

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});
