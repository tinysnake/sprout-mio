import assert from "node:assert/strict";
import { afterAll, test, vi } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteEnvironmentId } from "../src/contracts/environment";
const scratch = mkdtempSync(join(tmpdir(), "crew-resource-"));
process.env.DATABASE_URL = join(scratch, "test.sqlite");
process.env.SPROUT_ENVIRONMENT_ROOT = join(scratch, "environments");
const { db, sqlite } = await import("../src/db");
const { migrateDatabase } = await import("../src/db/migrate");
const { newId, ID_PREFIXES } = await import("../src/contracts/ids");
const { createMachine, saveProjectMachineBinding } = await import("../src/domain/machine");
const {
  requestCrewResource,
  approveCrewResource,
  advanceCrewResources,
  reconcileCrewResources,
  releaseCrewResource,
  takeoverCrewResource,
  assertCrewExecutionScope,
  crewResourcesReady,
  deliverCrewResourceEvents,
  listCrewResources,
} = await import("../src/domain/crew-resource");
const { cancelExecution, getExecution, requestExecution } = await import("../src/server/remote");
const {
  recoverAgentRuns,
  queuedRunWork,
  transitionAgentRun,
  pendingRunInputs,
  firstPendingRunInput,
} = await import("../src/domain/agent-run");
const chats = await import("../src/domain/chat");
const listMessagesFor = (ctx: { userId: string; requestId: string }, chatId: string) =>
  chats.listMessages(chatId, ctx);
const { listChatUnread } = await import("../src/domain/chat-read");
const { getChatInfo } = await import("../src/domain/info-hub");
const { dispatchDelegation } = await import("../src/domain/delegation");
const { authorityNow, acquireLease, assertExecutionWrite, forceReclaimLease } =
  await import("../src/server/lease");
const { setCrewLead, removeCrewMember } = await import("../src/domain/chat");
const { crewResourceRequest } = await import("../src/db/schema");
const { eq } = await import("drizzle-orm");
const { worktreeRootFor } = await import("../src/server/worktree-provider");
migrateDatabase();
afterAll(() => {
  sqlite.close();
  rmSync(scratch, { recursive: true, force: true });
});
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('owner','Owner','crew-resource@example.test',0,1,1)",
  )
  .run();
const bootId = newId(ID_PREFIXES.boot);
sqlite
  .prepare(
    "INSERT INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES (?,1,'ready',1,'test')",
  )
  .run(bootId);
const accountAssistantId = newId(ID_PREFIXES.agentProfile);
sqlite
  .prepare(
    "INSERT INTO agent_profile(id,name,purpose,chat_side_enabled,chat_side_assistant,created_by) VALUES (?,?,'assistant',1,1,'owner')",
  )
  .run(accountAssistantId, "Lulu");
