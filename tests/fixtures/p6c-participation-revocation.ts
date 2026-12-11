import "../../src/contracts/chat";
import { and, eq } from "drizzle-orm";
import { db, sqlite } from "../../src/db";
import {
  agentRun,
  agentRunInput,
  chatMember,
  environmentLease,
  leaseMutation,
  message,
} from "../../src/db/schema";
import { addProjectMember, removeProjectMember } from "../../src/domain/agent";
import {
  appendHumanRunInput,
  markRunInputDelivered,
  queuedRunWork,
  recoverAgentRuns,
} from "../../src/domain/agent-run";
import { ensureInstance, getChat, sendMessage } from "../../src/domain/chat";
import { readChatEffectiveMembers } from "../../src/domain/chat-members";
import { mutateTask } from "../../src/domain/task";
import {
  acquireLease,
  completeLeaseMutation,
  handoffLease,
  reclaimLease,
} from "../../src/server/lease";
import { seedRemoteActor } from "./remote-actors";
import { ID_PREFIXES, newId } from "../../src/contracts/ids";
import { assert, assertionCount, setup, snapshot, seedLease, blocked } from "./p6c-member-fixture";
import { setChatOwnerCompat } from "./crew-chat";

const f = setup({ stayingLead: true });
const pass = (name: string) => console.log(`PASS ${name}`);
const remove = () => removeProjectMember(f.project.id, f.agent.id, f.ctx);
const holder = seedRemoteActor(sqlite, f.ctx.userId, f.project.id, f.bootId);
// 挂靠目标放在 DM 里：Crew 里的实例现在由 coordinator 管（handoff 直接 forbidden），
// 这条用例要验的是「成员被撤销后新的挂靠请求按 not_found 拒绝」，不能先撞上那道门。
const dmInstance = ensureInstance(f.dm.chat.id, f.agent.id, f.ctx);
const pending = seedLease(f, "fencing", holder.instanceId, f.instance.id);
const beforeHandoff = snapshot();
blocked(remove);
assert.deepEqual(snapshot(), beforeHandoff);
completeLeaseMutation(pending.key, new Date(), false);
assert.equal(
  db
    .select()
    .from(environmentLease)
    .where(eq(environmentLease.environmentId, pending.key.environmentId))
    .get()?.holderInstanceId,
  f.instance.id,
);
reclaimLease(
  {
    ...pending.key,
    action: "reclaim",
    confirm: true,
    requestId: newId(ID_PREFIXES.request),
    expectedGeneration: 2,
  },
  { ...f.machineCtx, now: new Date() },
);
assert.equal(
  db
    .select()
    .from(environmentLease)
    .where(eq(environmentLease.environmentId, pending.key.environmentId))
    .get()?.state,
  "free",
);
pass("revoke.handoff-target.resolved-before-removal");

const handoffKey = f.makeMachine();
acquireLease(
  {
    ...handoffKey,
    action: "acquire",
    requestId: newId(ID_PREFIXES.request),
    expectedGeneration: 0,
  },
  holder,
);
const human = { kind: "human" as const, userId: f.ctx.userId, ctx: f.ctx };
for (const crewId of [f.group.id, f.channel.id]) {
  setChatOwnerCompat(
    crewId,
    { kind: "agent", id: f.agent.id },
    getChat(crewId, f.ctx).governanceRevision,
    human,
  );
}
const oldMessages = [
  // 点名按展示名落库成 mention，路由只读那份记录：`@id` 不是点名。
  sendMessage(
    f.group.id,
    { senderKind: "human", senderId: f.ctx.userId, body: `@${f.agent.name} group` },
    f.ctx,
  ),
  sendMessage(
    f.channel.id,
    { senderKind: "human", senderId: f.ctx.userId, body: `@${f.agent.name} channel` },
    f.ctx,
  ),
  sendMessage(
    f.dm.chat.id,
    { senderKind: "human", senderId: f.ctx.userId, body: "DM pending" },
    f.ctx,
  ),
];
// Preserve actual terminal run history while leaving undelivered input for revocation.
for (const row of db.select().from(agentRun).where(eq(agentRun.projectId, f.project.id)).all()) {
  if (row.id !== holder.runId && (row.status === "queued" || row.status === "running"))
    db.update(agentRun)
      .set({ status: "aborted", settledAt: new Date() })
      .where(eq(agentRun.id, row.id))
      .run();
}
// A Group Task start can be admitted but undelivered; it must also be cancelled.
setChatOwnerCompat(
  f.group.id,
  { kind: "agent", id: f.agent.id },
  getChat(f.group.id, f.ctx).governanceRevision,
  human,
);
const taskCreated = mutateTask(
  "create",
  { projectId: f.project.id, title: "admitted Group task" },
  f.ctx,
).detail.task;
const taskAssigned = mutateTask(
  "assign",
  {
    taskId: taskCreated.id,
    expectedRevision: taskCreated.revision,
    targetChatId: f.group.id,
    startNow: true,
  },
  f.ctx,
).detail.task;
const startMessage = db.select().from(message).where(eq(message.taskId, taskAssigned.id)).get()!;
const startInput = db
  .select()
  .from(agentRunInput)
  .where(eq(agentRunInput.messageId, startMessage.id))
  .get()!;
