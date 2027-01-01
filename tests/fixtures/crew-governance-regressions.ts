import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";

const directory = mkdtempSync(join(tmpdir(), "crew-blockers-"));
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomUUID();
const { migrateDatabase } = await import("../../src/db/migrate");
migrateDatabase();
const { db, sqlite } = await import("../../src/db");
const { newId, ID_PREFIXES } = await import("../../src/contracts/ids");
const s = await import("../../src/db/schema");
const chats = await import("../../src/domain/chat");
const agents = await import("../../src/domain/agent");
const { createProject } = await import("../../src/domain/project");
const { ensureRemoteEnvironment } = await import("../../src/domain/environment");
const { resolveAutomationTarget } = await import("../../src/domain/automation-target");
const { taskResponsibilityFacts } = await import("../../src/domain/task-capabilities");
const { setChatOwnerCompat } = await import("./crew-chat");
const ctx = { userId: "crew-human", requestId: randomUUID() };
const actor = { kind: "human" as const, userId: ctx.userId, ctx };
for (const id of [ctx.userId, "crew-other"])
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(id, id, `${id}@test.example`);
/** 新建 Crew 不再随 Project 出生：用例需要默认 Crew 时显式建一条，并把小助理写成 lead。 */
function defaultCrew(projectId: string, leadProfileId: string): string {
  const crewId = chats.ensureProjectCrew(projectId);
  db.insert(s.chatMember)
    .values({ chatId: crewId, memberKind: "agent", memberId: leadProfileId })
    .onConflictDoNothing()
    .run();
  chats.initializeCrewLead(crewId, leadProfileId);
  return crewId;
}