function fixture() {
  const projectId = newId(ID_PREFIXES.project),
    crewChatId = newId(ID_PREFIXES.chat),
    assistantProfileId = accountAssistantId;
  sqlite
    .prepare(
      "INSERT INTO project(id,name,created_by,lead_profile_id) VALUES (?,'Resources','owner',?)",
    )
    .run(projectId, assistantProfileId);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,lead_profile_id) VALUES (?,?,'crew','human','owner','owner',?)",
    )
    .run(crewChatId, projectId, assistantProfileId);
  const human = { userId: "owner", bootId, now: new Date(), requestId: newId(ID_PREFIXES.request) };
  function actor(chatId: string, status = "queued", existingProfileId?: string) {
    const profileId = existingProfileId ?? newId(ID_PREFIXES.agentProfile),
      instanceId = newId(ID_PREFIXES.instance),
      runId = newId(ID_PREFIXES.run);
    if (!existingProfileId)
      sqlite
        .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?, ?,'owner')")
        .run(profileId, profileId);
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO project_member(project_id,agent_profile_id,added_by) VALUES (?,?,'owner')",
      )
      .run(projectId, profileId);
    sqlite
      .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'agent',?)")
      .run(crewChatId, profileId);
    sqlite
      .prepare(
        "INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)",
      )
      .run(instanceId, profileId, chatId, projectId);
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,started_at,session_id) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        runId,
        instanceId,
        chatId,
        projectId,
        newId(ID_PREFIXES.request),
        status,
        status === "running" ? 1 : null,
        crypto.randomUUID(),
      );
    return { projectId, instanceId, runId, profileId, chatId };
  }
  sqlite
    .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'human','owner')")
    .run(crewChatId);
  const lead = actor(crewChatId, "running", assistantProfileId);
  function worker() {
    const chatId = newId(ID_PREFIXES.chat),
      delegationId = newId(ID_PREFIXES.delegation);
    sqlite
      .prepare(
        "INSERT INTO chat(id,project_id,kind,parent_crew_chat_id,owner_kind,owner_id,created_by) VALUES (?,?,'delegation',?,'human','owner','owner')",
      )
      .run(chatId, projectId, crewChatId);
    const w = actor(chatId);
    sqlite
      .prepare(
        "INSERT INTO delegation(id,project_id,parent_crew_chat_id,child_chat_id,dispatch_lead_profile_id,crew_epoch,worker_profile_id,worker_instance_id,request_summary,status,client_request_id,started_at) VALUES (?,?,?,?,?,0,?,?,'work','running',?,1)",
      )
      .run(
        delegationId,
        projectId,
        crewChatId,
        chatId,
        lead.profileId,
        w.profileId,
        w.instanceId,
        newId(ID_PREFIXES.request),
      );
    return { ...w, delegationId };
  }
  const machineId = createMachine({ name: "Crew resource machine" }, human).detail.machine.id;
  saveProjectMachineBinding(
    { projectId, machineId, description: "", expectedRevision: null },
    human,
  );
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO project_machine_membership(project_id,machine_id,epoch,state,joined_at) VALUES (?,?,1,'active',1)",
    )
    .run(projectId, machineId);
  sqlite
    .prepare(
      "INSERT INTO machine_connection(machine_id,generation,attempt_id,boot_id,status,opened_at,last_seen_at) VALUES (?,1,?,?,'open',1,1)",
    )
    .run(machineId, newId(ID_PREFIXES.request), bootId);
  sqlite
    .prepare(
      "INSERT INTO directory_observation(machine_id,generation,project_id,revision,seq,checked_at,kind,real_path) VALUES (?,1,?,1,1,1,'accessible','/workspace')",
    )
    .run(machineId, projectId);
  const key = { projectId, environmentId: remoteEnvironmentId(projectId, machineId) };
  function input(w: ReturnType<typeof worker>) {
    return {
      crewChatId,
      crewEpoch: 0,
      subjectKind: "delegation" as const,
      delegationId: w.delegationId,
      attempt: 1,
      runId: w.runId,
      environmentId: key.environmentId,
      operations: ["shell" as const],
      clientRequestId: crypto.randomUUID(),
    };
  }
  function approved(w: ReturnType<typeof worker>) {
    const r = requestCrewResource(input(w), w);
    return approveCrewResource(
      { resourceRequestId: r.id, crewEpoch: 0, expectedRevision: r.revision },
      lead,
    );
  }
  return { projectId, machineId, crewChatId, lead, human, key, worker, input, approved };
}
function row(id: string) {
  return db.select().from(crewResourceRequest).where(eq(crewResourceRequest.id, id)).get()!;
}
function dispatched(
  f: ReturnType<typeof fixture>,
  w: ReturnType<ReturnType<typeof fixture>["worker"]>,
  generation: number,
) {
  const now = Date.now(),
    id = newId(ID_PREFIXES.execution);
  sqlite
    .prepare(
      "INSERT INTO worker_exchange_frame(machine_id,connection_generation,seq,payload_hash,response_json,created_at) VALUES (?,1,1,?,'{}',?)",
    )
    .run(f.machineId, "a".repeat(64), now);
  sqlite
    .prepare(
      "INSERT INTO remote_execution(id,project_id,environment_id,machine_id,authorization_generation,holder_instance_id,run_id,chat_id,request_id,payload_hash,operation_json,state,created_at,dispatch_deadline_at,dispatch_connection_generation,dispatch_seq,dispatched_at) VALUES (?,?,?,?,?,?,?,?,?,?,'{}','dispatched',?,?,1,1,?)",
    )
    .run(
      id,
      f.projectId,
      f.key.environmentId,
      f.machineId,
      generation,
      w.instanceId,
      w.runId,
      w.chatId,
      newId(ID_PREFIXES.request),
      "b".repeat(64),
      now,
      now + 60000,
      now,
    );
  return id;
}
test("release keeps the slot until dispatched terminal execution has a drain receipt; reconciliation is idempotent", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w),
    q = f.approved(next);
  advanceCrewResources();
  const id = dispatched(f, w, row(r.id).generation!);
  releaseCrewResource(r.id, w);
  const revision = row(r.id).revision;
  reconcileCrewResources();
  reconcileCrewResources();
  assert.equal(row(r.id).revision, revision);
  assert.equal(row(r.id).state, "releasing");
  assert.equal(advanceCrewResources(), 0);
  sqlite
    .prepare(
      "UPDATE remote_execution SET state='failed',failure_reason='executor_error',terminal_at=? WHERE id=?",
    )
    .run(Date.now(), id);
  reconcileCrewResources();
  assert.equal(row(r.id).state, "releasing");
  sqlite.prepare("UPDATE remote_execution SET drained_at=? WHERE id=?").run(Date.now(), id);
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
  advanceCrewResources();
  assert.equal(row(q.id).state, "active");
});
test("Human force reclaim records unconfirmed drain and blocks automatic worker reallocation", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w),
    q = f.approved(next);
  advanceCrewResources();
  dispatched(f, w, row(r.id).generation!);
  releaseCrewResource(r.id, w);
  const pending = row(r.id);
  forceReclaimLease(
    {
      ...f.key,
      action: "force_reclaim",
      mutationId: pending.mutationId!,
      expectedGeneration: pending.generation!,
      confirm: true,
    },
    { ...f.human, now: new Date() },
  );
  reconcileCrewResources();
  assert.equal(row(r.id).state, "attention");
  assert.equal(row(r.id).reason, "drain_unconfirmed");
  advanceCrewResources();
  assert.equal(row(q.id).state, "queued");
  assert.ok(
    sqlite
      .prepare("SELECT id FROM crew_resource_event WHERE request_id=? AND audience='human'")
      .get(r.id),
  );
});
test("reclaim before reconcile releases an attention request instead of holding the slot", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w),
    q = f.approved(next);
  advanceCrewResources();
  releaseCrewResource(r.id, w);
  const pending = row(r.id);
  forceReclaimLease(
    {
      ...f.key,
      action: "force_reclaim",
      mutationId: pending.mutationId!,
      expectedGeneration: pending.generation!,
      confirm: true,
    },
    { ...f.human, now: new Date() },
  );
  transitionAgentRun(
    w.runId,
    "aborted",
    { stopReason: "human_stop" },
    { userId: "owner", requestId: newId(ID_PREFIXES.request) },
  );
  assert.equal(row(r.id).state, "attention");
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
  advanceCrewResources();
  assert.equal(row(q.id).state, "active");
});
test("lead change and member removal cannot discard active resource responsibilities", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const actor = {
    kind: "human" as const,
    userId: "owner",
    ctx: { userId: "owner", requestId: newId(ID_PREFIXES.request) },
  };
  assert.throws(() => setCrewLead(f.crewChatId, w.profileId, 0, actor));
  assert.throws(() => removeCrewMember(f.crewChatId, { kind: "agent", id: w.profileId }, 0, actor));
  assert.throws(() =>
    removeCrewMember(f.crewChatId, { kind: "agent", id: f.lead.profileId }, 0, actor),
  );
  assert.equal(row(r.id).state, "active");
  sqlite
    .prepare("DELETE FROM project_member WHERE project_id=? AND agent_profile_id=?")
    .run(f.projectId, w.profileId);
  assert.throws(() => assertCrewExecutionScope(f.key, row(r.id).generation!, w));
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
});
test("an orphan Crew lease without a request creates a recovery mutation before freeing", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  sqlite
    .prepare("UPDATE lease_mutation SET resource_request_id=NULL WHERE resource_request_id=?")
    .run(r.id);
  sqlite.prepare("DELETE FROM crew_resource_event WHERE request_id=?").run(r.id);
  sqlite.prepare("DELETE FROM crew_resource_request WHERE id=?").run(r.id);
  reconcileCrewResources();
  assert.equal(authorityNow(f.key)?.state, "free");
  assert.ok(
    sqlite
      .prepare(
        "SELECT id FROM lease_mutation WHERE request_id LIKE 'crew-recovery:%' AND project_id=?",
      )
      .get(f.projectId),
  );
});
test("dispatch atomically preapproves resources and gates the original queued run", () => {
  const f = fixture(),
    w = f.worker(),
    scope = f.input(w);
  const resource = {
    environmentId: scope.environmentId,
    operations: scope.operations,
  };
  const input = {
    chatId: f.crewChatId,
    workerProfileId: w.profileId,
    request: "run after allocation",
    clientRequestId: crypto.randomUUID(),
    resources: [resource],
  };
  const ctx = {
    userId: "owner",
    requestId: newId(ID_PREFIXES.request),
    agent: { agentProfileId: f.lead.profileId, instanceId: f.lead.instanceId, runId: f.lead.runId },
  };
  const result = dispatchDelegation(input, ctx);
  const request = db
    .select()
    .from(crewResourceRequest)
    .where(eq(crewResourceRequest.delegationId, result.delegationId))
    .get()!;
  assert.equal(request.approval, "approved");
  assert.equal(
    queuedRunWork().some((x) => x.run.id === request.runId),
    false,
  );
  assert.equal(dispatchDelegation(input, ctx).delegationId, result.delegationId);
  assert.throws(
    () =>
      dispatchDelegation(
        { ...input, resources: [{ ...resource, environmentId: "ws_other" }] },
        ctx,
      ),
    /payload/,
  );
  advanceCrewResources();
  assert.equal(
    queuedRunWork().some((x) => x.run.id === request.runId),
    true,
  );
  const n = (
    sqlite
      .prepare("SELECT count(*) AS n FROM delegation WHERE parent_crew_chat_id=?")
      .get(f.crewChatId) as { n: number }
  ).n;
  assert.throws(() =>
    dispatchDelegation(
      {
        ...input,
        clientRequestId: crypto.randomUUID(),
        resources: [{ ...resource, environmentId: "ws_missing" }],
      },
      ctx,
    ),
  );
  assert.equal(
    (
      sqlite
        .prepare("SELECT count(*) AS n FROM delegation WHERE parent_crew_chat_id=?")
        .get(f.crewChatId) as { n: number }
    ).n,
    n,
  );
});
test("directory approval cannot reuse observations from an earlier connection or root revision", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  sqlite
    .prepare("UPDATE machine_connection SET status='closed',closed_at=? WHERE machine_id=?")
    .run(Date.now(), f.machineId);
  sqlite
    .prepare(
      "INSERT INTO machine_connection(machine_id,generation,attempt_id,boot_id,status,opened_at,last_seen_at) VALUES (?,2,?,?,'open',?,?)",
    )
    .run(f.machineId, crypto.randomUUID(), bootId, Date.now(), Date.now());
  assert.throws(() => assertCrewExecutionScope(f.key, row(r.id).generation!, w));
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
  const f2 = fixture(),
    w2 = f2.worker();
  sqlite.prepare("UPDATE machine SET root_revision=root_revision+1 WHERE id=?").run(f2.machineId);
  assert.throws(() => requestCrewResource(f2.input(w2), w2), /directory/);
});
test("two workers share one Crew owner in FIFO order; grant binds run, attempt, operation and directory", () => {
  const f = fixture(),
    a = f.worker(),
    b = f.worker(),
    ra = f.approved(a),
    rb = f.approved(b);
  assert.equal(crewResourcesReady(a.runId), false);
  assert.equal(advanceCrewResources(), 1);
  assert.equal(row(ra.id).state, "active");
  assert.equal(row(rb.id).state, "queued");
  const auth = authorityNow(f.key)!;
  assert.equal(auth.ownerKind, "crew");
  assert.equal(auth.holderInstanceId, a.instanceId);
  assert.equal(auth.ownerCrewChatId, f.crewChatId);
  assertCrewExecutionScope(f.key, auth.generation, a, { kind: "shell", cwd: "/workspace/src" }, 1);
  assert.throws(() =>
    assertCrewExecutionScope(
      f.key,
      auth.generation,
      a,
      { kind: "shell", cwd: "/workspace-evil" },
      1,
    ),
  );
  assert.throws(() =>
    assertCrewExecutionScope(
      f.key,
      auth.generation,
      a,
      { kind: "file_write", path: "/workspace/a" },
      1,
    ),
  );
  assert.throws(() => assertCrewExecutionScope(f.key, auth.generation, { ...a, runId: b.runId }));
  releaseCrewResource(ra.id, a);
  reconcileCrewResources();
  assert.equal(row(ra.id).state, "released");
  advanceCrewResources();
  assert.equal(row(rb.id).state, "active");
});
test("idempotency compares payload and validates epoch, attempt, directory and membership", () => {
  const f = fixture(),
    w = f.worker(),
    input = f.input(w),
    r = requestCrewResource(input, w);
  assert.equal(requestCrewResource({ ...input, operations: ["shell"] }, w).id, r.id);
  assert.throws(() => requestCrewResource({ ...input, environmentId: "ws_other" }, w), /payload/);
  const patches: Partial<Parameters<typeof requestCrewResource>[0]>[] = [
    { crewEpoch: 1 },
    { attempt: 2 },
    { operations: ["file_read"] },
  ];
  for (const patch of patches)
    assert.throws(() =>
      requestCrewResource({ ...input, ...patch, clientRequestId: crypto.randomUUID() }, w),
    );
  assert.throws(() =>
    approveCrewResource({ resourceRequestId: r.id, crewEpoch: 1, expectedRevision: 0 }, f.lead),
  );
});
test("a grant committed before admission preserves only its original queued run on recovery", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  recoverAgentRuns();
  assert.equal(
    (sqlite.prepare("SELECT status FROM agent_run WHERE id=?").get(w.runId) as { status: string })
      .status,
    "queued",
  );
  assert.equal(crewResourcesReady(w.runId), true);
  sqlite.prepare("UPDATE agent_run SET status='interrupted',settled_at=2 WHERE id=?").run(w.runId);
  const nextRunId = newId(ID_PREFIXES.run);
  sqlite
    .prepare(
      "INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,started_at,session_id) VALUES (?,?,?,?,?,'running',1,?)",
    )
    .run(
      nextRunId,
      w.instanceId,
      w.chatId,
      w.projectId,
      newId(ID_PREFIXES.request),
      crypto.randomUUID(),
    );
  assert.throws(() =>
    assertCrewExecutionScope(f.key, row(r.id).generation!, { ...w, runId: nextRunId }),
  );
});
test("held without pending mutation creates durable recovery receipt before releasing", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  db.update(crewResourceRequest)
    .set({ state: "held", mutationId: null })
    .where(eq(crewResourceRequest.id, r.id))
    .run();
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
  assert.ok(
    sqlite
      .prepare("SELECT id FROM lease_mutation WHERE resource_request_id=? AND action='release'")
      .get(r.id),
  );
});
test("stop and delegation terminal freeze writes; parent lead ending keeps worker resource", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  sqlite
    .prepare("UPDATE agent_run SET status='interrupted',settled_at=2 WHERE id=?")
    .run(f.lead.runId);
  reconcileCrewResources();
  assert.equal(row(r.id).state, "active");
  sqlite.prepare("INSERT INTO crew_control(chat_id,mode) VALUES (?,'stopped')").run(f.crewChatId);
  assert.throws(() => assertCrewExecutionScope(f.key, row(r.id).generation!, w));
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
  const g = fixture(),
    v = g.worker(),
    s = g.approved(v);
  advanceCrewResources();
  sqlite
    .prepare(
      "UPDATE delegation SET status='completed',settled_at=2,terminal_reason='done' WHERE id=?",
    )
    .run(v.delegationId);
  assert.throws(() => assertCrewExecutionScope(g.key, row(s.id).generation!, v));
  reconcileCrewResources();
  assert.equal(row(s.id).state, "released");
});
test("lead receives the full request scope and can allocate to its own exact run", () => {
  const f = fixture(),
    w = f.worker(),
    r = requestCrewResource(f.input(w), w);
  deliverCrewResourceEvents();
  const delivery = sqlite
    .prepare(
      "SELECT payload_json,bound_run_id FROM crew_resource_event WHERE request_id=? AND audience='lead'",
    )
    .get(r.id) as { payload_json: string; bound_run_id: string };
  assert.equal(delivery.bound_run_id, f.lead.runId);
  assert.deepEqual(JSON.parse(delivery.payload_json).operations, ["shell"]);
  assert.equal(JSON.parse(delivery.payload_json).environmentId, f.key.environmentId);
  assert.equal(JSON.parse(delivery.payload_json).runId, w.runId);
  assert.equal(crewResourcesReady(w.runId), false);
  releaseCrewResource(r.id, w);
  const input = {
    ...f.input(w),
    runId: f.lead.runId,
    subjectKind: "lead_run" as const,
    delegationId: undefined,
    attempt: undefined,
  };
  const own = requestCrewResource(input, f.lead);
  approveCrewResource({ resourceRequestId: own.id, crewEpoch: 0, expectedRevision: 0 }, f.lead);
  advanceCrewResources();
  assert.equal(row(own.id).state, "active");
  const afterExpiry = new Date(Date.now() + 86400001);
  assert.equal(crewResourcesReady(f.lead.runId, afterExpiry), false);
  assert.throws(() =>
    assertCrewExecutionScope(
      f.key,
      row(own.id).generation!,
      f.lead,
      undefined,
      undefined,
      afterExpiry,
    ),
  );
  assertCrewExecutionScope(f.key, row(own.id).generation!, f.lead, {
    kind: "shell",
    cwd: "/workspace",
  });
  assert.throws(
    () =>
      requestCrewResource({ ...input, clientRequestId: crypto.randomUUID(), attempt: 1 }, f.lead),
    /subject/,
  );
});
test("resource outbox binds once to original run and does not grant by delivery", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  deliverCrewResourceEvents();
  const before = sqlite
    .prepare("SELECT count(*) AS n FROM crew_resource_event WHERE request_id=? AND state='bound'")
    .get(r.id) as { n: number };
  assert.ok(before.n > 0);
  deliverCrewResourceEvents();
  const after = sqlite
    .prepare("SELECT count(*) AS n FROM crew_resource_event WHERE request_id=? AND state='bound'")
    .get(r.id) as { n: number };
  assert.equal(before.n, after.n);
  assert.equal(crewResourcesReady(w.runId), true);
});
test("0066 enforces owner, grant, active/released and composite identity CHECK/FK constraints", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  assert.throws(() =>
    sqlite
      .prepare(
        "UPDATE environment_lease SET holder_instance_id=? WHERE project_id=? AND environment_id=?",
      )
      .run(w.instanceId, f.projectId, f.key.environmentId),
  );
  assert.throws(() =>
    sqlite
      .prepare(
        "UPDATE environment_lease SET holder_crew_chat_id=? WHERE project_id=? AND environment_id=?",
      )
      .run(newId(ID_PREFIXES.chat), f.projectId, f.key.environmentId),
  );
  assert.throws(() =>
    sqlite.prepare("UPDATE crew_resource_request SET grant_id=NULL WHERE id=?").run(r.id),
  );
  assert.throws(() =>
    sqlite.prepare("UPDATE crew_resource_request SET state='released' WHERE id=?").run(r.id),
  );
  assert.throws(() =>
    sqlite
      .prepare("UPDATE crew_resource_request SET instance_id=? WHERE id=?")
      .run(f.lead.instanceId, r.id),
  );
  assert.throws(() =>
    sqlite
      .prepare("UPDATE lease_grant SET grantee_run_id=? WHERE id=?")
      .run(f.lead.runId, row(r.id).grantId),
  );
});
test("DM lease retains instance ownership and Human write semantics", () => {
  const f = fixture();
  const dmId = newId(ID_PREFIXES.chat);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?, ?,'dm','human','owner','owner')",
    )
    .run(dmId, f.projectId);
  sqlite
    .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'agent',?)")
    .run(dmId, f.lead.profileId);
  sqlite.prepare("UPDATE agent_instance SET chat_id=? WHERE id=?").run(dmId, f.lead.instanceId);
  sqlite.prepare("UPDATE agent_run SET chat_id=? WHERE id=?").run(dmId, f.lead.runId);
  const grantId = newId(ID_PREFIXES.remoteToolGrant);
  sqlite
    .prepare(
      "INSERT INTO remote_tool_grant(id,secret_hash,user_id,project_id,chat_id,instance_id,run_id,issued_at) VALUES (?,?,'owner',?,?,?,?,?)",
    )
    .run(grantId, "a".repeat(64), f.projectId, dmId, f.lead.instanceId, f.lead.runId, 1);
  acquireLease(
    { ...f.key, action: "acquire", expectedGeneration: 0, requestId: newId(ID_PREFIXES.request) },
    {
      ...f.human,
      projectId: f.projectId,
      instanceId: f.lead.instanceId,
      chatId: dmId,
      runId: f.lead.runId,
      grantId,
    },
  );
  assert.equal(authorityNow(f.key)?.ownerKind, "instance");
  assertExecutionWrite(f.key, 1, f.human);
});