db.update(agentRunInput)
  .set({ admittedAt: new Date() })
  .where(
    and(
      eq(agentRunInput.runId, startInput.runId),
      eq(agentRunInput.messageId, startInput.messageId),
    ),
  )
  .run();
db.update(agentRun)
  .set({ status: "aborted", settledAt: new Date() })
  .where(eq(agentRun.id, startInput.runId))
  .run();
for (const crewId of [f.group.id, f.channel.id]) {
  setChatOwnerCompat(
    crewId,
    { kind: "agent", id: f.lead.id },
    getChat(crewId, f.ctx).governanceRevision,
    human,
  );
}
const pendingInputs = db.select().from(agentRunInput).all();
assert.ok(pendingInputs.length >= 4);
const originalRuns = db.select().from(agentRun).all();
const oldAgentContext = {
  ...f.ctx,
  agent: { agentProfileId: f.agent.id, instanceId: f.instance.id, runId: startInput.runId },
};
remove();
for (const input of pendingInputs) {
  const actual = db
    .select()
    .from(agentRunInput)
    .where(and(eq(agentRunInput.runId, input.runId), eq(agentRunInput.messageId, input.messageId)))
    .get()!;
  assert.equal(actual.disposition, "cancelled");
  assert.equal(actual.cancelReason, "membership_revoked");
  assert.deepEqual(actual.admittedAt, input.admittedAt);
}
assert.deepEqual(db.select().from(agentRun).all(), originalRuns);
assert.ok(getChat(f.dm.chat.id, f.ctx).archivedAt);
assert.equal(
  db
    .select()
    .from(chatMember)
    .where(and(eq(chatMember.chatId, f.group.id), eq(chatMember.memberId, f.agent.id)))
    .all().length,
  0,
);
pass("revoke.pending.all-chats-and-admitted-cancelled");

const revokedSnapshot = snapshot();
sqlite.exec("SAVEPOINT replay_revoked");
try {
  for (const old of oldMessages) {
    if (old.chatId === f.dm.chat.id)
      assert.throws(() => appendHumanRunInput(old, f.ctx), { code: "conflict" });
    else appendHumanRunInput(old, f.ctx);
  }
  assert.equal(
    sqlite
      .prepare(
        "SELECT count(*) AS n FROM agent_run r JOIN agent_instance i ON i.id=r.instance_id WHERE i.agent_profile_id=? AND r.status IN ('queued','running')",
      )
      .get(f.agent.id)?.n,
    0,
    "撤销成员不得重新获得运行；Crew 当前 lead 仍可接收输入",
  );
} finally {
  sqlite.exec("ROLLBACK TO replay_revoked; RELEASE replay_revoked");
}
assert.deepEqual(snapshot(), revokedSnapshot);
assert.throws(() => ensureInstance(f.group.id, f.agent.id, f.ctx), { code: "not_found" });
assert.throws(
  () =>
    sendMessage(
      f.group.id,
      { senderKind: "agent", senderId: f.agent.id, body: "old identity" },
      oldAgentContext,
    ),
  { code: "not_found" },
);
assert.throws(
  () => markRunInputDelivered(startInput.runId, startInput.messageId, oldAgentContext),
  { code: "not_found" },
);
assert.deepEqual(snapshot(), revokedSnapshot);
const revokedRunIds = new Set(
  originalRuns
    .filter(
      (r: typeof agentRun.$inferSelect) =>
        r.instanceId === f.instance.id || r.chatId === f.dm.chat.id,
    )
    .map((r: typeof agentRun.$inferSelect) => r.id),
);
const beforeNewMessageRuns = db
  .select()
  .from(agentRun)
  .all()
  .filter((r: typeof agentRun.$inferSelect) => revokedRunIds.has(r.id));
const beforeNewMessageInputs = db
  .select()
  .from(agentRunInput)
  .all()
  .filter((i: typeof agentRunInput.$inferSelect) => revokedRunIds.has(i.runId));
