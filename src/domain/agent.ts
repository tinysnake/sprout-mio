import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type {
  AgentProfile,
  CreateAgentProfileInput,
  ProjectMember,
  UpdateAgentProfileInput,
} from "../contracts/agent";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { publishAgentProfileChange } from "./change-feed";
import {
  agentInstance,
  agentProfile,
  agentRun,
  chat,
  chatMember,
  diagnosticEvent,
  leaseMutation,
  machine,
  environment,
  environmentHost,
  environmentLease,
  projectEnvironment,
  projectMember,
  project,
  task,
} from "../db/schema";
import {
  projectMemberRemovalBlockersSchema,
  projectMemberRemovalOutcomeSchema,
} from "../contracts/project-member-removal";
import type {
  ProjectMemberRemovalBlocker,
  ProjectMemberRemovalBlockers,
  ProjectMemberRemovalLeaseOutcome,
  ProjectMemberRemovalLeaseRef,
  ProjectMemberRemovalOutcome,
  ProjectMemberRemovalRunRef,
  ProjectMemberRemovalOwnerRef,
  ProjectMemberRemovalTaskRef,
} from "../contracts/project-member-removal";
import { assertProjectAccess } from "./access";
import type { ProjectContext } from "./access";
import { abortAgentRun } from "./agent-run";
import { stopAssistantBrainTasksForChats } from "./assistant-brain";
import {
  getChat,
  initializeCrewLead,
  revokeProjectAgentEnrollment,
  revokeProjectAgentEnrollmentUnchecked,
} from "./chat";
import { readChatEffectiveMembers } from "./chat-members";
import { firstEligibleProjectLead, onProjectLeadChanged } from "./lead-state";
import { deliverPendingCollab } from "./collab";
import { writeIdentity } from "./identity-write";
import type { IdentityWriteHooks } from "./identity-write";
import type { MachineContext } from "./machine";
import { mutateTask } from "./task";
import { clearRunActivity } from "../server/pi-host/run-activity";
import { LeaseError, reclaimLeaseInTransaction } from "../server/lease";