test("released history does not block a replacement request for the same queued run", () => {
  const f = fixture(),
    w = f.worker(),
    first = f.approved(w);
  advanceCrewResources();
  releaseCrewResource(first.id, w);
  reconcileCrewResources();
  assert.equal(row(first.id).state, "released");
  const replacement = f.approved(w);
  advanceCrewResources();
  assert.equal(crewResourcesReady(w.runId), true);
  recoverAgentRuns();
  const run = sqlite.prepare("SELECT status FROM agent_run WHERE id=?").get(w.runId) as {
    status: string;
  };
  assert.equal(run.status, "queued");
  assert.equal(row(replacement.id).state, "active");
});

test("legacy lease mutations cannot bypass Crew resource approval", () => {
  const f = fixture(),
    w = f.worker();
  sqlite.prepare("INSERT INTO crew_control(chat_id,mode) VALUES (?,'stopped')").run(f.crewChatId);
  assert.throws(
    () =>
      acquireLease(
        {
          ...f.key,
          action: "acquire",
          expectedGeneration: 0,
          requestId: newId(ID_PREFIXES.request),
        },
        f.lead as never,
      ),
    (error: unknown) => error instanceof Error && "code" in error,
  );
  sqlite.prepare("UPDATE crew_control SET mode='active' WHERE chat_id=?").run(f.crewChatId);
  assert.throws(
    () =>
      acquireLease(
        {
          ...f.key,
          action: "acquire",
          expectedGeneration: 0,
          requestId: newId(ID_PREFIXES.request),
        },
        f.lead as never,
      ),
    (error: unknown) => error instanceof Error && "code" in error,
  );
  assert.equal(authorityNow(f.key), undefined);
  void w;
});