sendMessage(
  f.group.id,
  { senderKind: "human", senderId: f.ctx.userId, body: `@${f.agent.id} removed` },
  f.ctx,
);
sendMessage(
  f.channel.id,
  { senderKind: "human", senderId: f.ctx.userId, body: `@${f.agent.id} removed` },
  f.ctx,
);
assert.deepEqual(
  db
    .select()
    .from(agentRun)
    .all()
    .filter((r: typeof agentRun.$inferSelect) => revokedRunIds.has(r.id)),
  beforeNewMessageRuns,
);
assert.deepEqual(
  db
    .select()
    .from(agentRunInput)
    .all()
    .filter((i: typeof agentRunInput.$inferSelect) => revokedRunIds.has(i.runId)),
  beforeNewMessageInputs,
);
assert.ok(
  !queuedRunWork().some((work) =>
    originalRuns.some(
      (run: typeof agentRun.$inferSelect) => run.id === work.run.id && run.id !== holder.runId,
    ),
  ),
);
pass("revoke.stale-message-and-old-run-grant.zero-delivery");

const beforeRejectedHandoff = snapshot();
assert.throws(
  () =>
    handoffLease(
      {
        ...handoffKey,
        action: "handoff",
        requestId: newId(ID_PREFIXES.request),
        expectedGeneration: 1,
        targetInstanceId: dmInstance.id,
      },
      holder,
    ),
  { code: "not_found" },
);
assert.deepEqual(
  snapshot(),
  beforeRejectedHandoff,
  "invalid handoff target must not persist a mutation",
);
pass("revoke.handoff-new-request.denied-with-zero-writes");

const cancelledInputs = db.select().from(agentRunInput).all();
const historicalRuns = db.select().from(agentRun).all();
addProjectMember(f.project.id, f.agent.id, f.ctx);
const members = (chatId: string) =>
  readChatEffectiveMembers(chatId, f.project.id).some(
    (member) => member.memberKind === "agent" && member.memberId === f.agent.id,
  );
assert.equal(members(f.channel.id), false, "重新加入 Project 不自动恢复 Crew 成员");
assert.equal(members(f.dm.chat.id), true);
assert.equal(members(f.group.id), false);
assert.equal(
  db
    .select()
    .from(chatMember)
    .where(and(eq(chatMember.chatId, f.group.id), eq(chatMember.memberId, f.agent.id)))
    .all().length,
  0,
);
assert.equal(getChat(f.dm.chat.id, f.ctx).archivedAt, undefined);
assert.throws(() => ensureInstance(f.group.id, f.agent.id, f.ctx), { code: "not_found" });
// An old Group instance cannot become a handoff target merely by rejoining the Project.
// Crew 里的实例由 coordinator 管，挂靠请求现在直接 forbidden；被拒且零写入才是这条的性质。
const beforeRejoinedHandoff = snapshot();
assert.throws(
  () =>
    handoffLease(
      {
        ...handoffKey,
        action: "handoff",
        requestId: newId(ID_PREFIXES.request),
        expectedGeneration: 1,
        targetInstanceId: f.instance.id,
      },
      holder,
    ),
  { code: "forbidden" },
);
assert.deepEqual(snapshot(), beforeRejoinedHandoff);
const released = db
  .select()
  .from(environmentLease)
  .where(eq(environmentLease.environmentId, pending.key.environmentId))
  .get()!;
completeLeaseMutation(pending.key, new Date(), false);
assert.deepEqual(
  db
    .select()
    .from(environmentLease)
    .where(eq(environmentLease.environmentId, pending.key.environmentId))
    .get(),
  released,
);
assert.equal(
  db.select().from(leaseMutation).where(eq(leaseMutation.id, pending.pendingMutationId!)).get()
    ?.state,
  "completed",
);
assert.equal(released.holderInstanceId, null);
sqlite.exec("SAVEPOINT replay_rejoined");
try {
  for (const old of oldMessages) appendHumanRunInput(old, f.ctx);
} finally {
  sqlite.exec("ROLLBACK TO replay_rejoined; RELEASE replay_rejoined");
}
assert.deepEqual(db.select().from(agentRunInput).all(), cancelledInputs);
assert.deepEqual(db.select().from(agentRun).all(), historicalRuns);
recoverAgentRuns();
assert.deepEqual(
  db.select().from(agentRunInput).all(),
  cancelledInputs,
  "restart recovery cannot revive cancelled input",
);
const dmBefore = f.dm.chat.id;
const fresh = sendMessage(
  dmBefore,
  { senderKind: "human", senderId: f.ctx.userId, body: "New work after rejoin" },
  f.ctx,
);
assert.equal(fresh.chatId, dmBefore);
assert.equal(
  db.select().from(agentRunInput).where(eq(agentRunInput.messageId, fresh.id)).all().length,
  1,
);
assert.deepEqual(
  db
    .select()
    .from(agentRunInput)
    .all()
    .filter((row: typeof agentRunInput.$inferSelect) => row.messageId !== fresh.id),
  cancelledInputs,
);
pass("rejoin.only-channel-and-existing-dm.new-input-only");

console.log(`p6c-participation-revocation: ${assertionCount} assertions passed`);
