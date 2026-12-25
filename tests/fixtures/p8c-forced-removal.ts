import { and, eq } from "drizzle-orm";

import { ID_PREFIXES, newId } from "../../src/contracts/ids";
import { remoteEnvironmentId } from "../../src/contracts/environment";
import { environmentTarget } from "../../src/server/environment-target";
import { projectMemberRemovalOutcomeSchema } from "../../src/contracts/project-member-removal";
import type { ProjectMemberRemovalBlockers } from "../../src/contracts/project-member-removal";
import { db, sqlite } from "../../src/db";
import {
  agentInstance,
  agentRun,
  chat,
  chatMember,
  diagnosticEvent,
  leaseAuthorization,
  leaseMutation,
  environmentLease,
  projectMember,
  task,
} from "../../src/db/schema";
import {
  addProjectMember,
  createAgentProfile,
  forceRemoveProjectMember,
  removeProjectMember,
} from "../../src/domain/agent";
import { createDirectChat, ensureInstance, getChat } from "../../src/domain/chat";
import { saveProjectMachineBinding } from "../../src/domain/machine";
import { createProject, setProjectLead } from "../../src/domain/project";
import { mutateTask } from "../../src/domain/task";
import { openInitialMembership } from "../../src/server/membership";
import { completeLeaseMutation } from "../../src/server/lease";
import {
  assert,
  assertionCount,
  blocked,
  seedLease,
  seedRun,
  seedTask,
  setup,
  snapshot,
} from "./p6c-member-fixture";
import type { Fixture } from "./p6c-member-fixture";
import { createCrewChat, setChatOwnerCompat, crewInput } from "./crew-chat";

type LeaseKey = { projectId: string; environmentId: string };

const leaseRow = (key: LeaseKey) =>
  db
    .select()
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, key.projectId),
        eq(environmentLease.environmentId, key.environmentId),
      ),
    )
    .get();
const authorizationRow = (key: LeaseKey, generation: number) =>
  db
    .select()
    .from(leaseAuthorization)
    .where(
      and(
        eq(leaseAuthorization.projectId, key.projectId),
        eq(leaseAuthorization.environmentId, key.environmentId),
        eq(leaseAuthorization.generation, generation),
      ),
    )
    .get();
const pendingMutationRow = (key: LeaseKey) =>
  db
    .select()
    .from(leaseMutation)
    .where(
      and(
        eq(leaseMutation.projectId, key.projectId),
        eq(leaseMutation.environmentId, key.environmentId),
        eq(leaseMutation.state, "pending"),
      ),
    )
    .get();
const membershipRow = (projectId: string, agentProfileId: string) =>
  db
    .select()
    .from(projectMember)
    .where(
      and(eq(projectMember.projectId, projectId), eq(projectMember.agentProfileId, agentProfileId)),
    )
    .get();
const chatRow = (chatId: string) => db.select().from(chat).where(eq(chat.id, chatId)).get();
const runStatusOf = (runId: string) =>
  db
    .select({ status: agentRun.status, settledAt: agentRun.settledAt })
    .from(agentRun)
    .where(eq(agentRun.id, runId))
    .get();
const taskRow = (taskId: string) => db.select().from(task).where(eq(task.id, taskId)).get();
const agentMemberRows = (chatId: string) =>
  db
    .select()
    .from(chatMember)
    .where(and(eq(chatMember.chatId, chatId), eq(chatMember.memberKind, "agent")))
    .all();
const diagnosticRows = (projectId: string, event: string) =>
  db
    .select()
    .from(diagnosticEvent)
    .where(and(eq(diagnosticEvent.projectId, projectId), eq(diagnosticEvent.event, event)))
    .all();

function insertHeldLease(key: LeaseKey, holderInstanceId: string) {
  db.insert(environmentLease)
    .values({
      ownerKind: "instance",
      ...key,
      generation: 1,
      state: "held",
      holderInstanceId,
      changedAt: new Date(),
    })
    .run();
  db.insert(leaseAuthorization)
    .values({
      ownerKind: "instance",
      ...key,
      generation: 1,
      state: "active",
      holderInstanceId,
      reason: "acquire",
      issuedAt: new Date(),
    })
    .run();
}