test("human cancel is not blocked by a Crew grant", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const executionId = dispatched(f, w, row(r.id).generation!);
  assert.throws(
    () =>
      cancelExecution(
        { executionId, requestId: newId(ID_PREFIXES.request) },
        { ...f.human, now: new Date() },
      ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "cancellation_delivery_unconfirmed",
  );
});

test("external lease release releases the active request and admits the next worker", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const generation = row(r.id).generation!;
  sqlite
    .prepare(
      "UPDATE environment_lease SET state='free', owner_kind=NULL, holder_crew_chat_id=NULL, generation=generation+1 WHERE project_id=? AND environment_id=?",
    )
    .run(f.projectId, f.key.environmentId);
  sqlite
    .prepare(
      "UPDATE lease_authorization SET state='revoked', revoked_at=issued_at+1 WHERE project_id=? AND environment_id=? AND generation=?",
    )
    .run(f.projectId, f.key.environmentId, generation);
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
});

test("lead takeover freezes the old grant and admits the target only after release", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const oldGeneration = row(r.id).generation!;
  const taken = takeoverCrewResource(
    {
      resourceRequestId: r.id,
      target: {
        subjectKind: "delegation",
        delegationId: next.delegationId,
        attempt: 1,
        runId: next.runId,
      },
      clientRequestId: "takeover-one",
    },
    f.lead,
  );
  assert.equal(row(r.id).state, "releasing");
  assert.equal(taken.state, "queued");
  assert.equal(taken.approval, "approved");
  assert.equal(taken.runId, next.runId);
  reconcileCrewResources();
  advanceCrewResources();
  assert.equal(row(r.id).state, "released");
  assert.equal(row(taken.id).state, "active");
  assert.ok(row(taken.id).generation! > oldGeneration);
  const grant = sqlite
    .prepare("SELECT grantee_instance_id, grantee_run_id FROM lease_grant WHERE request_id=?")
    .get(`crew:${taken.id}`) as { grantee_instance_id: string; grantee_run_id: string };
  assert.equal(grant.grantee_instance_id, next.instanceId);
  assert.equal(grant.grantee_run_id, next.runId);
});