function fixture() {
  const project = createProject({ name: "Crew" }, ctx);
  const leadId = project.leadProfileId!;
  defaultCrew(project.id, leadId);
  const worker = agents.createAgentProfile(
    { name: `Worker ${project.id}`, persona: "", harness: "pi" },
    ctx,
  );
  agents.addProjectMember(project.id, worker.id, ctx);
  const row = db
    .select()
    .from(s.chat)
    .where(and(eq(s.chat.projectId, project.id), eq(s.chat.kind, "crew")))
    .get()!;
  db.insert(s.chatMember)
    .values({ chatId: row.id, memberKind: "agent", memberId: worker.id })
    .onConflictDoNothing()
    .run();
  chats.initializeCrewLead(row.id, leadId);
  const current = () => chats.getChat(row.id, ctx);
  const instance = (profileId: string, chatId = row.id) => {
    const id = newId(ID_PREFIXES.instance);
    db.insert(s.agentInstance)
      .values({ id, projectId: project.id, chatId, agentProfileId: profileId })
      .run();
    return id;
  };
  return { project, leadId, worker, chatId: row.id, current, instance };
}
function lease(
  f: ReturnType<typeof fixture>,
  holderInstanceId: string,
  state: "held" | "fencing",
  targetInstanceId?: string,
) {
  const now = new Date();
  const machineId = newId(ID_PREFIXES.machine);
  db.insert(s.machine)
    .values({
      id: machineId,
      name: "Machine",
      createdBy: ctx.userId,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(s.projectMachine)
    .values({
      projectId: f.project.id,
      machineId,
      createdBy: ctx.userId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const environmentId = ensureRemoteEnvironment({
    projectId: f.project.id,
    machineId,
    createdBy: ctx.userId,
    description: "",
    now,
  });
  db.insert(s.environmentLease)
    .values({
      ownerKind: "instance",
      projectId: f.project.id,
      environmentId,
      generation: 1,
      state,
      holderInstanceId,
      changedAt: now,
    })
    .run();
  if (targetInstanceId) {
    db.insert(s.leaseAuthorization)
      .values({
        ownerKind: "instance",
        projectId: f.project.id,
        environmentId,
        generation: 1,
        holderInstanceId,
        state: "draining",
        issuedAt: now,
        reason: "acquire",
      })
      .run();
    db.insert(s.leaseMutation)
      .values({
        id: newId(ID_PREFIXES.leaseMutation),
        projectId: f.project.id,
        environmentId,
        actorKind: "agent",
        actorId: holderInstanceId,
        requestId: randomUUID(),
        payloadHash: "a".repeat(64),
        action: "handoff",
        expectedGeneration: 1,
        targetInstanceId,
        state: "pending",
        createdAt: now,
      })
      .run();
  }
  return () => {
    db.delete(s.leaseMutation).where(eq(s.leaseMutation.environmentId, environmentId)).run();
    db.update(s.environmentLease)
      .set({ state: "free", holderInstanceId: null, ownerKind: null })
      .where(eq(s.environmentLease.environmentId, environmentId))
      .run();
  };
}
function blocked(action: () => unknown, kind: string, relation?: string) {
  expect(action).toThrowError(
    expect.objectContaining({
      code: "project_member_removal_blocked",
      details: expect.objectContaining({
        blockers: expect.arrayContaining([
          expect.objectContaining({
            kind,
            ...(relation
              ? { items: expect.arrayContaining([expect.objectContaining({ relation })]) }
              : {}),
          }),
        ]),
      }),
    }),
  );
}
afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("CR1 Crew governance regressions", () => {
  it("creates the assistant lead with its Project membership and Crew seat atomically", () => {
    let rolledBack: { id: string; leadProfileId: string | null } | undefined;
    expect(() =>
      createProject({ name: "Rollback project" }, ctx, {
        afterProjectInsert: (created) => {
          rolledBack = created;
          throw new Error("rollback-project");
        },
      }),
    ).toThrow("rollback-project");
    expect(rolledBack?.leadProfileId).toBeTruthy();
    expect(
      db.select().from(s.project).where(eq(s.project.id, rolledBack!.id)).get(),
    ).toBeUndefined();
    expect(
      db
        .select()
        .from(s.agentProfile)
        .where(eq(s.agentProfile.id, rolledBack!.leadProfileId!))
        .get(),
    ).toBeUndefined();
    expect(
      db.select().from(s.projectMember).where(eq(s.projectMember.projectId, rolledBack!.id)).all(),
    ).toEqual([]);
    expect(
      db.select().from(s.chat).where(eq(s.chat.projectId, rolledBack!.id)).get(),
    ).toBeUndefined();

    const project = createProject({ name: "Assistant lead" }, ctx);
    const assistantId = project.leadProfileId!;
    defaultCrew(project.id, assistantId);
    expect(
      db.select().from(s.agentProfile).where(eq(s.agentProfile.id, assistantId)).get(),
    ).toMatchObject({
      purpose: "assistant",
      chatSideEnabled: true,
      chatSideAssistant: true,
    });
    expect(agents.listProjectMembers(project.id, ctx).map((m) => m.agentProfileId)).toEqual([
      assistantId,
    ]);
    const crew = db.select().from(s.chat).where(eq(s.chat.projectId, project.id)).get()!;
    expect(chats.getChat(crew.id, ctx)).toMatchObject({
      leadProfileId: assistantId,
      crewEpoch: 1,
    });
    const worker = agents.createAgentProfile({ name: `Later worker ${project.id}` }, ctx);
    agents.addProjectMember(project.id, worker.id, ctx);
    expect(
      chats
        .listChatMembers(crew.id, ctx)
        .filter((m) => m.memberKind === "agent")
        .map((m) => m.memberId),
    ).toEqual([assistantId]);
    expect(chats.getChat(crew.id, ctx)).toMatchObject({
      leadProfileId: assistantId,
      crewEpoch: 1,
    });
  });

  it("adds ordinary Project Agents to the Crew only through explicit Crew membership", () => {
    const project = createProject({ name: "Explicit Crew membership" }, ctx);
    const assistantId = project.leadProfileId!;
    defaultCrew(project.id, assistantId);
    const worker = agents.createAgentProfile({ name: `Ordinary ${project.id}` }, ctx);
    agents.addProjectMember(project.id, worker.id, ctx);
    const row = db
      .select()
      .from(s.chat)
      .where(and(eq(s.chat.projectId, project.id), eq(s.chat.kind, "crew")))
      .get()!;
    const before = chats.getChat(row.id, ctx);
    expect(before).toMatchObject({ leadProfileId: assistantId, crewEpoch: 1 });
    expect(
      chats
        .listChatMembers(row.id, ctx)
        .filter((m) => m.memberKind === "agent")
        .map((m) => m.memberId),
    ).toEqual([assistantId]);

    const added = chats.addCrewMember(
      row.id,
      { kind: "agent", id: worker.id },
      before.governanceRevision,
      actor,
    );
    expect(added).toMatchObject({
      leadProfileId: assistantId,
      crewEpoch: before.crewEpoch,
      governanceRevision: before.governanceRevision + 1,
    });
    const memberIds = chats
      .listChatMembers(row.id, ctx)
      .filter((m) => m.memberKind === "agent")
      .map((m) => m.memberId);
    expect(memberIds).toHaveLength(2);
    expect(memberIds).toEqual(expect.arrayContaining([assistantId, worker.id]));
    const again = chats.addCrewMember(
      row.id,
      { kind: "agent", id: worker.id },
      added.governanceRevision,
      actor,
    );
    expect(again.governanceRevision).toBe(added.governanceRevision);
    expect(again.leadProfileId).toBe(assistantId);
  });

  it("ignores responsibility held by the same Agent in a different chat", () => {
    const f = fixture();
    const dm = chats.createDirectChat(f.project.id, f.worker.id, ctx);
    lease(f, dm.instance.id, "held");
    const removed = chats.removeCrewMember(
      f.chatId,
      { kind: "agent", id: f.worker.id },
      f.current().governanceRevision,
      actor,
    );
    const enrolled = chats.addCrewMember(
      f.chatId,
      { kind: "agent", id: f.worker.id },
      removed.governanceRevision,
      actor,
    );
    const leadDm = chats.createDirectChat(f.project.id, f.leadId, ctx);
    db.insert(s.agentRun)
      .values({
        id: newId(ID_PREFIXES.run),
        projectId: f.project.id,
        chatId: leadDm.chat.id,
        instanceId: leadDm.instance.id,
        requestId: randomUUID(),
        sessionId: randomUUID(),
        status: "running",
        startedAt: new Date(),
      })
      .run();
    const synced = chats.setCrewLead(f.chatId, f.leadId, enrolled.governanceRevision, actor);
    expect(synced.leadProfileId).toBe(f.leadId);
    expect(synced.crewEpoch).toBe(enrolled.crewEpoch);
    expect(() =>
      chats.setCrewLead(f.chatId, f.worker.id, synced.governanceRevision, actor),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
  });

  it("resolves a Crew target to the fixed Project assistant lead", () => {
    const f = fixture();
    expect(
      resolveAutomationTarget(f.project.id, { kind: "crew" as const, chatId: f.chatId }, ctx),
    ).toEqual({
      chatId: f.chatId,
      agentProfileId: f.leadId,
    });
  });

  it("protects the Project assistant as the fixed Crew lead from reassignment and removal", () => {
    const f = fixture();
    const before = f.current();
    expect(() =>
      chats.setCrewLead(f.chatId, f.worker.id, before.governanceRevision, actor),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(f.current()).toEqual(before);
    expect(() =>
      chats.removeCrewMember(
        f.chatId,
        { kind: "agent", id: f.leadId },
        before.governanceRevision,
        actor,
      ),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(f.current()).toEqual(before);

    const synced = chats.setCrewLead(f.chatId, f.leadId, before.governanceRevision, actor);
    expect(synced).toMatchObject({
      leadProfileId: f.leadId,
      crewEpoch: before.crewEpoch,
      governanceRevision: before.governanceRevision,
    });
    blocked(() => agents.removeProjectMember(f.project.id, f.leadId, ctx), "project_lead");
    expect(() =>
      agents.forceRemoveProjectMember(f.project.id, f.leadId, {
        ...ctx,
        bootId: "boot-crew-protect",
        now: new Date(),
      }),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(f.current().leadProfileId).toBe(f.leadId);
  });

  it("blocks ordinary Crew member removal while it has an active run, then re-admits it without changing the lead", () => {
    const f = fixture();
    const instanceId = f.instance(f.worker.id);
    const runId = newId(ID_PREFIXES.run);
    db.insert(s.agentRun)
      .values({
        id: runId,
        projectId: f.project.id,
        chatId: f.chatId,
        instanceId,
        requestId: randomUUID(),
        status: "running",
        sessionId: randomUUID(),
        startedAt: new Date(),
      })
      .run();
    const before = f.current();
    blocked(
      () =>
        chats.removeCrewMember(
          f.chatId,
          { kind: "agent", id: f.worker.id },
          before.governanceRevision,
          actor,
        ),
      "active_runs",
    );
    expect(f.current()).toEqual(before);
    db.update(s.agentRun)
      .set({ status: "interrupted", settledAt: new Date() })
      .where(eq(s.agentRun.id, runId))
      .run();
    const removed = chats.removeCrewMember(
      f.chatId,
      { kind: "agent", id: f.worker.id },
      before.governanceRevision,
      actor,
    );
    expect(removed).toMatchObject({
      leadProfileId: f.leadId,
      crewEpoch: before.crewEpoch,
      governanceRevision: before.governanceRevision + 1,
    });
    expect(
      chats
        .listChatMembers(f.chatId, ctx)
        .filter((m) => m.memberKind === "agent")
        .map((m) => m.memberId),
    ).not.toContain(f.worker.id);
    const added = chats.addCrewMember(
      f.chatId,
      { kind: "agent", id: f.worker.id },
      removed.governanceRevision,
      actor,
    );
    expect(added).toMatchObject({
      leadProfileId: f.leadId,
      crewEpoch: before.crewEpoch,
      governanceRevision: removed.governanceRevision + 1,
    });
    expect(
      chats
        .listChatMembers(f.chatId, ctx)
        .filter((m) => m.memberKind === "agent")
        .map((m) => m.memberId),
    ).toContain(f.worker.id);
  });

  it.each(["held", "fencing", "handoff_target"] as const)(
    "blocks ordinary member removal for $kind responsibility",
    (kind) => {
      const f = fixture();
      const target = f.instance(f.worker.id);
      const other = f.instance(f.leadId);
      const release = lease(
        f,
        kind === "handoff_target" ? other : target,
        kind === "held" ? "held" : "fencing",
        kind === "handoff_target" ? target : undefined,
      );
      const before = f.current();
      const action = () =>
        chats.removeCrewMember(
          f.chatId,
          { kind: "agent", id: f.worker.id },
          before.governanceRevision,
          actor,
        );
      blocked(action, "leases", kind === "handoff_target" ? "handoff_target" : "holder");
      expect(f.current()).toEqual(before);
      release();
      expect(action().governanceRevision).toBe(before.governanceRevision + 1);
    },
  );

  it("binds a legacy vacant Crew lead back to the fixed Project assistant", () => {
    const f = fixture();
    db.update(s.chat)
      .set({ leadProfileId: null, crewEpoch: 7 })
      .where(eq(s.chat.id, f.chatId))
      .run();
    const rawBefore = db.select().from(s.chat).where(eq(s.chat.id, f.chatId)).get()!;
    chats.initializeCrewLead(f.chatId, f.worker.id);
    const rawAfter = db.select().from(s.chat).where(eq(s.chat.id, f.chatId)).get()!;
    expect(rawAfter).toMatchObject({
      leadProfileId: f.leadId,
      crewEpoch: 8,
      governanceRevision: rawBefore.governanceRevision + 1,
    });
    expect(f.current()).toMatchObject({ leadProfileId: f.leadId, crewEpoch: 8 });
    const added = chats.addCrewMember(
      f.chatId,
      { kind: "agent", id: f.worker.id },
      f.current().governanceRevision,
      actor,
    );
    expect(added).toMatchObject({ leadProfileId: f.leadId, crewEpoch: 8 });
    expect(() =>
      chats.setCrewLead(f.chatId, f.worker.id, added.governanceRevision, actor),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
  });

  it("enforces owner authorization for fixed Crew lead governance", () => {
    const f = fixture();
    const otherCtx = { ...ctx, userId: "crew-other" };
    const before = f.current();
    expect(() =>
      setChatOwnerCompat(f.chatId, { kind: "agent", id: f.worker.id }, before.governanceRevision, {
        kind: "human",
        userId: otherCtx.userId,
        ctx: otherCtx,
      }),
    ).toThrow();
    expect(() =>
      setChatOwnerCompat(
        f.chatId,
        { kind: "agent", id: f.worker.id },
        before.governanceRevision,
        actor,
      ),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
    expect(f.current()).toEqual(before);
    expect(f.current().leadProfileId).toBe(f.leadId);
  });

  it("exposes Crew stop through an authenticated and validated server boundary", async () => {
    const { createTestAccount } = await import("./accounts");
    const { setCrewModeBoundary } = await import("../../src/server/functions/chat");
    const signed = await createTestAccount("crew-owner", {
      email: `${randomUUID()}@crew.test`,
      name: "Crew owner",
      bootstrapDefaultProject: false,
    });
    const ownerCtx = { userId: signed.userId, requestId: randomUUID() };
    const headers = signed.headers;
    const project = createProject({ name: "Boundary Crew" }, ownerCtx);
    chats.ensureProjectCrew(project.id);
    const row = db.select().from(s.chat).where(eq(s.chat.projectId, project.id)).get()!;
    const input = { chatId: row.id, mode: "stopped", expectedRevision: row.governanceRevision };
    expect(await setCrewModeBoundary(input, new Headers(), ownerCtx.requestId)).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(
      await setCrewModeBoundary({ ...input, mode: "off" }, headers, ownerCtx.requestId),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
    expect(await setCrewModeBoundary(input, headers, ownerCtx.requestId)).toMatchObject({
      ok: true,
      data: { control: "stopped", governanceRevision: row.governanceRevision + 1 },
    });
    expect(
      await setCrewModeBoundary({ ...input, mode: "active" }, headers, ownerCtx.requestId),
    ).toMatchObject({ ok: false, error: { code: "conflict" } });
  });

  it("stops Crew intake by owner CAS without terminating runs, and resumes explicitly", () => {
    const f = fixture();
    const runId = newId(ID_PREFIXES.run);
    db.insert(s.agentRun)
      .values({
        id: runId,
        projectId: f.project.id,
        chatId: f.chatId,
        instanceId: f.instance(f.leadId),
        requestId: randomUUID(),
        status: "running",
        sessionId: randomUUID(),
        startedAt: new Date(),
      })
      .run();
    const before = f.current();
    const otherCtx = { ...ctx, userId: "crew-other" };
    expect(() =>
      chats.setCrewMode(f.chatId, "stopped", before.governanceRevision, {
        kind: "human",
        userId: otherCtx.userId,
        ctx: otherCtx,
      }),
    ).toThrow();
    const stopped = chats.setCrewMode(f.chatId, "stopped", before.governanceRevision, actor);
    expect(stopped).toMatchObject({
      control: "stopped",
      governanceRevision: before.governanceRevision + 1,
    });
    expect(() =>
      chats.sendMessage(
        f.chatId,
        { senderKind: "human", senderId: ctx.userId, body: "new input" },
        ctx,
      ),
    ).toThrow();
    expect(() => taskResponsibilityFacts(f.chatId, ctx)).toThrowError(
      expect.objectContaining({ code: "task_assignment_invalid" }),
    );
    expect(resolveAutomationTarget(f.project.id, { kind: "crew", chatId: f.chatId }, ctx)).toEqual({
      reason: "chat_stopped",
    });
    expect(db.select().from(s.agentRun).where(eq(s.agentRun.id, runId)).get()?.status).toBe(
      "running",
    );
    expect(() =>
      chats.setCrewMode(f.chatId, "active", before.governanceRevision, actor),
    ).toThrowError(expect.objectContaining({ code: "conflict" }));
    const active = chats.setCrewMode(f.chatId, "active", stopped.governanceRevision, actor);
    expect(active.control).toBe("active");
    expect(taskResponsibilityFacts(f.chatId, ctx)).toMatchObject({ agentProfileId: f.leadId });
    expect(
      chats.sendMessage(
        f.chatId,
        { senderKind: "human", senderId: ctx.userId, body: "resumed" },
        ctx,
      ).body,
    ).toBe("resumed");
  });
});