function insertDispatchedExecution(options: {
  bootId: string;
  key: LeaseKey;
  holderInstanceId: string;
  runId: string;
  chatId: string;
}) {
  const now = Date.now();
  const transportMachineId =
    environmentTarget(options.key.projectId, options.key.environmentId)?.machineId ?? "";
  sqlite
    .prepare(
      "INSERT INTO machine_connection(machine_id,generation,attempt_id,boot_id,status,opened_at,last_seen_at,seq) VALUES (?,1,?,?,'open',?,?,0)",
    )
    .run(transportMachineId, `p8c-${newId(ID_PREFIXES.request)}`, options.bootId, now, now);
  sqlite
    .prepare(
      "INSERT INTO worker_exchange_frame(machine_id,connection_generation,seq,payload_hash,response_json,created_at) VALUES (?,1,1,?,'{}',?)",
    )
    .run(transportMachineId, "a".repeat(64), now);
  sqlite
    .prepare(
      `INSERT INTO remote_execution(
        id,project_id,environment_id,machine_id,authorization_generation,holder_instance_id,run_id,chat_id,
        request_id,payload_hash,operation_json,state,created_at,dispatch_deadline_at,
        dispatch_connection_generation,dispatch_seq,dispatched_at
      ) VALUES (?,?,?,?,1,?,?,?,?,?,'{}','dispatched',?,?,1,1,?)`,
    )
    .run(
      newId(ID_PREFIXES.execution),
      options.key.projectId,
      options.key.environmentId,
      transportMachineId,
      options.holderInstanceId,
      options.runId,
      options.chatId,
      newId(ID_PREFIXES.request),
      "b".repeat(64),
      now,
      now + 60_000,
      now,
    );
}

function ownGroupByAgent(f: Fixture) {
  const current = getChat(f.group.id, f.ctx);
  if (current.leadProfileId === f.agent.id) return;
  setChatOwnerCompat(f.group.id, { kind: "agent", id: f.agent.id }, current.governanceRevision, {
    kind: "human",
    userId: f.ctx.userId,
    ctx: f.ctx,
  });
}

function ownChannelByAgent(f: Fixture) {
  sqlite.prepare("UPDATE chat SET lead_profile_id=? WHERE id=?").run(f.agent.id, f.channel.id);
}

const removalCtx = (f: Fixture) => ({ ...f.machineCtx, now: new Date() });

function switchProjectLeadAway(f: Fixture) {
  const replacement = createAgentProfile(
    { name: "Staying project lead", persona: "", harness: "pi" },
    f.ctx,
  );
  addProjectMember(f.project.id, replacement.id, f.ctx);
  setProjectLead(f.project.id, replacement.id, f.ctx, new Date());
}

const sortedIds = (ids: readonly string[]) =>
  [...ids].sort((left, right) => left.localeCompare(right));