test("takeover keeps the target queued while the old execution has not drained", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const generation = row(r.id).generation!;
  dispatched(f, w, generation);
  const taken = takeoverCrewResource(
    {
      resourceRequestId: r.id,
      target: {
        subjectKind: "delegation",
        delegationId: next.delegationId,
        attempt: 1,
        runId: next.runId,
      },
      clientRequestId: "takeover-draining",
    },
    f.lead,
  );
  for (let i = 0; i < 3; i++) {
    reconcileCrewResources();
    advanceCrewResources();
  }
  assert.notEqual(row(r.id).state, "released");
  assert.equal(row(taken.id).state, "queued");
  assert.equal(row(taken.id).generation, null);
  assert.equal(
    sqlite
      .prepare("SELECT count(*) AS n FROM lease_grant WHERE request_id=?")
      .get(`crew:${taken.id}`).n,
    0,
  );
});

test("takeover cannot target a run outside the lead's Crew", () => {
  const f = fixture(),
    other = fixture(),
    w = f.worker(),
    r = f.approved(w),
    intruder = other.worker();
  advanceCrewResources();
  assert.throws(() =>
    takeoverCrewResource(
      {
        resourceRequestId: r.id,
        target: {
          subjectKind: "delegation",
          delegationId: intruder.delegationId,
          attempt: 1,
          runId: intruder.runId,
        },
        clientRequestId: "takeover-cross-crew",
      },
      f.lead,
    ),
  );
});

