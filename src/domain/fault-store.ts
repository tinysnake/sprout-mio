import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { currentHistoryRevision } from "./chat-history";
import {
  agentInstance,
  agentRun,
  agentRunInput,
  chat,
  environment,
  environmentHost,
  environmentLease,
  message,
  project,
  systemCollabEvent,
  systemCollabWake,
  collabDelivery,
} from "../db/schema";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { resolveProjectAssistantLead } from "./lead-state";
import {
  PENDING_WAKE_RETRY_BASE_MS,
  PENDING_WAKE_RETRY_MAX_MS,
  UPSTREAM_FAILURE_MIN_RUNS,
  UPSTREAM_FAILURE_WINDOW_MS,
  classifyUpstreamFailure,
  type SystemEvent,
  type SystemEventCategory,
  type SystemEventRefs,
  type SystemEventReport,
} from "../contracts/collab";

type WakeHandler = (projectId: string, now: Date) => void;
let wakeHandler: WakeHandler | null = null;
export function setWakeDeliveryHandler(handler: WakeHandler): void {
  wakeHandler = handler;
}
export function notifyWake(projectId: string, now: Date): void {
  wakeHandler?.(projectId, now);
}

function toSystemEvent(row: typeof systemCollabEvent.$inferSelect): SystemEvent {
  return {
    id: row.id,
    projectId: row.projectId,
    collabChatId: row.collabChatId,
    category: row.category,
    scopeKey: row.scopeKey,
    status: row.status,
    impact: row.impact,
    summary: row.summary,
    detail: row.detail as SystemEvent["detail"],
    refs: row.refs,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** 懒创建每个 Project 唯一的系统事件协作；唯一索引兜住并发。 */
export function ensureSystemCollab(projectId: string, now: Date): string {
  const existing = db
    .select({ id: chat.id })
    .from(chat)
    .where(
      and(eq(chat.projectId, projectId), eq(chat.kind, "collab"), eq(chat.collabKind, "system")),
    )
    .get();
  if (existing) return existing.id;
  const parent = db.select().from(project).where(eq(project.id, projectId)).get();
  if (!parent) throw new Error("project_not_found");
  const chatId = newId(ID_PREFIXES.collab);
  db.insert(chat)
    .values({
      id: chatId,
      projectId,
      kind: "collab",
      collabKind: "system",
      title: "系统事件",
      ownerKind: "human",
      ownerId: parent.createdBy,
      createdBy: parent.createdBy,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  const row = db
    .select({ id: chat.id })
    .from(chat)
    .where(
      and(eq(chat.projectId, projectId), eq(chat.kind, "collab"), eq(chat.collabKind, "system")),
    )
    .get();
  if (!row) throw new Error("system_collab_create_failed");
  return row.id;
}

function factMessage(
  event: typeof systemCollabEvent.$inferSelect,
  body: string,
  now: Date,
): string {
  const messageId = newId(ID_PREFIXES.message);
  db.insert(message)
    .values({
      id: messageId,
      chatId: event.collabChatId,
      historyRevision: currentHistoryRevision(event.collabChatId),
      senderKind: "system_event",
      senderId: event.id,
      systemEventId: event.id,
      body,
      createdAt: now,
    })
    .run();
  db.update(chat).set({ updatedAt: now }).where(eq(chat.id, event.collabChatId)).run();
  return messageId;
}

/** 追加一条系统事件事实消息；用于恢复、扩大影响和待处理提醒。 */
export function appendSystemFact(eventId: string, body: string, now: Date): string {
  const event = db.select().from(systemCollabEvent).where(eq(systemCollabEvent.id, eventId)).get();
  if (!event) throw new Error("system_event_missing");
  return factMessage(event, body, now);
}

const WAKE_PRIORITY: Record<string, number> = {
  opened: 4,
  expanded: 3,
  recovery_pending: 3,
  lead_failed: 2,
  recovery_unknown: 1,
};

function scheduleWake(
  event: typeof systemCollabEvent.$inferSelect,
  reason: "opened" | "expanded" | "recovery_pending" | "recovery_unknown" | "lead_failed",
  body: string,
  now: Date,
): void {
  const active = db
    .select()
    .from(systemCollabWake)
    .where(
      and(
        eq(systemCollabWake.eventId, event.id),
        inArray(systemCollabWake.state, ["pending", "waiting_lead"]),
      ),
    )
    .orderBy(desc(systemCollabWake.createdAt))
    .get();
  const leadProfileId = resolveProjectAssistantLead(event.projectId);
  if (active) {
    // 同一事件在待处理期间收到重复信号：合并进既有唤醒，不追加第二条。
    const stronger =
      (WAKE_PRIORITY[reason] ?? 0) > (WAKE_PRIORITY[active.reason] ?? 0) ? reason : active.reason;
    db.update(systemCollabWake)
      .set({
        reason: stronger,
        state: leadProfileId ? "pending" : "waiting_lead",
        nextAttemptAt: now,
        updatedAt: now,
        lastError: leadProfileId ? null : "project_lead_missing",
      })
      .where(eq(systemCollabWake.id, active.id))
      .run();
    return;
  }
  const messageId = factMessage(event, body, now);
  const count = db
    .select({ n: sql<number>`count(*)` })
    .from(systemCollabWake)
    .where(eq(systemCollabWake.eventId, event.id))
    .get()?.n;
  db.insert(systemCollabWake)
    .values({
      id: newId(ID_PREFIXES.systemWake),
      projectId: event.projectId,
      collabChatId: event.collabChatId,
      eventId: event.id,
      reason,
      dedupeKey: `${reason}:${(count ?? 0) + 1}`,
      state: leadProfileId ? "pending" : "waiting_lead",
      messageId,
      attempts: 0,
      nextAttemptAt: now,
      lastError: leadProfileId ? null : "project_lead_missing",
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

export type RecordSystemEventOptions = {
  now: Date;
  wake?: boolean;
  reason?: "opened" | "expanded" | "recovery_pending" | "recovery_unknown" | "lead_failed";
};

/**
 * 系统事实先落库（事件 + 系统协作里的可信来源消息），再安排 Lead 唤醒。
 * 重复信号按 (project, category, scopeKey) 合并到同一活跃事件。
 */
export function recordSystemEvent(
  report: SystemEventReport,
  options: RecordSystemEventOptions,
): { event: SystemEvent; created: boolean; expanded: boolean; wakeScheduled: boolean } {
  const now = options.now;
  const collabChatId = ensureSystemCollab(report.projectId, now);
  const dedupeKey = `${report.category}:${report.scopeKey}`;
  const existing = db
    .select()
    .from(systemCollabEvent)
    .where(
      and(
        eq(systemCollabEvent.projectId, report.projectId),
        eq(systemCollabEvent.category, report.category),
        eq(systemCollabEvent.dedupeKey, dedupeKey),
      ),
    )
    .get();
  const factBody = (event: typeof systemCollabEvent.$inferSelect, note: string) =>
    [
      `[系统事件 ${event.id}] ${event.category} / ${event.scopeKey}`,
      note,
      `影响：${event.impact}`,
      `最近观察：${event.lastSeenAt.toISOString()}`,
      event.refs.machineId ? `Machine：${event.refs.machineId}` : null,
      event.refs.runIds?.length ? `Runs：${event.refs.runIds.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  if (!existing) {
    const eventId = newId(ID_PREFIXES.systemEvent);
    const row = {
      id: eventId,
      projectId: report.projectId,
      collabChatId,
      category: report.category,
      scopeKey: report.scopeKey,
      dedupeKey,
      status: "open" as const,
      impact: report.impact,
      summary: report.summary,
      detail: report.detail,
      refs: report.refs,
      firstSeenAt: now,
      lastSeenAt: now,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    db.insert(systemCollabEvent).values(row).run();
    const saved = db
      .select()
      .from(systemCollabEvent)
      .where(eq(systemCollabEvent.id, eventId))
      .get()!;
    const wakeScheduled = options.wake !== false;
    if (wakeScheduled) {
      scheduleWake(
        saved,
        options.reason ?? "opened",
        factBody(saved, `首次观察：${saved.summary}`),
        now,
      );
    } else {
      factMessage(saved, factBody(saved, `观察记录：${saved.summary}`), now);
    }
    if (wakeScheduled) notifyWake(report.projectId, now);
    return { event: toSystemEvent(saved), created: true, expanded: false, wakeScheduled };
  }
  const expanded =
    existing.impact !== report.impact ||
    report.summary !== existing.summary ||
    JSON.stringify(existing.refs) !== JSON.stringify(mergeRefs(existing.refs, report.refs)) ||
    JSON.stringify(existing.detail) !== JSON.stringify({ ...existing.detail, ...report.detail });
  const mergedRefs = mergeRefs(existing.refs, report.refs);
  const mergedDetail = { ...existing.detail, ...report.detail };
  const updated = db
    .update(systemCollabEvent)
    .set({
      impact: report.impact,
      summary: report.summary,
      detail: mergedDetail,
      refs: mergedRefs,
      lastSeenAt: now,
      resolvedAt: null,
      updatedAt: now,
    })
    .where(eq(systemCollabEvent.id, existing.id))
    .returning()
    .get();
  const wakeScheduled = options.wake !== false && (expanded || options.reason !== undefined);
  if (wakeScheduled) {
    scheduleWake(
      updated,
      options.reason ?? (expanded ? "expanded" : "expanded"),
      factBody(
        updated,
        expanded ? `影响扩大：${updated.summary}` : `重复信号更新：${updated.summary}`,
      ),
      now,
    );
    notifyWake(report.projectId, now);
  }
  return { event: toSystemEvent(updated), created: false, expanded, wakeScheduled };
}

function mergeRefs(a: SystemEventRefs, b: SystemEventRefs): SystemEventRefs {
  const runIds = [...new Set([...(a.runIds ?? []), ...(b.runIds ?? [])])].sort();
  const crewChatIds = [...new Set([...(a.crewChatIds ?? []), ...(b.crewChatIds ?? [])])].sort();
  return {
    ...a,
    ...b,
    ...(runIds.length > 0 ? { runIds } : {}),
    ...(crewChatIds.length > 0 ? { crewChatIds } : {}),
  };
}

/** 恢复证据：把活跃事件标记解决并通知当前 Lead（有 Lead 时立即排一次唤醒）。 */
export function resolveSystemEvent(input: {
  projectId: string;
  category: SystemEventCategory;
  scopeKey: string;
  now: Date;
  summary: string;
  detail?: Record<string, unknown>;
  refs?: SystemEventRefs;
  wake?: boolean;
}): SystemEvent | null {
  const dedupeKey = `${input.category}:${input.scopeKey}`;
  const existing = db
    .select()
    .from(systemCollabEvent)
    .where(
      and(
        eq(systemCollabEvent.projectId, input.projectId),
        eq(systemCollabEvent.category, input.category),
        eq(systemCollabEvent.dedupeKey, dedupeKey),
      ),
    )
    .get();
  if (!existing) return null;
  const now = input.now;
  const updated = db
    .update(systemCollabEvent)
    .set({
      status: "resolved",
      dedupeKey: null,
      resolvedAt: now,
      lastSeenAt: now,
      updatedAt: now,
      summary: input.summary,
      detail: { ...existing.detail, ...input.detail },
      refs: mergeRefs(existing.refs, input.refs ?? {}),
    })
    .where(eq(systemCollabEvent.id, existing.id))
    .returning()
    .get();
  // 未送达的待处理唤醒直接合并为恢复通知；已送达的保留历史。
  db.update(systemCollabWake)
    .set({ state: "delivered", updatedAt: now, lastError: null })
    .where(
      and(
        eq(systemCollabWake.eventId, existing.id),
        inArray(systemCollabWake.state, ["pending", "waiting_lead"]),
      ),
    )
    .run();
  if (input.wake !== false) {
    scheduleWake(
      updated,
      "recovery_pending",
      `[系统事件 ${updated.id}] 恢复证据\n${input.summary}`,
      now,
    );
    notifyWake(input.projectId, now);
  }
  return toSystemEvent(updated);
}

export function scheduleRecoveryUnknown(input: {
  projectId: string;
  category: SystemEventCategory;
  scopeKey: string;
  now: Date;
  summary: string;
}): SystemEvent | null {
  const dedupeKey = `${input.category}:${input.scopeKey}`;
  const existing = db
    .select()
    .from(systemCollabEvent)
    .where(
      and(
        eq(systemCollabEvent.projectId, input.projectId),
        eq(systemCollabEvent.category, input.category),
        eq(systemCollabEvent.dedupeKey, dedupeKey),
      ),
    )
    .get();
  if (!existing) return null;
  scheduleWake(
    existing,
    "recovery_unknown",
    `[系统事件 ${existing.id}] 恢复仍未知\n${input.summary}`,
    input.now,
  );
  notifyWake(input.projectId, input.now);
  return toSystemEvent(existing);
}

/** 模型上游失败按窗口内不同 run 数聚合为同一 Project + 上游的共享故障嫌疑。 */
export function recordRunOutcome(
  run: {
    id: string;
    projectId: string;
    chatId: string;
    configSnapshot?: unknown;
    errorCode?: string | null;
    errorMessage?: string | null;
  },
  status: "failed" | "completed",
  now: Date,
): void {
  const walk = JSON.stringify(run.configSnapshot ?? {});
  const modelMatch = /"(?:model|modelId)"\s*:\s*"([^"]+)"/.exec(walk)?.[1] ?? "configured-upstream";
  const upstreamName = /anthropic|claude/i.test(modelMatch)
    ? "anthropic"
    : /openai|gpt/i.test(modelMatch)
      ? "openai"
      : /gemini|google/i.test(modelMatch)
        ? "gemini"
        : /deepseek/i.test(modelMatch)
          ? "deepseek"
          : "configured-upstream";
  if (status === "completed") {
    resolveSystemEvent({
      projectId: run.projectId,
      category: "model_upstream",
      scopeKey: upstreamName,
      now,
      summary: `同一上游已有成功 run（${run.id}），判定共享故障恢复`,
      refs: { runIds: [run.id], upstream: upstreamName },
    });
    return;
  }
  const classified = classifyUpstreamFailure({
    errorCode: run.errorCode,
    errorMessage: run.errorMessage,
  });
  if (!classified) return;
  const windowStart = new Date(now.getTime() - UPSTREAM_FAILURE_WINDOW_MS);
  const candidates = db
    .select({
      id: agentRun.id,
      errorCode: agentRun.errorCode,
      errorMessage: agentRun.errorMessage,
      configSnapshot: agentRun.configSnapshot,
    })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.projectId, run.projectId),
        eq(agentRun.status, "failed"),
        gte(agentRun.settledAt, windowStart),
      ),
    )
    .all();
  const distinct = new Set<string>();
  for (const row of candidates) {
    const cls = classifyUpstreamFailure(row);
    if (!cls) continue;
    const snap = JSON.stringify(row.configSnapshot ?? {});
    const model = /"(?:model|modelId)"\s*:\s*"([^"]+)"/.exec(snap)?.[1] ?? "configured-upstream";
    const up = /anthropic|claude/i.test(model)
      ? "anthropic"
      : /openai|gpt/i.test(model)
        ? "openai"
        : /gemini|google/i.test(model)
          ? "gemini"
          : /deepseek/i.test(model)
            ? "deepseek"
            : "configured-upstream";
    if (up === classified.upstream) distinct.add(row.id);
  }
  if (distinct.size < UPSTREAM_FAILURE_MIN_RUNS) return;
  recordSystemEvent(
    {
      projectId: run.projectId,
      category: "model_upstream",
      scopeKey: classified.upstream,
      impact: `Project 内多个 run 连续遇到上游 ${classified.upstream} 故障`,
      summary: `窗口内 ${distinct.size} 个不同 run 出现同类上游错误（${classified.safeSummary}）`,
      detail: {
        kind: "upstream_suspected_fault",
        observed: true,
        judgment: "pending_project_lead",
        windowMs: UPSTREAM_FAILURE_WINDOW_MS,
        minRuns: UPSTREAM_FAILURE_MIN_RUNS,
        safeSummary: classified.safeSummary,
        errorCode: run.errorCode ?? null,
        errorMessage: run.errorMessage ?? null,
      },
      refs: { runIds: [...distinct], upstream: classified.upstream },
    },
    { now },
  );
}

/** Worker 连接状态进入 offline/closed 的判定点上报网络事实。 */
export function reportWorkerNetwork(input: {
  projectId: string;
  machineId: string;
  now: Date;
  detail: Record<string, unknown>;
  refs?: SystemEventRefs;
}): ReturnType<typeof recordSystemEvent> {
  return recordSystemEvent(
    {
      projectId: input.projectId,
      category: "worker_network",
      scopeKey: input.machineId,
      impact: `Machine ${input.machineId} 上的 Worker 连接不可达`,
      summary: "Worker 连接状态判定为离线或已关闭",
      detail: { observed: true, ...input.detail },
      refs: { machineId: input.machineId, ...input.refs },
    },
    { now: input.now },
  );
}

export function recoverWorkerNetwork(machineId: string, now: Date, runId?: string): void {
  const active = db
    .select()
    .from(systemCollabEvent)
    .where(
      and(
        eq(systemCollabEvent.category, "worker_network"),
        eq(systemCollabEvent.scopeKey, machineId),
        inArray(systemCollabEvent.status, ["open", "acknowledged"]),
      ),
    )
    .all();
  for (const event of active)
    resolveSystemEvent({
      projectId: event.projectId,
      category: "worker_network",
      scopeKey: machineId,
      now,
      summary: `Worker 已重新连上 Machine ${machineId}`,
      detail: { recovery: "worker_reconnected" },
      refs: { machineId, ...(runId ? { runIds: [runId] } : {}) },
    });
}

/** 同 Project 同一 Machine 的租约等待超时合并为一条持续争用事实。 */
export function reportLeaseWaitTimeout(input: {
  projectId: string;
  requesterInstanceId: string;
  environmentId: string;
  now: Date;
  requesterRunId?: string;
  detail?: Record<string, unknown>;
}): void {
  const env = db
    .select({ machineId: environmentHost.machineId })
    .from(environment)
    .innerJoin(environmentHost, eq(environmentHost.id, environment.hostId))
    .where(and(eq(environment.projectId, input.projectId), eq(environment.id, input.environmentId)))
    .get();
  const lease = db
    .select()
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, input.projectId),
        eq(environmentLease.environmentId, input.environmentId),
      ),
    )
    .get();
  if (!lease || lease.state === "free") return;
  const waiter = input.requesterInstanceId
    ? db.select().from(agentInstance).where(eq(agentInstance.id, input.requesterInstanceId)).get()
    : undefined;
  if (!waiter || waiter.projectId !== input.projectId) return;
  if (lease.holderInstanceId) {
    const holder = db
      .select()
      .from(agentInstance)
      .where(eq(agentInstance.id, lease.holderInstanceId))
      .get();
    if (!holder || holder.projectId !== input.projectId) return;
    if (
      holder.agentProfileId === waiter.agentProfileId &&
      holder.chatId === waiter.chatId &&
      !lease.holderCrewChatId
    )
      return;
  } else if (lease.holderCrewChatId) {
    const crew = db.select().from(chat).where(eq(chat.id, lease.holderCrewChatId)).get();
    if (!crew || crew.projectId !== input.projectId) return;
  } else {
    return;
  }
  const machineId = env?.machineId ?? input.environmentId;
  recordSystemEvent(
    {
      projectId: input.projectId,
      category: "lease_contention",
      scopeKey: machineId,
      impact: `Machine ${machineId} 的租约被其他 Crew 或独立 Agent 持有`,
      summary: "租约等待超时：持有方与等待方同属本 Project",
      detail: {
        observed: true,
        environmentId: input.environmentId,
        leaseState: lease.state,
        holderCrewChatId: lease.holderCrewChatId ?? null,
        ...input.detail,
      },
      refs: {
        machineId,
        leaseId: lease.id,
        holderInstanceId: lease.holderInstanceId ?? undefined,
        waiterInstanceId: input.requesterInstanceId || undefined,
        runIds: input.requesterRunId ? [input.requesterRunId] : undefined,
        crewChatIds: lease.holderCrewChatId ? [lease.holderCrewChatId] : undefined,
      },
    },
    { now: input.now },
  );
}

/** 释放/交接/收回后的恢复证据：同 Machine 不再有活跃占用时解决争用事件。 */
export function resolveLeaseContention(input: {
  projectId: string;
  environmentId: string;
  now: Date;
}): void {
  const env = db
    .select({ machineId: environmentHost.machineId })
    .from(environment)
    .innerJoin(environmentHost, eq(environmentHost.id, environment.hostId))
    .where(and(eq(environment.projectId, input.projectId), eq(environment.id, input.environmentId)))
    .get();
  const machineId = env?.machineId ?? input.environmentId;
  resolveSystemEvent({
    projectId: input.projectId,
    category: "lease_contention",
    scopeKey: machineId,
    now: input.now,
    summary: `Machine ${machineId} 的租约已释放或交接`,
    detail: { recovery: "lease_released_or_handoff" },
    refs: { machineId },
  });
}

/** Crew 换 lead 或首次获得 lead 后，重试以待该 Crew 当前 lead 为目标的协作投递。 */
export function requeueCrewCollabDeliveries(crewChatId: string, now: Date): void {
  const owner = db
    .select({ projectId: chat.projectId })
    .from(chat)
    .where(eq(chat.id, crewChatId))
    .get();
  if (!owner) return;
  const changed = db
    .update(collabDelivery)
    .set({ status: "queued", nextAttemptAt: now, updatedAt: now })
    .where(
      and(
        eq(collabDelivery.targetEntryChatId, crewChatId),
        eq(collabDelivery.status, "waiting_lead"),
      ),
    )
    .returning()
    .all();
  if (changed.length > 0) notifyWake(owner.projectId, now);
}

/** 换任时把未接受投递与待处理唤醒重新排入队列。 */
export function requeuePendingCollab(projectId: string, now: Date): void {
  const leadProfileId = resolveProjectAssistantLead(projectId);
  db.update(systemCollabWake)
    .set({
      state: leadProfileId ? "pending" : "waiting_lead",
      nextAttemptAt: now,
      updatedAt: now,
      lastError: leadProfileId ? null : "project_lead_missing",
    })
    .where(
      and(
        eq(systemCollabWake.projectId, projectId),
        inArray(systemCollabWake.state, ["pending", "waiting_lead"]),
      ),
    )
    .run();
  db.update(collabDelivery)
    .set({
      status: leadProfileId ? "queued" : "waiting_lead",
      nextAttemptAt: now,
      updatedAt: now,
      lastError: leadProfileId ? null : "project_lead_missing",
    })
    .where(
      and(
        eq(collabDelivery.projectId, projectId),
        inArray(collabDelivery.status, ["queued", "waiting_lead"]),
      ),
    )
    .run();
}

export function pendingWakeBackoff(now: Date, attempts: number): Date {
  const ms = Math.min(
    PENDING_WAKE_RETRY_MAX_MS,
    PENDING_WAKE_RETRY_BASE_MS * 2 ** Math.max(0, attempts),
  );
  return new Date(now.getTime() + ms);
}

/**
 * Agent run 终态的统一落点：模型上游故障按窗口聚合；系统协作里 Lead 的 run 失败时，
 * 已投递但未完成处理的唤醒进入 waiting_lead 并按退避重试。
 */
export function handleRunOutcome(runId: string, status: "failed" | "completed", now: Date): void {
  const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get();
  if (!run) return;
  recordRunOutcome(
    {
      id: run.id,
      projectId: run.projectId,
      chatId: run.chatId,
      configSnapshot: run.configSnapshot,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
    },
    status,
    now,
  );
  if (status !== "failed") return;
  const inputs = db
    .select({ messageId: agentRunInput.messageId })
    .from(agentRunInput)
    .where(eq(agentRunInput.runId, runId))
    .all()
    .map((row: { messageId: string }) => row.messageId);
  if (inputs.length === 0) return;
  const wakes = db
    .select()
    .from(systemCollabWake)
    .where(
      and(inArray(systemCollabWake.messageId, inputs), eq(systemCollabWake.state, "delivered")),
    )
    .all();
  for (const wake of wakes) {
    const attempts = wake.attempts + 1;
    db.update(systemCollabWake)
      .set({
        state: "pending",
        attempts,
        lastError: "lead_run_failed",
        nextAttemptAt: pendingWakeBackoff(now, Math.min(attempts, 5)),
        updatedAt: now,
      })
      .where(eq(systemCollabWake.id, wake.id))
      .run();
  }
  if (wakes.length) notifyWake(wakes[0].projectId, now);
}