function scenarioNormal() {
  const f = setup();
  switchProjectLeadAway(f);
  const lease = seedLease(f, "held");
  const queuedRun = seedRun(f, "queued");
  const channelInstance = ensureInstance(f.channel.id, f.agent.id, f.ctx);
  const runningRun = seedRun(f, "running", channelInstance.id, f.channel.id);
  const dmTask = seedTask(f, "assigned");
  const finishedTask = seedTask(f, "finished");
  const groupTask = seedTask(f, "assigned", f.group.id);
  ownGroupByAgent(f);
  ownChannelByAgent(f);
  assert.equal(chatRow(f.group.id)!.leadProfileId, f.agent.id);
  assert.equal(chatRow(f.channel.id)!.leadProfileId, f.agent.id);

  const before = snapshot();
  blocked(() => removeProjectMember(f.project.id, f.agent.id, f.ctx));
  assert.deepEqual(snapshot(), before);

  const outcome = forceRemoveProjectMember(f.project.id, f.agent.id, removalCtx(f));
  assert.deepEqual(projectMemberRemovalOutcomeSchema.parse(outcome), outcome);
  assert.equal(outcome.removed, true);
  assert.deepEqual(sortedIds(outcome.abortedRunIds), sortedIds([queuedRun, runningRun]));
  assert.deepEqual(
    sortedIds(outcome.ownerTransferredChatIds),
    sortedIds([f.group.id, f.channel.id]),
  );
  assert.deepEqual(outcome.unassignedTaskIds, [dmTask]);
  assert.equal(outcome.leases.length, 1);
  assert.equal(
    outcome.leases[0].machineId,
    environmentTarget(f.project.id, lease.key.environmentId)!.machineId,
  );
  assert.equal(outcome.leases[0].outcome, "released");
  assert.equal(outcome.leases[0].reason, null);

  assert.equal(runStatusOf(queuedRun)!.status, "aborted");
  assert.equal(runStatusOf(runningRun)!.status, "aborted");
  assert.notEqual(runStatusOf(runningRun)!.settledAt, null);

  assert.equal(chatRow(f.group.id)!.leadProfileId, null);
  assert.equal(chatRow(f.group.id)!.ownerKind, "human");
  assert.equal(chatRow(f.channel.id)!.leadProfileId, null);
  assert.equal(chatRow(f.channel.id)!.ownerKind, "human");
  assert.deepEqual(agentMemberRows(f.group.id), []);
  assert.equal(agentMemberRows(f.dm.chat.id).length, 1);

  assert.equal(leaseRow(lease.key)!.state, "free");
  assert.equal(leaseRow(lease.key)!.holderInstanceId, null);
  assert.equal(leaseRow(lease.key)!.generation, 2);
  assert.equal(authorizationRow(lease.key, 1)!.state, "revoked");
  assert.notEqual(authorizationRow(lease.key, 1)!.revokedAt, null);
  assert.equal(authorizationRow(lease.key, 2)!.state, "free");
  assert.deepEqual(diagnosticRows(f.project.id, "project_member.removal_lease_retained"), []);

  assert.equal(taskRow(dmTask)!.status, "proposed");
  assert.equal(taskRow(dmTask)!.chatId, null);
  assert.equal(taskRow(finishedTask)!.status, "finished");
  assert.equal(taskRow(finishedTask)!.chatId, f.dm.chat.id);
  assert.equal(taskRow(groupTask)!.status, "assigned");
  assert.equal(taskRow(groupTask)!.chatId, f.group.id);

  assert.equal(chatRow(f.dm.chat.id)!.archivedAt !== null, true);
  assert.equal(membershipRow(f.project.id, f.agent.id), undefined);
  assert.equal(diagnosticRows(f.project.id, "project_member.removed").length, 1);

  const afterFirst = snapshot();
  const second = forceRemoveProjectMember(f.project.id, f.agent.id, removalCtx(f));
  assert.equal(second.removed, false);
  assert.deepEqual(second.abortedRunIds, []);
  assert.deepEqual(second.ownerTransferredChatIds, []);
  assert.deepEqual(second.unassignedTaskIds, []);
  assert.deepEqual(second.leases, []);
  assert.deepEqual(snapshot(), afterFirst);
}

function scenarioRetained() {
  const f = setup();
  switchProjectLeadAway(f);
  const lease = seedLease(f, "held");
  const run = seedRun(f, "running");
  insertDispatchedExecution({
    bootId: f.bootId,
    key: lease.key,
    holderInstanceId: f.instance.id,
    runId: run,
    chatId: f.group.id,
  });

  const outcome = forceRemoveProjectMember(f.project.id, f.agent.id, removalCtx(f));
  assert.equal(outcome.removed, true);
  assert.equal(outcome.leases.length, 1);
  assert.equal(outcome.leases[0].outcome, "retained");
  assert.equal(outcome.leases[0].reason, "pending_dispatched_executions");

  assert.equal(leaseRow(lease.key)!.state, "fencing");
  assert.equal(leaseRow(lease.key)!.holderInstanceId, f.instance.id);
  assert.equal(leaseRow(lease.key)!.generation, 1);
  assert.equal(authorizationRow(lease.key, 1)!.state, "draining");
  assert.equal(pendingMutationRow(lease.key)!.action, "reclaim");
  assert.equal(pendingMutationRow(lease.key)!.expectedGeneration, 1);

  const retained = diagnosticRows(f.project.id, "project_member.removal_lease_retained");
  assert.equal(retained.length, 1);
  assert.equal(retained[0]!.level, "warn");
  assert.equal(retained[0]!.event, "project_member.removal_lease_retained");
  assert.equal(JSON.parse(retained[0]!.data!).reason, "pending_dispatched_executions");

  assert.equal(membershipRow(f.project.id, f.agent.id), undefined);
  assert.equal(chatRow(f.dm.chat.id)!.archivedAt !== null, true);
  assert.equal(runStatusOf(run)!.status, "aborted");
}