test("lead can take an active worker grant back to its own run", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const taken = takeoverCrewResource(
    {
      resourceRequestId: r.id,
      target: { subjectKind: "lead_run", runId: f.lead.runId },
      clientRequestId: "takeover-to-lead",
    },
    f.lead,
  );
  assert.equal(taken.subjectKind, "lead_run");
  assert.equal(taken.runId, f.lead.runId);
  assert.equal(taken.state, "queued");
  reconcileCrewResources();
  advanceCrewResources();
  assert.equal(row(r.id).state, "released");
  assert.equal(row(taken.id).state, "active");
  assert.equal(row(taken.id).instanceId, f.lead.instanceId);
});

test("takeover is idempotent and rejects a different target for the same clientRequestId", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    other = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  const input = {
    resourceRequestId: r.id,
    target: {
      subjectKind: "delegation" as const,
      delegationId: next.delegationId,
      attempt: 1,
      runId: next.runId,
    },
    clientRequestId: "takeover-idempotent",
  };
  const first = takeoverCrewResource(input, f.lead);
  assert.equal(takeoverCrewResource(input, f.lead).id, first.id);
  assert.throws(
    () =>
      takeoverCrewResource(
        {
          ...input,
          target: { ...input.target, delegationId: other.delegationId, runId: other.runId },
        },
        f.lead,
      ),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "conflict",
  );
});

test("takeover requires the current lead and a live source grant", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  assert.throws(
    () =>
      takeoverCrewResource(
        {
          resourceRequestId: r.id,
          target: {
            subjectKind: "delegation",
            delegationId: next.delegationId,
            attempt: 1,
            runId: next.runId,
          },
          clientRequestId: "takeover-forbidden",
        },
        w,
      ),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "forbidden",
  );
  releaseCrewResource(r.id, w);
  reconcileCrewResources();
  assert.throws(
    () =>
      takeoverCrewResource(
        {
          resourceRequestId: r.id,
          target: {
            subjectKind: "delegation",
            delegationId: next.delegationId,
            attempt: 1,
            runId: next.runId,
          },
          clientRequestId: "takeover-released",
        },
        f.lead,
      ),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "conflict",
  );
});

test("reconcile recovers a held Crew lease that has no owning request", () => {
  const f = fixture(),
    w = f.worker(),
    r = f.approved(w);
  advanceCrewResources();
  sqlite
    .prepare(
      "UPDATE crew_resource_request SET state='released', approval='revoked', released_at=updated_at WHERE id=?",
    )
    .run(r.id);
  reconcileCrewResources();
  const lease = sqlite
    .prepare("SELECT state FROM environment_lease WHERE project_id=? AND environment_id=?")
    .get(f.projectId, f.key.environmentId) as { state: string };
  assert.equal(lease.state, "free");
  const mutation = sqlite
    .prepare(
      "SELECT action,state,expected_generation FROM lease_mutation WHERE project_id=? AND environment_id=? ORDER BY created_at DESC",
    )
    .get(f.projectId, f.key.environmentId) as {
    action: string;
    state: string;
    expected_generation: number;
  };
  assert.deepEqual(
    { ...mutation },
    { action: "release", state: "completed", expected_generation: 1 },
  );
  const auth = sqlite
    .prepare(
      "SELECT state FROM lease_authorization WHERE project_id=? AND environment_id=? AND generation=1",
    )
    .get(f.projectId, f.key.environmentId) as { state: string };
  assert.equal(auth.state, "revoked");
});

test("Crew lists released workspaces and reopens the retained handle", () => {
  const f = fixture(),
    w = f.worker(),
    next = f.worker(),
    r = f.approved(w);
  assert.equal(advanceCrewResources(), 1);
  const first = row(r.id);
  assert.equal(first.state, "active");
  assert.equal(first.environmentId, f.key.environmentId);
  releaseCrewResource(r.id, w);
  reconcileCrewResources();
  assert.equal(row(r.id).state, "released");
  const listed = listCrewResources(w);
  assert.equal(listed.projectId, f.projectId);
  const workspace = listed.workspaces.find((item) => item.environmentId === f.key.environmentId);
  assert.ok(workspace);
  assert.equal(workspace.kind, "remote_machine");
  assert.equal(workspace.state, "free");
  const reopened = requestCrewResource(
    { ...f.input(next), environmentId: f.key.environmentId },
    next,
  );
  approveCrewResource(
    { resourceRequestId: reopened.id, crewEpoch: 0, expectedRevision: reopened.revision },
    f.lead,
  );
  assert.equal(advanceCrewResources(), 1);
  const current = row(reopened.id);
  assert.equal(current.state, "active");
  assert.equal(current.environmentId, f.key.environmentId);
  assert.equal(current.incarnation, first.incarnation);
  assert.equal(current.generation, first.generation! + 2);
});