export class AgentError extends Error {
  constructor(
    readonly code: "not_found" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export class ProjectMemberRemovalBlockedError extends Error {
  readonly code = "project_member_removal_blocked" as const;
  readonly details: ProjectMemberRemovalBlockers;
  constructor(details: ProjectMemberRemovalBlockers) {
    const hasFencing = details.blockers.some(
      (blocker) =>
        blocker.kind === "leases" && blocker.items.some((item) => item.state === "fencing"),
    );
    super(
      `该 Agent 仍有未结责任，请先处理全部阻塞${hasFencing ? "；fencing 租约请等待确认或前往租约页处理" : ""}`,
    );
    this.name = "ProjectMemberRemovalBlockedError";
    this.details = projectMemberRemovalBlockersSchema.parse(details);
  }
}

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

/** Four responsibility sources share one snapshot and one stable, untruncated projection. */
export function collectProjectMemberRemovalBlockers(
  projectId: string,
  agentProfileId: string,
  chatId?: string,
): ProjectMemberRemovalBlocker[] {
  if (!sqlite.inTransaction)
    return sqlite
      .transaction(() => collectProjectMemberRemovalBlockers(projectId, agentProfileId, chatId))
      .deferred();
  const instances = db
    .select({ id: agentInstance.id })
    .from(agentInstance)
    .where(
      and(
        eq(agentInstance.projectId, projectId),
        eq(agentInstance.agentProfileId, agentProfileId),
        chatId === undefined ? undefined : eq(agentInstance.chatId, chatId),
      ),
    )
    .all()
    .map((row: { id: string }) => row.id);
  const runs =
    instances.length === 0
      ? []
      : (db
          .select({
            runId: agentRun.id,
            instanceId: agentRun.instanceId,
            status: agentRun.status,
            chat: { chatId: chat.id, chatKind: chat.kind, title: chat.title },
          })
          .from(agentRun)
          .innerJoin(chat, eq(chat.id, agentRun.chatId))
          .where(
            and(
              eq(chat.projectId, projectId),
              eq(agentRun.projectId, projectId),
              inArray(agentRun.instanceId, instances),
              inArray(agentRun.status, ["queued", "running"]),
            ),
          )
          .all() as ProjectMemberRemovalRunRef[]);
  const leases: ProjectMemberRemovalLeaseRef[] = [];
  const currentLeases = db
    .select({
      lease: environmentLease,
      machineId: environmentHost.machineId,
      machineName: machine.name,
    })
    .from(environmentLease)
    .innerJoin(
      projectEnvironment,
      and(
        eq(projectEnvironment.projectId, environmentLease.projectId),
        eq(projectEnvironment.environmentId, environmentLease.environmentId),
      ),
    )
    .innerJoin(environment, eq(environment.id, environmentLease.environmentId))
    .innerJoin(
      environmentHost,
      and(
        eq(environmentHost.id, environment.hostId),
        eq(environmentHost.scope, environment.hostScope),
      ),
    )
    .innerJoin(machine, eq(machine.id, environmentHost.machineId))
    .where(
      and(
        eq(environmentLease.projectId, projectId),
        inArray(environmentLease.state, ["held", "fencing"]),
      ),
    )
    .all() as {
    lease: typeof environmentLease.$inferSelect;
    machineId: string;
    machineName: string;
  }[];
  const pendingMutations = db
    .select()
    .from(leaseMutation)
    .where(and(eq(leaseMutation.projectId, projectId), eq(leaseMutation.state, "pending")))
    .all() as (typeof leaseMutation.$inferSelect)[];
  for (const { lease, machineId, machineName } of currentLeases) {
    const pending = pendingMutations.find(
      (mutation) =>
        mutation.environmentId === lease.environmentId &&
        mutation.expectedGeneration === lease.generation,
    );
    const holder = lease.holderInstanceId !== null && instances.includes(lease.holderInstanceId);
    const target =
      lease.state === "fencing" &&
      pending?.action === "handoff" &&
      pending.targetInstanceId != null &&
      instances.includes(pending.targetInstanceId);
    if ((!holder && !target) || lease.holderInstanceId === null) continue;
    leases.push({
      key: { projectId, environmentId: lease.environmentId },
      machineId,
      machineName,
      generation: lease.generation,
      state: lease.state as "held" | "fencing",
      holderInstanceId: lease.holderInstanceId,
      pendingMutationId: lease.state === "fencing" ? (pending?.id ?? null) : null,
      relation: holder ? "holder" : "handoff_target",
    });
  }
  const owners = db
    .select({ chat: { chatId: chat.id, chatKind: chat.kind, title: chat.title } })
    .from(chat)
    .where(
      and(
        eq(chat.projectId, projectId),
        eq(chat.leadProfileId, agentProfileId),
        eq(chat.kind, "crew"),
      ),
    )
    .all() as ProjectMemberRemovalOwnerRef[];
  const tasks = db
    .select({
      taskId: task.id,
      title: task.title,
      status: task.status,
      chat: { chatId: chat.id, chatKind: chat.kind, title: chat.title },
    })
    .from(chat)
    .innerJoin(
      chatMember,
      and(
        eq(chatMember.chatId, chat.id),
        eq(chatMember.memberKind, "agent"),
        eq(chatMember.memberId, agentProfileId),
      ),
    )
    .innerJoin(task, eq(task.chatId, chat.id))
    .where(
      and(
        eq(chat.projectId, projectId),
        eq(chat.kind, "dm"),
        eq(task.projectId, projectId),
        eq(task.status, "assigned"),
      ),
    )
    .all() as ProjectMemberRemovalTaskRef[];
  const blockers: ProjectMemberRemovalBlocker[] = [];
  const isProjectLead =
    chatId === undefined &&
    db.select({ lead: project.leadProfileId }).from(project).where(eq(project.id, projectId)).get()
      ?.lead === agentProfileId;
  if (runs.length)
    blockers.push({
      kind: "active_runs",
      items: uniqueBy(runs, (row) => row.runId).sort((a, b) => compareIds(a.runId, b.runId)),
    });
  if (leases.length)
    blockers.push({
      kind: "leases",
      items: uniqueBy(leases, (row) => row.machineId).sort((a, b) =>
        compareIds(a.machineId, b.machineId),
      ),
    });
  if (chatId === undefined && owners.length)
    blockers.push({
      kind: "owner_duties",
      items: uniqueBy(owners, (row) => row.chat.chatId).sort((a, b) =>
        compareIds(a.chat.chatId, b.chat.chatId),
      ),
    });
  if (isProjectLead)
    blockers.push({
      kind: "project_lead",
      items: [{ projectId, role: "project_lead" }],
    });
  if (chatId === undefined && tasks.length)
    blockers.push({
      kind: "dm_assigned_tasks",
      items: uniqueBy(tasks, (row) => row.taskId).sort(
        (a, b) => compareIds(a.chat.chatId, b.chat.chatId) || compareIds(a.taskId, b.taskId),
      ),
    });
  return blockers.length
    ? projectMemberRemovalBlockersSchema.parse({ projectId, agentProfileId, blockers }).blockers
    : [];
}

function profileModelFields(
  { model, effort, brainModel, brainEffort }: UpdateAgentProfileInput,
  chatSideEnabled: boolean,
) {
  return chatSideEnabled
    ? { model: brainModel, effort: brainEffort, chatSideModel: model, chatSideEffort: effort }
    : { model, effort };
}

function toAgentProfile(row: typeof agentProfile.$inferSelect): AgentProfile {
  const model = row.chatSideEnabled ? row.chatSideModel : row.model;
  const effort = row.chatSideEnabled ? row.chatSideEffort : row.effort;
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    chatSideEnabled: row.chatSideEnabled,
    chatSideAssistant: row.chatSideAssistant,
    ...(row.jobTitle === null ? {} : { jobTitle: row.jobTitle }),
    ...(row.description === null ? {} : { description: row.description }),
    persona: row.persona,
    harness: row.harness,
    ...(model === null ? {} : { model }),
    ...(effort === null ? {} : { effort }),
    ...(row.chatSideEnabled && row.model !== null ? { brainModel: row.model } : {}),
    ...(row.chatSideEnabled && row.effort !== null ? { brainEffort: row.effort } : {}),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toProjectMember(row: typeof projectMember.$inferSelect): ProjectMember {
  return { ...row, addedAt: row.addedAt.toISOString() };
}

function setProjectAgentDirectChatsArchived(
  projectId: string,
  agentProfileId: string,
  archivedAt: Date | null,
): void {
  const dmIds = db
    .select({ id: chat.id })
    .from(chat)
    .innerJoin(
      chatMember,
      and(
        eq(chatMember.chatId, chat.id),
        eq(chatMember.memberKind, "agent"),
        eq(chatMember.memberId, agentProfileId),
      ),
    )
    .where(and(eq(chat.projectId, projectId), eq(chat.kind, "dm")))
    .all()
    .map((row: { id: string }) => row.id);
  if (dmIds.length === 0) return;
  const updatedAt = new Date();
  // 只动归档事实，不碰 owner/wake 等治理字段：归档不是治理写入，不推 governance_revision。
  db.update(chat).set({ archivedAt, updatedAt }).where(inArray(chat.id, dmIds)).run();
  // 归档/移除时在同一事务里停止该 DM 的活跃与排队大脑任务，保留大脑与历史；恢复时只取消归档。
  if (archivedAt !== null) {
    stopAssistantBrainTasksForChats(dmIds, "assistant_removed", archivedAt);
  }
}

export function createAgentProfile(
  input: CreateAgentProfileInput,
  ctx: ProjectContext,
  hooks: IdentityWriteHooks = {},
): AgentProfile {
  return writeIdentity(
    ctx,
    { event: "agent_profile.created", message: "Agent profile 已创建" },
    () => {
      const chatSideEnabled = input.purpose === "assistant";
      const row = db
        .insert(agentProfile)
        .values({
          id: newId(ID_PREFIXES.agentProfile),
          ...input,
          ...profileModelFields(input, chatSideEnabled),
          chatSideEnabled,
          chatSideAssistant: chatSideEnabled && input.purpose === "assistant",
          createdBy: ctx.userId,
        })
        .returning()
        .get();
      return toAgentProfile(row);
    },
    hooks,
  );
}

export function listAgentProfiles(ctx: ProjectContext): AgentProfile[] {
  return db
    .select()
    .from(agentProfile)
    .where(eq(agentProfile.createdBy, ctx.userId))
    .orderBy(asc(agentProfile.createdAt), asc(sql`rowid`))
    .all()
    .map(toAgentProfile);
}

export function getAgentProfile(id: string, ctx: ProjectContext): AgentProfile {
  const row = db
    .select()
    .from(agentProfile)
    .where(and(eq(agentProfile.id, id), eq(agentProfile.createdBy, ctx.userId)))
    .get();
  if (!row) throw new AgentError("not_found", "Agent profile 不存在");
  return toAgentProfile(row);
}

export function updateAgentProfile(
  id: string,
  input: UpdateAgentProfileInput,
  ctx: ProjectContext,
  hooks: IdentityWriteHooks = {},
): AgentProfile {
  const profile = writeIdentity(
    ctx,
    { event: "agent_profile.updated", message: "Agent profile 已更新" },
    () => {
      const ownsProfile = and(eq(agentProfile.id, id), eq(agentProfile.createdBy, ctx.userId));
      const current = db.select().from(agentProfile).where(ownsProfile).get();
      if (!current) throw new AgentError("not_found", "Agent profile 不存在");
      const row = db
        .update(agentProfile)
        .set({
          ...input,
          ...profileModelFields(input, current.chatSideEnabled),
          updatedAt: new Date(),
        })
        .where(ownsProfile)
        .returning()
        .get();
      if (!row) throw new AgentError("not_found", "Agent profile 不存在");
      return toAgentProfile(row);
    },
    hooks,
  );
  // profile 没有 projectId，但它影响所有已加入的 Project 聚合。
  publishAgentProfileChange(profile.id);
  return profile;
}

export function addProjectMember(
  projectId: string,
  agentProfileId: string,
  ctx: ProjectContext,
  hooks: IdentityWriteHooks = {},
): ProjectMember {
  return writeIdentity(
    ctx,
    { event: "project_member.added", message: "Project 成员已添加", projectId },
    () => {
      assertProjectAccess(ctx, projectId);
      getAgentProfile(agentProfileId, ctx);
      const firstMember = !db
        .select({ id: projectMember.agentProfileId })
        .from(projectMember)
        .where(eq(projectMember.projectId, projectId))
        .get();
      const row = db
        .insert(projectMember)
        .values({ projectId, agentProfileId, addedBy: ctx.userId })
        .onConflictDoNothing()
        .returning()
        .get();
      if (!row) throw new AgentError("conflict", "Agent 已是 Project 成员");
      if (firstMember) {
        const initialCrew = db
          .select()
          .from(chat)
          .where(and(eq(chat.projectId, projectId), eq(chat.kind, "crew")))
          .get();
        if (initialCrew && initialCrew.leadProfileId === null && initialCrew.crewEpoch === 0) {
          db.insert(chatMember)
            .values({ chatId: initialCrew.id, memberKind: "agent", memberId: agentProfileId })
            .onConflictDoNothing()
            .run();
          initializeCrewLead(initialCrew.id, agentProfileId);
        }
      }
      // 重新加入时恢复既有 DM（归档清除）；顺序在成员行之后，同事务内一起提交。
      setProjectAgentDirectChatsArchived(projectId, agentProfileId, null);
      // 首位有效普通 worker 加入时在同一事务自动成为 Project Lead；已有任命不被后来的加入覆盖。
      const currentLead = db
        .select({ leadProfileId: project.leadProfileId })
        .from(project)
        .where(eq(project.id, projectId))
        .get()?.leadProfileId;
      if (currentLead === null) {
        const firstLead = firstEligibleProjectLead(projectId);
        if (firstLead) {
          const at = new Date();
          db.update(project)
            .set({ leadProfileId: firstLead, updatedAt: at })
            .where(eq(project.id, projectId))
            .run();
          db.insert(diagnosticEvent)
            .values({
              id: newId(ID_PREFIXES.diagnostic),
              at,
              level: "info",
              event: "project.lead_changed",
              requestId: ctx.requestId,
              projectId,
              message: "首位普通成员自动成为 Project Lead",
              data: JSON.stringify({ previousLeadProfileId: null, leadProfileId: firstLead }),
            })
            .run();
          onProjectLeadChanged(projectId, at);
          deliverPendingCollab(projectId, at);
        }
      }
      return toProjectMember(row);
    },
    hooks,
  );
}

export function removeProjectMember(
  projectId: string,
  agentProfileId: string,
  ctx: ProjectContext,
  hooks: IdentityWriteHooks = {},
): void {
  sqlite
    .transaction(() => {
      assertProjectAccess(ctx, projectId);
      getAgentProfile(agentProfileId, ctx);
      const row = db
        .select({ agentProfileId: projectMember.agentProfileId })
        .from(projectMember)
        .where(
          and(
            eq(projectMember.projectId, projectId),
            eq(projectMember.agentProfileId, agentProfileId),
          ),
        )
        .get();
      // This is an idempotent no-op: concurrent retries cannot repeat cleanup or diagnostics.
      if (!row) return;
      writeIdentity(
        ctx,
        { event: "project_member.removed", message: "Project 成员已移除", projectId },
        () => {
          revokeProjectAgentEnrollment(projectId, agentProfileId);
          setProjectAgentDirectChatsArchived(projectId, agentProfileId, new Date());
          db.delete(projectMember)
            .where(
              and(
                eq(projectMember.projectId, projectId),
                eq(projectMember.agentProfileId, agentProfileId),
              ),
            )
            .run();
        },
        hooks,
      );
    })
    .immediate();
}

function emptyRemovalOutcome(
  projectId: string,
  agentProfileId: string,
): ProjectMemberRemovalOutcome {
  return {
    projectId,
    agentProfileId,
    removed: false,
    abortedRunIds: [],
    ownerTransferredChatIds: [],
    unassignedTaskIds: [],
    leases: [],
  };
}

function projectAgentRemovalPlan(projectId: string, agentProfileId: string) {
  const plan = {
    activeRunIds: [] as string[],
    heldLeases: [] as ProjectMemberRemovalLeaseRef[],
    handoffLeases: [] as ProjectMemberRemovalLeaseRef[],
    ownerChatIds: [] as string[],
    dmTaskIds: [] as string[],
  };
  for (const blocker of collectProjectMemberRemovalBlockers(projectId, agentProfileId)) {
    if (blocker.kind === "active_runs") {
      for (const item of blocker.items) plan.activeRunIds.push(item.runId);
    } else if (blocker.kind === "leases") {
      for (const item of blocker.items) {
        if (item.state === "held" && item.relation === "holder") plan.heldLeases.push(item);
        if (item.state === "fencing" && item.relation === "handoff_target")
          plan.handoffLeases.push(item);
      }
    } else if (blocker.kind === "owner_duties") {
      for (const item of blocker.items) plan.ownerChatIds.push(item.chat.chatId);
    } else if (blocker.kind === "project_lead") {
      // 现任 Lead 的强制移除已在入口拒绝；这里只是保持阻塞类型穷尽。
    } else {
      for (const item of blocker.items) plan.dmTaskIds.push(item.taskId);
    }
  }
  return plan;
}

/**
 * 确认旧操作权已撤销才释放：reclaim 的确认门是 `completeLeaseMutation`，只要有已下发未 drain
 * 的执行就停在 fencing+pending。任何失败都回滚成调用前的状态，这里绝不把租约写成 free。
 */
function reclaimOneLease(
  lease: ProjectMemberRemovalLeaseRef,
  ctx: MachineContext,
): ProjectMemberRemovalLeaseOutcome {
  const identity = {
    machineId: lease.machineId,
    machineName: lease.machineName,
  };
  // 现有入口只做「守门读 + 写」：守卫在写之前，但部分写发生在后续校对之前，
  // 所以外面再包一层 savepoint，失败时整段当没发生过。
  const savepoint = `p8c_force_reclaim_${lease.machineId}`;
  sqlite.exec(`SAVEPOINT ${savepoint}`);
  try {
    reclaimLeaseInTransaction(
      {
        projectId: lease.key.projectId,
        environmentId: lease.key.environmentId,
        // 幂等键是 (actorKind, actorId, requestId)，不含 machineId：一次移除多台机器必须各自换号。
        requestId: newId(ID_PREFIXES.request),
        action: "reclaim",
        expectedGeneration: lease.generation,
        confirm: true,
      },
      ctx,
    );
    sqlite.exec(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    sqlite.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    sqlite.exec(`RELEASE SAVEPOINT ${savepoint}`);
    // 非 LeaseError 是代码缺陷，不能当作「无法确认」吞掉，让它中断整个移除事务。
    if (!(error instanceof LeaseError)) throw error;
    return { ...identity, outcome: "retained", reason: error.code };
  }
  const row = db
    .select({ state: environmentLease.state })
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, lease.key.projectId),
        eq(environmentLease.environmentId, lease.key.environmentId),
      ),
    )
    .get();
  // 停在 fencing = 仍有在途执行，旧代次授权还没确认作废，按「保留待处理占用」处理。
  if (row?.state === "fencing")
    return { ...identity, outcome: "retained", reason: "pending_dispatched_executions" };
  return { ...identity, outcome: "released", reason: null };
}

function recordStrandedHandoffs(
  handoffs: readonly ProjectMemberRemovalLeaseRef[],
  projectId: string,
  ctx: MachineContext,
): void {
  for (const handoff of handoffs) {
    const target = handoff.pendingMutationId
      ? db
          .select({ targetInstanceId: leaseMutation.targetInstanceId })
          .from(leaseMutation)
          .where(eq(leaseMutation.id, handoff.pendingMutationId))
          .get()
      : undefined;
    db.insert(diagnosticEvent)
      .values({
        id: newId(ID_PREFIXES.diagnostic),
        at: ctx.now,
        level: "warn",
        event: "project_member.removal_handoff_target_left_pending",
        requestId: ctx.requestId,
        projectId,
        message: `强制移除留下了指向被移除分身的待决交接（Machine「${handoff.machineName}」），租约保留为占用待处理`,
        data: JSON.stringify({
          machineId: handoff.machineId,
          pendingMutationId: handoff.pendingMutationId,
          targetInstanceId: target?.targetInstanceId ?? null,
        }),
      })
      .run();
  }
}

function settleProjectAgentLeases(
  leases: readonly ProjectMemberRemovalLeaseRef[],
  projectId: string,
  ctx: MachineContext,
): ProjectMemberRemovalLeaseOutcome[] {
  const outcomes: ProjectMemberRemovalLeaseOutcome[] = [];
  for (const lease of leases) {
    const outcome = reclaimOneLease(lease, ctx);
    if (outcome.outcome === "retained") {
      db.insert(diagnosticEvent)
        .values({
          id: newId(ID_PREFIXES.diagnostic),
          at: ctx.now,
          level: "warn",
          event: "project_member.removal_lease_retained",
          requestId: ctx.requestId,
          projectId,
          message: `强制移除未能确认撤销 Machine「${outcome.machineName}」上的旧操作权（${outcome.reason}），保留待处理占用`,
          data: JSON.stringify({ machineId: outcome.machineId, reason: outcome.reason }),
        })
        .run();
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

/**
 * 强制移除前先把 lead 交给另一名还在 Crew 的 Agent；没有可接任者就清空 lead 并推进 epoch。
 * 常规移除在读阻塞项时就拒绝，不会走到这里。
 */
function transferProjectAgentOwnership(
  chatIds: readonly string[],
  removedAgentProfileId: string,
  ctx: MachineContext,
): string[] {
  const transferred: string[] = [];
  for (const chatId of chatIds) {
    const current = getChat(chatId, ctx);
    const replacement = readChatEffectiveMembers(chatId, current.projectId).find(
      (member) => member.memberKind === "agent" && member.memberId !== removedAgentProfileId,
    );
    db.update(chat)
      .set({
        leadProfileId: replacement?.memberId ?? null,
        crewEpoch: sql`${chat.crewEpoch} + 1`,
        governanceRevision: current.governanceRevision + 1,
        updatedAt: ctx.now,
      })
      .where(eq(chat.id, chatId))
      .run();
    transferred.push(chatId);
  }
  return transferred;
}

function unassignProjectAgentDirectTasks(
  taskIds: readonly string[],
  projectId: string,
  ctx: MachineContext,
): string[] {
  const unassigned: string[] = [];
  for (const taskId of taskIds) {
    const row = db
      .select({ revision: task.revision })
      .from(task)
      .where(and(eq(task.id, taskId), eq(task.projectId, projectId)))
      .get();
    // 计划读与写入在同一个 immediate 事务内，中间没有并发窗口，直接用刚读到的 revision。
    if (!row) continue;
    mutateTask("unassign", { taskId, expectedRevision: row.revision }, ctx);
    unassigned.push(taskId);
  }
  return unassigned;
}

export function forceRemoveProjectMember(
  projectId: string,
  agentProfileId: string,
  ctx: MachineContext,
  hooks: IdentityWriteHooks = {},
): ProjectMemberRemovalOutcome {
  const abortedRunIds: string[] = [];
  const outcome = sqlite
    .transaction(() => {
      assertProjectAccess(ctx, projectId);
      getAgentProfile(agentProfileId, ctx);
      const membership = db
        .select({ agentProfileId: projectMember.agentProfileId })
        .from(projectMember)
        .where(
          and(
            eq(projectMember.projectId, projectId),
            eq(projectMember.agentProfileId, agentProfileId),
          ),
        )
        .get();
      // 幂等空操作：成员行已不在时不再中止、不再记诊断，也不会重复动租约与 Task。
      if (!membership) return emptyRemovalOutcome(projectId, agentProfileId);
      const currentLead = db
        .select({ leadProfileId: project.leadProfileId })
        .from(project)
        .where(eq(project.id, projectId))
        .get()?.leadProfileId;
      if (currentLead === agentProfileId)
        throw new AgentError(
          "conflict",
          "现任 Project Lead 需先换任后才能移除；没有其他候选时保留现任",
        );
      return writeIdentity(
        ctx,
        { event: "project_member.removed", message: "Project 成员已强制移除", projectId },
        () => {
          const plan = projectAgentRemovalPlan(projectId, agentProfileId);
          for (const runId of plan.activeRunIds) {
            abortAgentRun(runId, ctx);
            abortedRunIds.push(runId);
          }
          const leases = settleProjectAgentLeases(plan.heldLeases, projectId, ctx);
          recordStrandedHandoffs(plan.handoffLeases, projectId, ctx);
          const ownerTransferredChatIds = transferProjectAgentOwnership(
            plan.ownerChatIds,
            agentProfileId,
            ctx,
          );
          const unassignedTaskIds = unassignProjectAgentDirectTasks(plan.dmTaskIds, projectId, ctx);
          // 不能复用 `revokeProjectAgentEnrollment`：无法确认撤权的租约必须留在这里，
          // 而它会因为那个 fencing 租约再次抛错，令「保留占用」与「移除完成」互相矛盾。
          revokeProjectAgentEnrollmentUnchecked(projectId, agentProfileId);
          setProjectAgentDirectChatsArchived(projectId, agentProfileId, new Date());
          db.delete(projectMember)
            .where(
              and(
                eq(projectMember.projectId, projectId),
                eq(projectMember.agentProfileId, agentProfileId),
              ),
            )
            .run();
          return {
            projectId,
            agentProfileId,
            removed: true,
            abortedRunIds: [...abortedRunIds],
            ownerTransferredChatIds,
            unassignedTaskIds,
            leases,
          };
        },
        hooks,
      );
    })
    .immediate();
  // 与 transitionAgentRun 一致：只有最外层提交后才清内存里的活动快照。
  if (!sqlite.inTransaction) for (const runId of abortedRunIds) clearRunActivity(runId);
  return projectMemberRemovalOutcomeSchema.parse(outcome);
}

export function listProjectMembers(projectId: string, ctx: ProjectContext): ProjectMember[] {
  assertProjectAccess(ctx, projectId);
  return db
    .select()
    .from(projectMember)
    .where(eq(projectMember.projectId, projectId))
    .orderBy(asc(projectMember.addedAt), asc(sql`rowid`))
    .all()
    .map(toProjectMember);
}