function scenarioFencing() {
  const f = setup();
  switchProjectLeadAway(f);
  const fencing = seedLease(f, "fencing");
  const beforeLease = leaseRow(fencing.key);
  const beforeMutation = db
    .select()
    .from(leaseMutation)
    .where(eq(leaseMutation.id, fencing.pendingMutationId!))
    .get();

  const outcome = forceRemoveProjectMember(f.project.id, f.agent.id, removalCtx(f));
  assert.deepEqual(outcome.leases, []);
  assert.deepEqual(leaseRow(fencing.key), beforeLease);
  assert.deepEqual(
    db.select().from(leaseMutation).where(eq(leaseMutation.id, fencing.pendingMutationId!)).get(),
    beforeMutation,
  );
  assert.deepEqual(diagnosticRows(f.project.id, "project_member.removal_lease_retained"), []);
  assert.equal(membershipRow(f.project.id, f.agent.id), undefined);
}

function scenarioHandoff() {
  const f = setup();
  switchProjectLeadAway(f);
  const holderAgent = createAgentProfile({ name: "Holder", persona: "", harness: "pi" }, f.ctx);
  addProjectMember(f.project.id, holderAgent.id, f.ctx);
  const holderDm = createDirectChat(f.project.id, holderAgent.id, f.ctx);
  const holderInstance = ensureInstance(holderDm.chat.id, holderAgent.id, f.ctx);
  const leavingTarget = ensureInstance(f.dm.chat.id, f.agent.id, f.ctx);
  assert.notEqual(holderInstance.id, leavingTarget.id);

  const handoff = seedLease(f, "fencing", holderInstance.id, leavingTarget.id);
  const held = seedLease(f, "held");
  const run = seedRun(f, "queued");
  const dmTask = seedTask(f, "assigned");
  const groupTask = seedTask(f, "assigned", f.group.id);
  ownGroupByAgent(f);

  const handoffBefore = {
    lease: leaseRow(handoff.key),
    authorization: authorizationRow(handoff.key, 1),
    mutation: db
      .select()
      .from(leaseMutation)
      .where(eq(leaseMutation.id, handoff.pendingMutationId!))
      .get(),
    holderMembership: membershipRow(f.project.id, holderAgent.id),
    holderRunlessInstance: db
      .select()
      .from(agentInstance)
      .where(eq(agentInstance.id, holderInstance.id))
      .get(),
  };

  const beforeBlocked = snapshot();
  const blockedError = blocked(() => removeProjectMember(f.project.id, f.agent.id, f.ctx));
  assert.deepEqual(snapshot(), beforeBlocked);
  const details = (blockedError as Error & { details?: ProjectMemberRemovalBlockers }).details;
  const leaseBlock = details?.blockers.find((blocker) => blocker.kind === "leases");
  assert.equal(leaseBlock?.kind, "leases");
  if (leaseBlock?.kind !== "leases") throw new Error("Expected lease blockers");
  const handoffItem = leaseBlock.items.find(
    (item) => item.key.environmentId === handoff.key.environmentId,
  );
  assert.equal(handoffItem?.relation, "handoff_target");
  assert.equal(handoffItem?.pendingMutationId, handoff.pendingMutationId);
  assert.equal(handoffItem?.holderInstanceId, holderInstance.id);

  const outcome = forceRemoveProjectMember(f.project.id, f.agent.id, removalCtx(f));
  assert.deepEqual(projectMemberRemovalOutcomeSchema.parse(outcome), outcome);
  assert.equal(outcome.removed, true);

  assert.deepEqual(outcome.abortedRunIds, [run]);
  assert.equal(runStatusOf(run)!.status, "aborted");
  assert.deepEqual(
    sortedIds(outcome.ownerTransferredChatIds),
    sortedIds([f.channel.id, f.group.id]),
  );
  assert.equal(chatRow(f.group.id)!.leadProfileId, null);
  assert.deepEqual(outcome.unassignedTaskIds, [dmTask]);
  assert.equal(taskRow(dmTask)!.status, "proposed");
  assert.equal(taskRow(dmTask)!.chatId, null);
  assert.equal(taskRow(groupTask)!.status, "assigned");
  assert.equal(taskRow(groupTask)!.chatId, f.group.id);
  assert.deepEqual(agentMemberRows(f.group.id), []);
  assert.equal(agentMemberRows(f.dm.chat.id).length, 1);
  assert.equal(outcome.leases.length, 1);
  assert.equal(
    outcome.leases[0].machineId,
    environmentTarget(f.project.id, held.key.environmentId)!.machineId,
  );
  assert.equal(outcome.leases[0].outcome, "released");
  assert.equal(leaseRow(held.key)!.state, "free");

  assert.deepEqual(leaseRow(handoff.key), handoffBefore.lease);
  assert.deepEqual(authorizationRow(handoff.key, 1), handoffBefore.authorization);
  assert.deepEqual(
    db.select().from(leaseMutation).where(eq(leaseMutation.id, handoff.pendingMutationId!)).get(),
    handoffBefore.mutation,
  );
  assert.equal(leaseRow(handoff.key)!.state, "fencing");
  assert.notEqual(leaseRow(handoff.key)!.state, "free");
  assert.equal(diagnosticRows(f.project.id, "project_member.removal_lease_retained").length, 0);

  const stranded = diagnosticRows(
    f.project.id,
    "project_member.removal_handoff_target_left_pending",
  );
  assert.equal(stranded.length, 1);
  assert.equal(stranded[0]!.level, "warn");
  const strandedData = JSON.parse(stranded[0]!.data!) as {
    machineId: string;
    pendingMutationId: string;
    targetInstanceId: string;
  };
  assert.equal(
    strandedData.machineId,
    environmentTarget(f.project.id, handoff.key.environmentId)!.machineId,
  );
  assert.equal(strandedData.pendingMutationId, handoff.pendingMutationId);
  assert.equal(strandedData.targetInstanceId, leavingTarget.id);

  assert.deepEqual(membershipRow(f.project.id, holderAgent.id), handoffBefore.holderMembership);
  assert.deepEqual(
    db.select().from(agentInstance).where(eq(agentInstance.id, holderInstance.id)).get(),
    handoffBefore.holderRunlessInstance,
  );
  assert.equal(membershipRow(f.project.id, f.agent.id), undefined);
  assert.equal(chatRow(f.dm.chat.id)!.archivedAt !== null, true);

  completeLeaseMutation(handoff.key, new Date(), false);
  const landed = leaseRow(handoff.key)!;
  assert.equal(membershipRow(f.project.id, f.agent.id), undefined);
  assert.equal(landed.state, "fencing");
  assert.notEqual(landed.state, "free");
  assert.equal(landed.holderInstanceId, holderInstance.id);
  assert.equal(pendingMutationRow(handoff.key)!.state, "pending");
  console.log("p8c handoff target gate: refused (safe)");
}