test("Project lease capacity and FIFO queue distinct workspace requests", () => {
  const f = fixture();
  sqlite
    .prepare("UPDATE project_profile SET environment_settings_json=? WHERE project_id=?")
    .run(JSON.stringify({ maxLeases: 1 }), f.projectId);
  const secondMachineId = createMachine({ name: "Crew resource machine 2" }, f.human).detail.machine
    .id;
  saveProjectMachineBinding(
    { projectId: f.projectId, machineId: secondMachineId, description: "", expectedRevision: null },
    f.human,
  );
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO project_machine_membership(project_id,machine_id,epoch,state,joined_at) VALUES (?,?,1,'active',1)",
    )
    .run(f.projectId, secondMachineId);
  sqlite
    .prepare(
      "INSERT INTO machine_connection(machine_id,generation,attempt_id,boot_id,status,opened_at,last_seen_at) VALUES (?,1,?,?,'open',1,1)",
    )
    .run(secondMachineId, newId(ID_PREFIXES.request), bootId);
  sqlite
    .prepare(
      "INSERT INTO directory_observation(machine_id,generation,project_id,revision,seq,checked_at,kind,real_path) VALUES (?,1,?,1,1,1,'accessible','/workspace')",
    )
    .run(secondMachineId, f.projectId);
  const secondEnv = remoteEnvironmentId(f.projectId, secondMachineId);
  const firstWorker = f.worker(),
    secondWorker = f.worker();
  const first = f.approved(firstWorker);
  const secondInput = { ...f.input(secondWorker), environmentId: secondEnv };
  const second = requestCrewResource(secondInput, secondWorker);
  approveCrewResource(
    { resourceRequestId: second.id, crewEpoch: 0, expectedRevision: second.revision },
    f.lead,
  );
  assert.equal(advanceCrewResources(), 1);
  assert.equal(row(first.id).state, "active");
  assert.equal(row(second.id).state, "queued");
  releaseCrewResource(first.id, firstWorker);
  reconcileCrewResources();
  assert.equal(advanceCrewResources(), 1);
  assert.equal(row(second.id).state, "active");
  assert.equal(row(second.id).environmentId, secondEnv);
});

function worktreeFixture() {
  const source = mkdtempSync(join(scratch, "source-"));
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  writeFileSync(join(source, "README.md"), "base\n");
  execFileSync("git", ["-C", source, "add", "."]);
  execFileSync("git", [
    "-C",
    source,
    "-c",
    "user.email=test@example.test",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    "base",
  ]);
  const commit = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const projectId = newId(ID_PREFIXES.project);
  const crewChatId = newId(ID_PREFIXES.chat);
  const profileId = accountAssistantId;
  sqlite
    .prepare(
      "INSERT INTO project(id,name,created_by,lead_profile_id) VALUES (?,'Worktree Crew','owner',?)",
    )
    .run(projectId, profileId);
  sqlite
    .prepare(
      "INSERT INTO project_profile(project_id,environment_kind,environment_settings_json,environment_revision,updated_at) VALUES (?,'worktree','{}',1,1)",
    )
    .run(projectId);
  sqlite
    .prepare(
      "INSERT INTO repo_checkout(id,project_id,path,source_kind,source,ref,\"commit\",resolved_at,size_bytes,status) VALUES (?,?,?,'bound_copy',?,'main',?,?,1,'ready')",
    )
    .run(newId(ID_PREFIXES.repoCheckout), projectId, source, source, commit, 1);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by,lead_profile_id) VALUES (?,?,'crew','human','owner','owner',?)",
    )
    .run(crewChatId, projectId, profileId);
  sqlite
    .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'human','owner')")
    .run(crewChatId);
  sqlite
    .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'agent',?)")
    .run(crewChatId, profileId);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO project_member(project_id,agent_profile_id,added_by) VALUES (?,?,'owner')",
    )
    .run(projectId, profileId);
  const instanceId = newId(ID_PREFIXES.instance);
  const runId = newId(ID_PREFIXES.run);
  sqlite
    .prepare("INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)")
    .run(instanceId, profileId, crewChatId, projectId);
  sqlite
    .prepare(
      "INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,started_at,session_id) VALUES (?,?,?,?,?,'running',1,?)",
    )
    .run(runId, instanceId, crewChatId, projectId, newId(ID_PREFIXES.request), crypto.randomUUID());
  const actor = { projectId, instanceId, runId };
  function request(clientRequestId: string, environmentId?: string) {
    return requestCrewResource(
      {
        crewChatId,
        crewEpoch: 0,
        subjectKind: "lead_run",
        runId,
        environmentId,
        operations: ["shell", "file_read", "file_write"],
        clientRequestId,
      },
      actor,
    );
  }
  function approve(r: ReturnType<typeof request>) {
    return approveCrewResource(
      { resourceRequestId: r.id, crewEpoch: 0, expectedRevision: r.revision },
      actor,
    );
  }
  return { actor, crewChatId, request, approve };
}