function scenarioIsolation() {
  const f = setup();
  switchProjectLeadAway(f);
  const machine = f.makeMachine();
  insertHeldLease(machine, f.instance.id);

  const projectB = createProject({ name: "P8c B" }, f.ctx);
  addProjectMember(projectB.id, f.agent.id, f.ctx);
  const dmB = createDirectChat(projectB.id, f.agent.id, f.ctx);
  const groupB = createCrewChat(
    projectB.id,
    crewInput({
      projectId: projectB.id,
      title: "B Group",
      initialOwner: { kind: "human", id: f.ctx.userId },
      members: [
        { kind: "human", id: f.ctx.userId },
        { kind: "agent", id: f.agent.id },
      ],
    }),
    { kind: "human", userId: f.ctx.userId, ctx: f.ctx },
  );
  const instanceB = ensureInstance(groupB.id, f.agent.id, f.ctx);
  const machineIdB = environmentTarget(f.project.id, machine.environmentId)!.machineId!;
  const keyB: LeaseKey = {
    projectId: projectB.id,
    environmentId: remoteEnvironmentId(projectB.id, machineIdB),
  };
  saveProjectMachineBinding(
    {
      projectId: projectB.id,
      machineId: machineIdB,
      description: "other project",
      expectedRevision: null,
    },
    f.machineCtx,
  );
  openInitialMembership(db, {
    projectId: projectB.id,
    machineId: machineIdB,
    now: f.machineCtx.now,
  });
  insertHeldLease(keyB, instanceB.id);
  const runB = newId(ID_PREFIXES.run);
  db.insert(agentRun)
    .values({
      id: runB,
      instanceId: instanceB.id,
      chatId: groupB.id,
      projectId: projectB.id,
      requestId: f.ctx.requestId,
      status: "running",
      sessionId: instanceB.id,
      startedAt: new Date(),
    })
    .run();
  const taskB = mutateTask("create", { projectId: projectB.id, title: "B Task" }, f.ctx).detail
    .task;
  const assignedB = mutateTask(
    "assign",
    {
      taskId: taskB.id,
      expectedRevision: taskB.revision,
      targetChatId: dmB.chat.id,
      startNow: false,
    },
    f.ctx,
  ).detail.task;
  const agentB = createProject({ name: "P8c B2" }, f.ctx);
  assert.notEqual(agentB.id, projectB.id);

  const before = {
    lease: leaseRow(keyB),
    authorization: authorizationRow(keyB, 1),
    run: db.select().from(agentRun).where(eq(agentRun.id, runB)).get(),
    task: taskRow(assignedB.id),
    membership: membershipRow(projectB.id, f.agent.id),
    dm: chatRow(dmB.chat.id),
    group: chatRow(groupB.id),
    members: agentMemberRows(groupB.id),
  };

  const outcome = forceRemoveProjectMember(f.project.id, f.agent.id, removalCtx(f));
  assert.equal(outcome.removed, true);
  assert.equal(
    outcome.leases[0]!.machineId,
    environmentTarget(f.project.id, machine.environmentId)!.machineId,
  );
  assert.equal(outcome.leases[0]!.outcome, "released");
  assert.equal(leaseRow(machine)!.state, "free");

  assert.deepEqual(leaseRow(keyB), before.lease);
  assert.deepEqual(authorizationRow(keyB, 1), before.authorization);
  assert.deepEqual(db.select().from(agentRun).where(eq(agentRun.id, runB)).get(), before.run);
  assert.deepEqual(taskRow(assignedB.id), before.task);
  assert.deepEqual(membershipRow(projectB.id, f.agent.id), before.membership);
  assert.deepEqual(chatRow(dmB.chat.id), before.dm);
  assert.deepEqual(chatRow(groupB.id), before.group);
  assert.deepEqual(agentMemberRows(groupB.id), before.members);
  assert.equal(pendingMutationRow(keyB), undefined);
}

const scenario = process.argv[2];
if (scenario === "normal") scenarioNormal();
else if (scenario === "retained") scenarioRetained();
else if (scenario === "fencing") scenarioFencing();
else if (scenario === "handoff") scenarioHandoff();
else if (scenario === "isolation") scenarioIsolation();
else throw new Error(`unknown scenario: ${scenario ?? "<none>"}`);
console.log(`p8c forced removal ${scenario} ok (${assertionCount} assertions)`);