test("worktree lead requests approves executes read/write and reopens retained workspace", async () => {
  const { actor, crewChatId, request, approve } = worktreeFixture();
  const { projectId, instanceId, runId } = actor;
  const first = request("worktree-request");
  assert.equal(first.state, "queued");
  assert.equal(approve(first).approval, "approved");
  assert.equal(advanceCrewResources(), 1);
  const active = row(first.id);
  assert.equal(active.state, "active");
  const workspace = listCrewResources(actor).workspaces.find(
    (item) => item.environmentId === active.environmentId,
  );
  assert.equal(workspace?.kind, "worktree");
  assert.equal(workspace?.resourceState, "ready");
  const grantId = newId(ID_PREFIXES.remoteToolGrant);
  sqlite
    .prepare(
      "INSERT INTO remote_tool_grant(id,secret_hash,user_id,project_id,chat_id,instance_id,run_id,issued_at) VALUES (?,?,'owner',?,?,?,?,?)",
    )
    .run(
      grantId,
      crypto.randomUUID().replaceAll("-", "").repeat(2),
      projectId,
      crewChatId,
      instanceId,
      runId,
      Date.now(),
    );
  const ctx = {
    userId: "owner",
    projectId,
    chatId: crewChatId,
    instanceId,
    runId,
    grantId,
    bootId,
    now: new Date(),
    requestId: newId(ID_PREFIXES.request),
  };
  const wait = async (executionId: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const view = getExecution(
        { projectId, environmentId: active.environmentId, executionId },
        ctx,
      );
      if (view.terminalAt !== null) return view;
      if (Date.now() > deadline) throw new Error("worktree execution timeout");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const submit = (operation: Parameters<typeof requestExecution>[0]["operation"]) =>
    wait(
      requestExecution(
        {
          projectId,
          environmentId: active.environmentId,
          requestId: newId(ID_PREFIXES.request),
          authorizationGeneration: active.generation!,
          operation,
        },
        ctx,
      ).executionId,
    );
  const write = await submit({
    kind: "file_write",
    path: "notes.txt",
    content: "hello\n",
    mode: "overwrite",
  });
  assert.equal(write.state, "succeeded");
  const read = await submit({ kind: "file_read", path: "notes.txt", maxBytes: 65536 });
  assert.equal(read.state, "succeeded");
  assert.equal(
    read.result && "content" in read.result ? read.result.content : undefined,
    "hello\n",
  );
  const shell = await submit({ kind: "shell", command: "cat notes.txt", waitMs: 1000 });
  assert.equal(shell.state, "succeeded");
  assert.equal(
    shell.result && "stdout" in shell.result ? shell.result.stdout : undefined,
    "hello\n",
  );
  releaseCrewResource(first.id, actor);
  reconcileCrewResources();
  assert.equal(row(first.id).state, "released");
  const retained = listCrewResources(actor).workspaces.find(
    (item) => item.environmentId === active.environmentId,
  );
  assert.equal(retained?.state, "free");
  assert.equal(retained?.resourceState, "retained");
  const reopened = approve(request("worktree-reopen", active.environmentId));
  assert.equal(advanceCrewResources(), 1);
  assert.equal(row(reopened.id).state, "active");
  assert.equal(row(reopened.id).incarnation, active.incarnation);
});

test.each(["queued", "allocated"])(
  "a branch mismatch releases the %s request and advances the next workspace",
  (state) => {
    const f = worktreeFixture();
    const active = f.approve(f.request("initial"));
    assert.equal(advanceCrewResources(), 1);
    const original = row(active.id);
    releaseCrewResource(active.id, f.actor);
    reconcileCrewResources();
    assert.equal(row(active.id).state, "released");
    const root = worktreeRootFor(f.actor.projectId, active.environmentId);
    execFileSync("git", ["-C", root, "checkout", "-q", "--detach"]);
    const conflict = f.approve(f.request("conflict", active.environmentId));
    if (state === "allocated") {
      sqlite
        .prepare("UPDATE crew_resource_request SET state='allocated', incarnation=? WHERE id=?")
        .run(original.incarnation, conflict.id);
    }
    const next = f.approve(f.request("next"));

    assert.equal(advanceCrewResources(), 1);
    const released = row(conflict.id);
    assert.equal(released.state, "released");
    assert.equal(released.approval, "revoked");
    assert.equal(released.reason, "provision_conflict");
    const events = sqlite
      .prepare(
        "SELECT payload_json FROM crew_resource_event WHERE request_id=? AND kind='released'",
      )
      .all(conflict.id) as { payload_json: string }[];
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0]!.payload_json).reason, "provision_conflict");
    assert.equal(row(next.id).state, "active");
    assert.ok(existsSync(root));

    assert.equal(advanceCrewResources(), 0);
    assert.equal(row(conflict.id).revision, released.revision);
  },
);

test("an allocation write failure rolls back only that request and permits retry", () => {
  const f = worktreeFixture();
  const first = f.approve(f.request("first"));
  const failing = f.approve(f.request("failing"));
  const last = f.approve(f.request("last"));
  const root = (environmentId: string) => worktreeRootFor(f.actor.projectId, environmentId);
  sqlite.exec(`CREATE TRIGGER fail_crew_allocation BEFORE INSERT ON lease_mutation
    WHEN NEW.resource_request_id='${failing.id}'
    BEGIN SELECT RAISE(ABORT,'injected allocation failure'); END`);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    assert.equal(sqlite.transaction(advanceCrewResources).immediate(), 2);
    assert.equal(log.mock.calls.length, 1);
    assert.equal(log.mock.calls[0]?.[1], failing.id);
    assert.match(String(log.mock.calls[0]?.[2]), /injected allocation failure/);
    assert.deepEqual(row(failing.id), failing);
    for (const table of [
      "environment_lease",
      "environment_boundary",
      "environment_resource",
      "lease_authorization",
      "lease_grant",
    ]) {
      assert.equal(
        sqlite.prepare(`SELECT 1 FROM ${table} WHERE environment_id=?`).get(failing.environmentId),
        undefined,
      );
    }
    assert.equal(
      sqlite
        .prepare("SELECT 1 FROM crew_resource_event WHERE request_id=? AND kind='allocated'")
        .get(failing.id),
      undefined,
    );
    assert.equal(existsSync(root(failing.environmentId)), false);
    for (const r of [first, last]) {
      assert.equal(row(r.id).state, "active");
      assert.ok(existsSync(root(r.environmentId)));
    }
  } finally {
    log.mockRestore();
    sqlite.exec("DROP TRIGGER fail_crew_allocation");
  }

  assert.equal(advanceCrewResources(), 1);
  assert.equal(row(failing.id).state, "active");
  assert.ok(existsSync(root(failing.environmentId)));
});

test("crew resource events are hidden crew_resource_event messages but still reach the lead run", () => {
  const f = fixture(),
    w = f.worker();
  requestCrewResource(f.input(w), w);
  deliverCrewResourceEvents();
  const ctx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  const events = sqlite
    .prepare(
      "SELECT chat_id AS chatId, sender_kind AS senderKind, delegation_prompt_for_chat_id AS promptFor FROM message WHERE sender_kind = 'crew_resource_event' ORDER BY rowid",
    )
    .all() as { chatId: string; senderKind: string; promptFor: string | null }[];
  assert.ok(events.length > 0, "资源事件落成 crew_resource_event 消息");
  assert.ok(
    events.some((event) => event.promptFor === f.crewChatId),
    "lead 的 requested 事件仍指向 crew chat",
  );
  assert.equal(getChatInfo(f.crewChatId, ctx).messages.count, 0);
  assert.deepEqual(listChatUnread(f.projectId, ctx), []);
  assert.deepEqual(listMessagesFor(ctx, w.chatId), [], "公开消息列表里没有资源事件");
  const leadPending = pendingRunInputs(f.lead.runId, ctx).filter(
    (input) => input.senderKind === "crew_resource_event",
  );
  assert.ok(leadPending.length > 0, "lead run 仍收到资源事件输入");
  assert.equal(firstPendingRunInput(f.lead.runId, ctx)?.message.senderKind, "crew_resource_event");
});
