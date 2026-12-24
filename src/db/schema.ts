import { AGENT_SIDE, type AgentSide } from "../contracts/agent-execution";
import type { AssistantInputContext } from "../contracts/assistant";
import {
  ASSISTANT_BRAIN_ATTEMPT_STATUSES,
  ASSISTANT_BRAIN_CANCEL_REASONS,
  ASSISTANT_BRAIN_DELIVERY_STATUSES,
  ASSISTANT_BRAIN_RESULT_KINDS,
  ASSISTANT_BRAIN_TASK_STATUSES,
} from "../contracts/assistant-brain";
import type {
  AssistantBrainContextFact,
  AssistantBrainEventPayload,
  AssistantBrainResult,
} from "../contracts/assistant-brain";
import type { AutomationAction } from "../contracts/automation";
import type { TurnContextRecord } from "../contracts/turn-context";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { ProjectRuntimePolicy } from "../contracts/project-runtime-policy";
import { TASK_STATUSES } from "../contracts/task";
import { TASK_ACTIONS } from "../contracts/task-capabilities";
import { user } from "./auth-schema";
import { AGENT_RUN_STATUSES } from "../contracts/agent-run";
import type { RunActivity, RunConfigSnapshot } from "../contracts/agent-run";
import type { RunAttentionSnapshot } from "../contracts/run-attention";
import { DIAGNOSTIC_LEVELS } from "../contracts/diagnostics";
import type { CapabilitySnapshot } from "../contracts/machine";
import { ENVIRONMENT_KINDS } from "../contracts/environment";
import {
  EXECUTION_LOG_STATES,
  REMOTE_EXECUTION_STATES,
  EXECUTION_RECOVERY_REASONS,
  REMOTE_FAILURE_REASONS,
  REMOTE_OUTCOMES,
  CANCELLATION_FAILURE_REASONS,
  CANCELLATION_SIGNAL_OUTCOMES,
  CANCELLATION_STATES,
} from "../contracts/remote";
import type { RemoteOperation, RemoteResultPayload } from "../contracts/remote";
import { MEMBERSHIP_STATES } from "../contracts/membership";
import { RUN_RESOURCE_NOTICE_KINDS } from "../contracts/notice";
import type { RunResourceNoticePayload } from "../contracts/notice";
import type { McpConfig } from "../contracts/mcp";
import type { WorkerExchangeResponse } from "../contracts/worker";

export * from "./auth-schema";

export const project = sqliteTable(
  "project",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    runtimePolicy: text("runtime_policy", { mode: "json" }).$type<ProjectRuntimePolicy>(),
    kind: text("kind", { enum: ["coding", "work", "custom"] })
      .notNull()
      .default("custom"),
    agentPrompt: text("agent_prompt"),
    description: text("description"),
    /** Human 任命的 Project Lead（Agent Profile id）；0 或 1 个，清除后为 null。 */
    leadProfileId: text("lead_profile_id"),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("project_id_owner_unique").on(table.id, table.createdBy),
    check("project_kind_check", sql`${table.kind} IN ('coding', 'work', 'custom')`),
    check(
      "project_agent_prompt_check",
      sql`${table.agentPrompt} IS NULL OR length(${table.agentPrompt}) <= 2000`,
    ),
  ],
);

export const assistantProposal = sqliteTable(
  "assistant_proposal",
  {
    id: text("id").primaryKey(),
    assistantChatId: text("assistant_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    sourceRunId: text("source_run_id").references((): AnySQLiteColumn => agentRun.id),
    sourceBrainTaskId: text("source_brain_task_id").references(
      (): AnySQLiteColumn => assistantBrainTask.id,
    ),
    sourceBrainAttemptId: text("source_brain_attempt_id").references(
      (): AnySQLiteColumn => assistantBrainAttempt.id,
    ),
    humanId: text("human_id")
      .notNull()
      .references(() => user.id),
    target: text("target", { mode: "json" })
      .$type<import("../contracts/assistant").AssistantTarget>()
      .notNull(),
    targetProjectId: text("target_project_id")
      .notNull()
      .references((): AnySQLiteColumn => project.id),
    targetChatId: text("target_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    agentProfileId: text("agent_profile_id").notNull(),
    instanceId: text("instance_id")
      .notNull()
      .references((): AnySQLiteColumn => agentInstance.id),
    body: text("body").notNull(),
    operationHash: text("operation_hash").notNull(),
    version: integer("version").notNull().default(1),
    status: text("status", { enum: ["pending", "submitted", "rejected", "revoked"] })
      .notNull()
      .default("pending"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: integer("confirmed_at", { mode: "timestamp_ms" }),
    workMessageId: text("work_message_id").unique(),
  },
  (table) => [
    check(
      "assistant_proposal_source_check",
      sql`(${table.sourceRunId} is not null and ${table.sourceBrainTaskId} is null and ${table.sourceBrainAttemptId} is null) or (${table.sourceRunId} is null and ${table.sourceBrainTaskId} is not null and ${table.sourceBrainAttemptId} is not null)`,
    ),
  ],
);
export const assistantWatch = sqliteTable(
  "assistant_watch",
  {
    id: text("id").primaryKey(),
    assistantChatId: text("assistant_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    targetProjectId: text("target_project_id")
      .notNull()
      .references((): AnySQLiteColumn => project.id),
    targetChatId: text("target_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    consentedBy: text("consented_by")
      .notNull()
      .references(() => user.id),
    intervalSeconds: integer("interval_seconds").notNull().default(300),
    consentedAt: integer("consented_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check(
      "assistant_watch_interval_check",
      sql`typeof(${t.intervalSeconds})='integer' and ${t.intervalSeconds} between 60 and 86400`,
    ),
    uniqueIndex("assistant_watch_active_unique")
      .on(t.assistantChatId, t.targetChatId)
      .where(sql`${t.revokedAt} is null`),
    index("assistant_watch_target_idx").on(t.targetChatId, t.revokedAt),
  ],
);
export const assistantWatchCursor = sqliteTable(
  "assistant_watch_cursor",
  {
    watchId: text("watch_id")
      .primaryKey()
      .references(() => assistantWatch.id),
    windowStartedAt: integer("window_started_at", { mode: "timestamp_ms" }).notNull(),
    nextDueAt: integer("next_due_at", { mode: "timestamp_ms" }).notNull(),
    messageRowid: integer("message_rowid").notNull(),
  },
  (t) => [index("assistant_watch_cursor_due_idx").on(t.nextDueAt)],
);
export const assistantPreferences = sqliteTable(
  "assistant_preferences",
  {
    assistantChatId: text("assistant_chat_id")
      .primaryKey()
      .references((): AnySQLiteColumn => chat.id),
    intervalSeconds: integer("interval_seconds").notNull().default(300),
  },
  (t) => [check("assistant_interval_check", sql`${t.intervalSeconds} between 60 and 86400`)],
);
export const assistantInterest = sqliteTable(
  "assistant_interest",
  {
    assistantChatId: text("assistant_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    runId: text("run_id")
      .notNull()
      .references((): AnySQLiteColumn => agentRun.id),
    originKind: text("origin_kind", { enum: ["watch", "proposal"] }).notNull(),
    originId: text("origin_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.assistantChatId, t.runId, t.originKind, t.originId] })],
);
export const assistantRunCursor = sqliteTable(
  "assistant_run_cursor",
  {
    assistantChatId: text("assistant_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    runId: text("run_id")
      .notNull()
      .references((): AnySQLiteColumn => agentRun.id),
    nextDueAt: integer("next_due_at", { mode: "timestamp_ms" }).notNull(),
    terminalCapturedAt: integer("terminal_captured_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    primaryKey({ columns: [t.assistantChatId, t.runId] }),
    index("assistant_cursor_due_idx").on(t.terminalCapturedAt, t.nextDueAt),
  ],
);
export const assistantEvent = sqliteTable(
  "assistant_event",
  {
    id: text("id").primaryKey(),
    assistantChatId: text("assistant_chat_id")
      .notNull()
      .references((): AnySQLiteColumn => chat.id),
    eventKey: text("event_key").notNull(),
    fact: text("fact", { mode: "json" })
      .$type<import("../contracts/assistant").AssistantFact>()
      .notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    messageId: text("message_id").unique(),
    suppressedAt: integer("suppressed_at", { mode: "timestamp_ms" }),
    decisionResolvedAt: integer("decision_resolved_at", { mode: "timestamp_ms" }),
    decisionRejectedAt: integer("decision_rejected_at", { mode: "timestamp_ms" }),
    attempts: integer("attempts").notNull().default(0),
    deliveryMode: text("delivery_mode", { enum: ["public", "internal"] })
      .notNull()
      .default("public"),
  },
  (t) => [
    uniqueIndex("assistant_event_key_unique").on(t.assistantChatId, t.eventKey),
    index("assistant_event_pending_idx").on(t.messageId, t.suppressedAt),
    check("assistant_event_delivery_mode_check", sql`${t.deliveryMode} in ('public', 'internal')`),
  ],
);

export const assistantWatchSummary = sqliteTable(
  "assistant_watch_summary",
  {
    eventId: text("event_id")
      .primaryKey()
      .references(() => assistantEvent.id),
    status: text("status", { enum: ["pending", "running", "completed", "failed", "suppressed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull(),
    summary: text("summary"),
    error: text("error"),
    model: text("model"),
    effort: text("effort"),
  },
  (t) => [index("assistant_watch_summary_due_idx").on(t.status, t.nextAttemptAt)],
);

export const agentProfile = sqliteTable(
  "agent_profile",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    purpose: text("purpose", { enum: ["worker", "assistant"] })
      .notNull()
      .default("worker"),
    jobTitle: text("job_title"),
    description: text("description"),
    persona: text("persona").notNull().default(""),
    harness: text("harness", { enum: ["pi"] })
      .notNull()
      .default("pi"),
    model: text("model"),
    effort: text("effort"),
    chatSideEnabled: integer("chat_side_enabled", { mode: "boolean" }).notNull().default(false),
    chatSideModel: text("chat_side_model"),
    chatSideEffort: text("chat_side_effort"),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  // Agent profile 名字是 @mention 的解析键，按 owner 唯一：同一个人的名下不能重名，
  // 不同用户各自的默认 Agent 都叫 Amenda 才不会互相撞车。
  (table) => [
    uniqueIndex("agent_profile_owner_name_unique").on(table.createdBy, table.name),
    check("agent_profile_chat_side_enabled_check", sql`${table.chatSideEnabled} IN (0, 1)`),
    check(
      "agent_profile_description_check",
      sql`${table.description} IS NULL OR length(${table.description}) <= 500`,
    ),
  ],
);

export const projectProfile = sqliteTable(
  "project_profile",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => project.id),
    gitRemote: text("git_remote"),
    defaultBranch: text("default_branch").notNull().default("main"),
    workDirectory: text("work_directory"),
    environmentKind: text("environment_kind", { enum: ENVIRONMENT_KINDS })
      .notNull()
      .default("remote_machine"),
    environmentSettingsJson: text("environment_settings_json")
      .notNull()
      .default('{"kind":"remote_machine"}'),
    environmentRevision: integer("environment_revision").notNull().default(1),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("project_profile_project_kind_unique").on(table.projectId, table.environmentKind),
    check(
      "project_profile_environment_kind_check",
      sql`${table.environmentKind} IN ('remote_machine', 'localmachine', 'container', 'worktree')`,
    ),
    check(
      "project_profile_environment_revision_check",
      sql`typeof(${table.environmentRevision}) = 'integer' AND ${table.environmentRevision} >= 1`,
    ),
    check(
      "project_profile_environment_settings_check",
      sql`json_valid(${table.environmentSettingsJson}) AND json_type(${table.environmentSettingsJson}) = 'object'`,
    ),
    check(
      "project_profile_environment_settings_kind_check",
      sql`json_extract(${table.environmentSettingsJson}, '$.kind') = ${table.environmentKind}`,
    ),
  ],
);

export const projectMember = sqliteTable(
  "project_member",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    agentProfileId: text("agent_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    addedBy: text("added_by")
      .notNull()
      .references(() => user.id),
    addedAt: integer("added_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.agentProfileId] })],
);

export const chat = sqliteTable(
  "chat",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    kind: text("kind", { enum: ["dm", "crew", "delegation", "thread", "collab"] }).notNull(),
    collabKind: text("collab_kind", { enum: ["agent", "system", "brain"] }),
    title: text("title"),
    // 委派对话只有一个父 Crew；普通 DM/Crew 必须为空。复合外键保证父对话属于同一 Project。
    parentCrewChatId: text("parent_crew_chat_id"),
    // Crew 的 lead 是 Crew 自己的角色，不是 agent_profile.purpose；空表示尚未指定。
    leadProfileId: text("lead_profile_id").references(() => agentProfile.id),
    // 只在 lead 改任、移除 lead 和显式停止 Crew 时递增；普通 run 不改变它。
    crewEpoch: integer("crew_epoch").notNull().default(0),
    archivedAt: integer("archived_at", { mode: "timestamp" }),
    ownerKind: text("owner_kind", { enum: ["human", "agent"] }).notNull(),
    ownerId: text("owner_id").notNull(),
    governanceRevision: integer("governance_revision").notNull().default(0),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    check(
      "chat_kind_check",
      sql`${table.kind} in ('dm', 'crew', 'delegation', 'thread', 'collab')`,
    ),
    check(
      "chat_collab_kind_check",
      sql`(${table.kind} = 'collab' and ${table.collabKind} is not null) or (${table.kind} <> 'collab' and ${table.collabKind} is null)`,
    ),
    check(
      "chat_collab_owner_check",
      sql`${table.kind} <> 'collab' or (${table.ownerKind} = 'human' and ${table.ownerId} = ${table.createdBy})`,
    ),
    check(
      "chat_title_check",
      sql`${table.title} is null or length(trim(${table.title})) between 1 and 80`,
    ),
    check("chat_owner_kind_check", sql`${table.ownerKind} in ('human', 'agent')`),
    check("chat_owner_id_check", sql`length(trim(${table.ownerId})) > 0`),
    check(
      "chat_governance_revision_check",
      sql`typeof(${table.governanceRevision}) = 'integer' and ${table.governanceRevision} >= 0`,
    ),
    // DM 与 Crew 的治理 owner 固定是创建它的人类；lead 另记在 lead_profile_id。
    check(
      "chat_dm_owner_check",
      sql`${table.kind} <> 'dm' or (${table.ownerKind} = 'human' and ${table.ownerId} = ${table.createdBy})`,
    ),
    check(
      "chat_crew_owner_check",
      sql`${table.kind} <> 'crew' or (${table.ownerKind} = 'human' and ${table.ownerId} = ${table.createdBy})`,
    ),
    check(
      "chat_crew_epoch_check",
      sql`typeof(${table.crewEpoch}) = 'integer' and ${table.crewEpoch} >= 0`,
    ),
    check(
      "chat_crew_lead_check",
      sql`${table.kind} <> 'crew' or ${table.leadProfileId} is null or length(trim(${table.leadProfileId})) > 0`,
    ),
    check(
      "chat_delegation_parent_check",
      sql`(${table.kind} = 'delegation' and ${table.parentCrewChatId} is not null) or (${table.kind} <> 'delegation' and ${table.parentCrewChatId} is null)`,
    ),
    check(
      "chat_delegation_owner_check",
      sql`${table.kind} <> 'delegation' or (${table.ownerKind} = 'human' and ${table.ownerId} = ${table.createdBy})`,
    ),
    check("chat_lead_scope_check", sql`${table.kind} = 'crew' or ${table.leadProfileId} is null`),
    foreignKey({
      columns: [table.parentCrewChatId, table.projectId],
      foreignColumns: [table.id, table.projectId],
    }),
    uniqueIndex("chat_id_project_unique").on(table.id, table.projectId),
    uniqueIndex("chat_project_system_collab_unique")
      .on(table.projectId)
      .where(sql`${table.kind} = 'collab' and ${table.collabKind} = 'system'`),
    index("chat_project_updated_idx").on(table.projectId, table.updatedAt, table.id),
    index("chat_project_owner_idx").on(table.projectId, table.ownerKind, table.ownerId),
  ],
);

export const crewControl = sqliteTable(
  "crew_control",
  {
    chatId: text("chat_id")
      .primaryKey()
      .references(() => chat.id),
    mode: text("mode", { enum: ["active", "stopped"] })
      .notNull()
      .default("active"),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [check("crew_control_mode_check", sql`${table.mode} in ('active', 'stopped')`)],
);

export const chatMember = sqliteTable(
  "chat_member",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => chat.id),
    memberKind: text("member_kind", { enum: ["human", "agent"] }).notNull(),
    memberId: text("member_id").notNull(),
    addedAt: integer("added_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.memberKind, table.memberId] }),
    check("chat_member_kind_check", sql`${table.memberKind} in ('human', 'agent')`),
    check("chat_member_id_check", sql`length(trim(${table.memberId})) > 0`),
    index("chat_member_identity_idx").on(table.memberKind, table.memberId, table.chatId),
  ],
);

/**
 * 每个助理 DM 的持久大脑：只按 assistantChatId 唯一，不另建可见 Chat/成员/角色。
 * 记录首次任务时懒创建；助理被移出 Project 时 Chat 归档但大脑及历史保留，恢复后沿用。
 */
export const assistantBrain = sqliteTable(
  "assistant_brain",
  {
    id: text("id").primaryKey(),
    assistantChatId: text("assistant_chat_id").notNull(),
    projectId: text("project_id").notNull(),
    agentProfileId: text("agent_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.assistantChatId, table.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }).onDelete("cascade"),
    uniqueIndex("assistant_brain_assistant_chat_unique").on(table.assistantChatId),
    index("assistant_brain_project_idx").on(table.projectId),
    index("assistant_brain_profile_idx").on(table.agentProfileId),
  ],
);

/**
 * 大脑任务。brief/context 为完整输入，steer 追加在子表；模型与 effort 在入队时快照。
 * usage 为任务全部已结束尝试的累计值（含失败尝试），失败/重试不会丢失已消耗口径。
 */
/**
 * 大脑自己的持久 Pi 会话身份与公开历史同步水位。独立于任何对话侧 DM 实例；
 * sessionId/directory 固定后跨 attempt、task 和重启复用，seededAt 保证首次 seed 只成功一次。
 */
export const assistantBrainSession = sqliteTable(
  "assistant_brain_session",
  {
    brainId: text("brain_id")
      .primaryKey()
      .references(() => assistantBrain.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    sessionDirectory: text("session_directory").notNull(),
    sessionFile: text("session_file"),
    seededAt: integer("seeded_at", { mode: "timestamp_ms" }),
    historyCursor: text("history_cursor"),
    historySyncedAt: integer("history_synced_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("assistant_brain_session_session_id_unique").on(t.sessionId),
    check("assistant_brain_session_id_check", sql`length(trim(${t.sessionId})) between 1 and 100`),
    check(
      "assistant_brain_session_directory_check",
      sql`length(trim(${t.sessionDirectory})) between 1 and 1000`,
    ),
    check(
      "assistant_brain_session_cursor_check",
      sql`${t.historyCursor} is null or length(trim(${t.historyCursor})) between 1 and 200`,
    ),
    check(
      "assistant_brain_session_seed_check",
      sql`(${t.seededAt} is null and ${t.historyCursor} is null and ${t.historySyncedAt} is null) or (${t.seededAt} is not null and (${t.historyCursor} is null or ${t.historySyncedAt} is not null))`,
    ),
  ],
);

export const assistantBrainTask = sqliteTable(
  "assistant_brain_task",
  {
    id: text("id").primaryKey(),
    brainId: text("brain_id")
      .notNull()
      .references(() => assistantBrain.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    status: text("status", { enum: ASSISTANT_BRAIN_TASK_STATUSES }).notNull(),
    brief: text("brief").notNull(),
    context: text("context", { mode: "json" }).$type<AssistantBrainContextFact[]>().notNull(),
    sourceMessageId: text("source_message_id").references(() => message.id, {
      onDelete: "restrict",
    }),
    dedupKey: text("dedup_key"),
    sourceMessageRowid: integer("source_message_rowid").notNull().default(0),
    model: text("model"),
    effort: text("effort"),
    attemptCount: integer("attempt_count").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    cancelReason: text("cancel_reason", { enum: ASSISTANT_BRAIN_CANCEL_REASONS }),
    queuedAt: integer("queued_at", { mode: "timestamp_ms" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("assistant_brain_task_brain_sequence_unique").on(table.brainId, table.sequence),
    uniqueIndex("assistant_brain_task_source_dedup_unique")
      .on(table.brainId, table.sourceMessageId, table.dedupKey)
      .where(sql`${table.sourceMessageId} is not null`),
    uniqueIndex("assistant_brain_task_id_brain_unique").on(table.id, table.brainId),
    // 同一大脑最多一个活跃任务（running/retrying）；排队数不设上限。
    uniqueIndex("assistant_brain_task_active_unique")
      .on(table.brainId)
      .where(sql`${table.status} in ('running', 'retrying')`),
    index("assistant_brain_task_queue_idx").on(table.brainId, table.status, table.sequence),
    index("assistant_brain_task_retry_idx").on(table.status, table.nextAttemptAt),
    check(
      "assistant_brain_task_sequence_check",
      sql`typeof(${table.sequence}) = 'integer' and ${table.sequence} >= 1`,
    ),
    check(
      "assistant_brain_task_brief_check",
      sql`length(trim(${table.brief}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000`,
    ),
    check(
      "assistant_brain_task_dedup_key_check",
      sql`(${table.sourceMessageId} is null or ${table.dedupKey} is not null) and (${table.dedupKey} is null or (length(${table.dedupKey}) = 64 and ${table.dedupKey} not glob '*[^0-9a-f]*'))`,
    ),
    check(
      "assistant_brain_task_source_watermark_check",
      sql`typeof(${table.sourceMessageRowid}) = 'integer' and ${table.sourceMessageRowid} >= 0 and (${table.sourceMessageId} is null or ${table.sourceMessageRowid} > 0)`,
    ),
    check(
      "assistant_brain_task_context_check",
      sql`json_valid(${table.context}) and json_type(${table.context}) = 'array'`,
    ),
    check(
      "assistant_brain_task_model_check",
      sql`(${table.model} is null or length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200) and (${table.effort} is null or length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)`,
    ),
    check(
      "assistant_brain_task_attempt_count_check",
      sql`typeof(${table.attemptCount}) = 'integer' and ${table.attemptCount} between 0 and 3`,
    ),
    check(
      "assistant_brain_task_usage_check",
      sql`typeof(${table.inputTokens}) = 'integer' and ${table.inputTokens} >= 0 and typeof(${table.outputTokens}) = 'integer' and ${table.outputTokens} >= 0 and typeof(${table.cacheReadTokens}) = 'integer' and ${table.cacheReadTokens} >= 0 and typeof(${table.cacheWriteTokens}) = 'integer' and ${table.cacheWriteTokens} >= 0 and typeof(${table.totalTokens}) = 'integer' and ${table.totalTokens} >= 0`,
    ),
    check(
      "assistant_brain_task_error_check",
      sql`(${table.errorCode} is null or length(trim(${table.errorCode}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100) and (${table.errorMessage} is null or length(trim(${table.errorMessage}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000)`,
    ),
    check(
      "assistant_brain_task_cancel_reason_check",
      sql`${table.cancelReason} is null or ${table.cancelReason} in ('user', 'assistant_removed', 'chat_archived')`,
    ),
    // 各状态必须完整解释时间戳、尝试次数、错误与取消归因；NULL 用 IS 判定，避免 CHECK 的 NULL 通过。
    check(
      "assistant_brain_task_status_check",
      sql`(
        (${table.status} = 'queued' and ${table.startedAt} is null and ${table.finishedAt} is null and ${table.nextAttemptAt} is null and ${table.cancelReason} is null and ${table.errorCode} is null and ${table.errorMessage} is null and ${table.attemptCount} = 0)
        or (${table.status} = 'running' and ${table.startedAt} is not null and ${table.finishedAt} is null and ${table.nextAttemptAt} is null and ${table.cancelReason} is null and ${table.errorCode} is null and ${table.errorMessage} is null and ${table.attemptCount} between 1 and 3 and ${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and ${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or (${table.status} = 'retrying' and ${table.startedAt} is not null and ${table.finishedAt} is null and ${table.nextAttemptAt} is not null and ${table.cancelReason} is null and ${table.errorCode} is not null and ${table.attemptCount} between 1 and 2 and ${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and ${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or (${table.status} = 'completed' and ${table.startedAt} is not null and ${table.finishedAt} is not null and ${table.nextAttemptAt} is null and ${table.cancelReason} is null and ${table.errorCode} is null and ${table.errorMessage} is null and ${table.attemptCount} between 1 and 3 and ${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and ${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)
        or (${table.status} = 'failed' and ${table.startedAt} is not null and ${table.finishedAt} is not null and ${table.nextAttemptAt} is null and ${table.cancelReason} is null and ${table.errorCode} is not null and ${table.attemptCount} between 1 and 3 and (${table.model} is null or (${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and (${table.effort} is null or (${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)))
        or (${table.status} = 'cancelled' and ((${table.startedAt} is null and ${table.attemptCount} = 0) or (${table.startedAt} is not null and ${table.attemptCount} between 1 and 3 and ${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and ${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and ${table.finishedAt} is not null and ${table.nextAttemptAt} is null and ${table.cancelReason} is not null and ${table.errorCode} is null and ${table.errorMessage} is null)
      )`,
    ),
  ],
);

/** 内部唤醒的消费/恢复状态；与已终态任务分开保存，避免修改终态任务。 */
export const assistantBrainWake = sqliteTable(
  "assistant_brain_wake",
  {
    taskId: text("task_id")
      .primaryKey()
      .references(() => assistantBrainTask.id, { onDelete: "cascade" }),
    state: text("state", {
      enum: ["active", "consumed", "retained", "stopped", "exhausted"],
    }).notNull(),
    attempts: integer("attempts").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check(
      "assistant_brain_wake_state_check",
      sql`${table.state} in ('active', 'consumed', 'retained', 'stopped', 'exhausted') and (${table.state} <> 'exhausted' or ${table.attempts} = 3)`,
    ),
    check(
      "assistant_brain_wake_attempts_check",
      sql`typeof(${table.attempts}) = 'integer' and ${table.attempts} between 1 and 3`,
    ),
  ],
);

/** 活跃任务进行中追加的 steer 输入：只追加要求，不新开任务，也不改变任务序列。 */
export const assistantBrainSteer = sqliteTable(
  "assistant_brain_steer",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => assistantBrainTask.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    body: text("body").notNull(),
    sourceMessageId: text("source_message_id").references(() => message.id, {
      onDelete: "restrict",
    }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    deliveredAttemptId: text("delivered_attempt_id"),
  },
  (table) => [
    uniqueIndex("assistant_brain_steer_task_sequence_unique").on(table.taskId, table.sequence),
    foreignKey({
      columns: [table.deliveredAttemptId, table.taskId],
      foreignColumns: [assistantBrainAttempt.id, assistantBrainAttempt.taskId],
    }),
    check(
      "assistant_brain_steer_sequence_check",
      sql`typeof(${table.sequence}) = 'integer' and ${table.sequence} >= 1`,
    ),
    check(
      "assistant_brain_steer_body_check",
      sql`length(trim(${table.body}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000`,
    ),
    check(
      "assistant_brain_steer_delivery_check",
      sql`(${table.deliveredAt} is null and ${table.deliveredAttemptId} is null) or (${table.deliveredAt} is not null and ${table.deliveredAttemptId} is not null and length(trim(${table.deliveredAttemptId}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100)`,
    ),
  ],
);

/** 每次模型执行尝试；最多 3 次（首次 + 2 次瞬时失败重试），失败尝试也保留 usage。 */
export const assistantBrainAttempt = sqliteTable(
  "assistant_brain_attempt",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => assistantBrainTask.id, { onDelete: "cascade" }),
    attemptNumber: integer("attempt_number").notNull(),
    side: text("side", { enum: [AGENT_SIDE.working, AGENT_SIDE.chat] })
      .$type<typeof AGENT_SIDE.working>()
      .notNull()
      .default(AGENT_SIDE.working),
    status: text("status", { enum: ASSISTANT_BRAIN_ATTEMPT_STATUSES }).notNull(),
    phase: text("phase", { enum: ["preflight", "execution"] })
      .notNull()
      .default("execution"),
    model: text("model"),
    effort: text("effort"),
    consumedSteerSequence: integer("consumed_steer_sequence").notNull().default(0),
    dispatchedSteerSequence: integer("dispatched_steer_sequence").notNull().default(0),
    appliedSteerSequence: integer("applied_steer_sequence").notNull().default(0),
    executorId: text("executor_id"),
    executorHeartbeatAt: integer("executor_heartbeat_at", { mode: "timestamp_ms" }),
    submittedKind: text("submitted_kind"),
    submittedText: text("submitted_text"),
    submittedSteerSequence: integer("submitted_steer_sequence").notNull().default(0),
    submittedAt: integer("submitted_at", { mode: "timestamp_ms" }),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("assistant_brain_attempt_task_number_unique").on(table.taskId, table.attemptNumber),
    uniqueIndex("assistant_brain_attempt_id_task_unique").on(table.id, table.taskId),
    // 同一任务同时最多一个运行中的尝试。
    uniqueIndex("assistant_brain_attempt_running_task_unique")
      .on(table.taskId)
      .where(sql`${table.status} = 'running'`),
    check("assistant_brain_attempt_side_check", sql`"side" = 'working'`),
    check(
      "assistant_brain_attempt_number_check",
      sql`typeof(${table.attemptNumber}) = 'integer' and ${table.attemptNumber} between 1 and 3`,
    ),
    check(
      "assistant_brain_attempt_consumed_steer_sequence_check",
      sql`typeof(${table.consumedSteerSequence}) = 'integer' and ${table.consumedSteerSequence} >= 0 and typeof(${table.dispatchedSteerSequence}) = 'integer' and ${table.dispatchedSteerSequence} >= 0 and typeof(${table.appliedSteerSequence}) = 'integer' and ${table.appliedSteerSequence} >= 0`,
    ),
    check(
      "assistant_brain_attempt_submission_check",
      sql`(${table.submittedKind} is null and ${table.submittedText} is null and ${table.submittedAt} is null and ${table.submittedSteerSequence} = 0) or (${table.submittedKind} in ('message', 'question') and ${table.submittedText} is not null and length(trim(${table.submittedText})) between 1 and 8000 and ${table.submittedAt} is not null and typeof(${table.submittedSteerSequence}) = 'integer' and ${table.submittedSteerSequence} >= 0)`,
    ),
    check(
      "assistant_brain_attempt_executor_check",
      sql`(${table.executorId} is null and ${table.executorHeartbeatAt} is null) or (${table.executorId} is not null and length(trim(${table.executorId})) between 1 and 200 and (${table.executorHeartbeatAt} is null or typeof(${table.executorHeartbeatAt}) = 'integer'))`,
    ),
    check(
      "assistant_brain_attempt_phase_check",
      sql`${table.phase} = 'execution' or (${table.phase} = 'preflight' and ${table.status} = 'failed' and ${table.attemptNumber} = 1 and ${table.executorId} is null and ${table.submittedAt} is null and ${table.consumedSteerSequence} = 0 and ${table.dispatchedSteerSequence} = 0 and ${table.appliedSteerSequence} = 0 and ${table.inputTokens} = 0 and ${table.outputTokens} = 0 and ${table.cacheReadTokens} = 0 and ${table.cacheWriteTokens} = 0 and ${table.totalTokens} = 0)`,
    ),
    check(
      "assistant_brain_attempt_model_check",
      sql`((${table.phase} = 'preflight' and (${table.model} is null or (${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200)) and (${table.effort} is null or (${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200))) or (${table.phase} = 'execution' and ${table.model} is not null and length(trim(${table.model}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200 and ${table.effort} is not null and length(trim(${table.effort}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200))`,
    ),
    check(
      "assistant_brain_attempt_usage_check",
      sql`typeof(${table.inputTokens}) = 'integer' and ${table.inputTokens} >= 0 and typeof(${table.outputTokens}) = 'integer' and ${table.outputTokens} >= 0 and typeof(${table.cacheReadTokens}) = 'integer' and ${table.cacheReadTokens} >= 0 and typeof(${table.cacheWriteTokens}) = 'integer' and ${table.cacheWriteTokens} >= 0 and typeof(${table.totalTokens}) = 'integer' and ${table.totalTokens} >= 0`,
    ),
    check(
      "assistant_brain_attempt_error_check",
      sql`(${table.errorCode} is null or length(trim(${table.errorCode}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100) and (${table.errorMessage} is null or length(trim(${table.errorMessage}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000)`,
    ),
    check(
      "assistant_brain_attempt_status_check",
      sql`(
        (${table.status} = 'running' and ${table.finishedAt} is null and ${table.errorCode} is null and ${table.errorMessage} is null)
        or (${table.status} = 'succeeded' and ${table.finishedAt} is not null and ${table.errorCode} is null and ${table.errorMessage} is null)
        or (${table.status} = 'failed' and ${table.finishedAt} is not null and ${table.errorCode} is not null)
        or (${table.status} = 'cancelled' and ${table.finishedAt} is not null and ${table.errorCode} is null and ${table.errorMessage} is null)
      )`,
    ),
  ],
);

/** 每次真实 Pi assistant 轮次的 usage 回执；按 (attempt, receiptId) 幂等累计。 */
export const assistantBrainUsageReceipt = sqliteTable(
  "assistant_brain_usage_receipt",
  {
    attemptId: text("attempt_id")
      .notNull()
      .references(() => assistantBrainAttempt.id, { onDelete: "cascade" }),
    receiptId: text("receipt_id").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.attemptId, table.receiptId] }),
    check(
      "assistant_brain_usage_receipt_id_check",
      sql`length(trim(${table.receiptId})) between 1 and 200`,
    ),
    check(
      "assistant_brain_usage_receipt_usage_check",
      sql`typeof(${table.inputTokens}) = 'integer' and ${table.inputTokens} >= 0 and typeof(${table.outputTokens}) = 'integer' and ${table.outputTokens} >= 0 and typeof(${table.cacheReadTokens}) = 'integer' and ${table.cacheReadTokens} >= 0 and typeof(${table.cacheWriteTokens}) = 'integer' and ${table.cacheWriteTokens} >= 0 and typeof(${table.totalTokens}) = 'integer' and ${table.totalTokens} >= 0`,
    ),
  ],
);

/** 大脑 attempt 专用的受限控制面授权；与对话侧 agent_run 的 remote_tool_grant 完全分离。 */
export const assistantBrainToolGrant = sqliteTable(
  "assistant_brain_tool_grant",
  {
    id: text("id").primaryKey(),
    secretHash: text("secret_hash").notNull(),
    brainId: text("brain_id").notNull(),
    taskId: text("task_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    chatId: text("chat_id").notNull(),
    issuedAt: integer("issued_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("assistant_brain_tool_grant_secret_unique").on(table.secretHash),
    uniqueIndex("assistant_brain_tool_grant_attempt_unique").on(table.attemptId),
    foreignKey({
      columns: [table.attemptId, table.taskId],
      foreignColumns: [assistantBrainAttempt.id, assistantBrainAttempt.taskId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.taskId, table.brainId],
      foreignColumns: [assistantBrainTask.id, assistantBrainTask.brainId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId, table.userId],
      foreignColumns: [project.id, project.createdBy],
    }),
    check(
      "assistant_brain_tool_grant_hash_check",
      sql`length(${table.secretHash}) = 64 and ${table.secretHash} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "assistant_brain_tool_grant_time_check",
      sql`typeof(${table.issuedAt}) = 'integer' and ${table.issuedAt} >= 0 and typeof(${table.expiresAt}) = 'integer' and ${table.expiresAt} > ${table.issuedAt} and (${table.revokedAt} is null or (typeof(${table.revokedAt}) = 'integer' and ${table.revokedAt} >= ${table.issuedAt}))`,
    ),
  ],
);

/**
 * 大脑任务的唯一最终结构化结果；只在任务正常完成时原子落库，半成品没有行。
 * 结果不写入 message 表：对话侧后续决定总结/原样 relay、过期作废与确认。
 */
export const assistantBrainResult = sqliteTable(
  "assistant_brain_result",
  {
    id: text("id").primaryKey(),
    brainId: text("brain_id")
      .notNull()
      .references(() => assistantBrain.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    sequence: integer("sequence").notNull(),
    kind: text("kind", { enum: ASSISTANT_BRAIN_RESULT_KINDS }).notNull(),
    content: text("content", { mode: "json" }).$type<AssistantBrainResult>().notNull(),
    consumedSteerSequence: integer("consumed_steer_sequence").notNull().default(0),
    deliveryStatus: text("delivery_status", { enum: ASSISTANT_BRAIN_DELIVERY_STATUSES })
      .notNull()
      .default("pending"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    acknowledgedAt: integer("acknowledged_at", { mode: "timestamp_ms" }),
    supersededAt: integer("superseded_at", { mode: "timestamp_ms" }),
    supersededReason: text("superseded_reason"),
    answeredByTaskId: text("answered_by_task_id"),
    deliveryClaimRunId: text("delivery_claim_run_id").references(() => agentRun.id, {
      onDelete: "restrict",
    }),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    deliveredMessageId: text("delivered_message_id").references(() => message.id, {
      onDelete: "restrict",
    }),
    legacyDelivery: integer("legacy_delivery").notNull().default(0),
  },
  (table) => [
    foreignKey({
      columns: [table.taskId, table.brainId],
      foreignColumns: [assistantBrainTask.id, assistantBrainTask.brainId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.attemptId, table.taskId],
      foreignColumns: [assistantBrainAttempt.id, assistantBrainAttempt.taskId],
    }).onDelete("cascade"),
    // 用户回答澄清问题时，新任务仍属于同一大脑；一条问题最多被一个后续任务回答。
    foreignKey({
      columns: [table.answeredByTaskId, table.brainId],
      foreignColumns: [assistantBrainTask.id, assistantBrainTask.brainId],
    }).onDelete("cascade"),
    uniqueIndex("assistant_brain_result_task_unique").on(table.taskId),
    uniqueIndex("assistant_brain_result_brain_sequence_unique").on(table.brainId, table.sequence),
    uniqueIndex("assistant_brain_result_answer_task_unique").on(table.answeredByTaskId),
    index("assistant_brain_result_delivery_idx").on(
      table.brainId,
      table.deliveryStatus,
      table.sequence,
    ),
    index("assistant_brain_result_claim_run_idx").on(table.deliveryClaimRunId),
    check(
      "assistant_brain_result_sequence_check",
      sql`typeof(${table.sequence}) = 'integer' and ${table.sequence} >= 1`,
    ),
    check("assistant_brain_result_kind_check", sql`${table.kind} in ('message', 'question')`),
    check(
      "assistant_brain_result_consumed_steer_sequence_check",
      sql`typeof(${table.consumedSteerSequence}) = 'integer' and ${table.consumedSteerSequence} >= 0`,
    ),
    check(
      "assistant_brain_result_content_check",
      sql`json_valid(${table.content}) and json_type(${table.content}) IS 'object' and json_type(${table.content}, '$.kind') IS 'text' and json_extract(${table.content}, '$.kind') in ('message', 'question') and json_extract(${table.content}, '$.kind') = ${table.kind} and json_type(${table.content}, '$.text') IS 'text' and length(trim(json_extract(${table.content}, '$.text'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 8000`,
    ),
    check(
      "assistant_brain_result_answer_check",
      sql`${table.answeredByTaskId} is null or (${table.kind} = 'question' and ${table.answeredByTaskId} <> ${table.taskId} and ${table.deliveryStatus} <> 'superseded')`,
    ),
    check(
      "assistant_brain_result_superseded_reason_check",
      sql`${table.supersededReason} is null or length(trim(${table.supersededReason}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 500`,
    ),
    check(
      "assistant_brain_result_delivery_check",
      sql`(
        (${table.deliveryStatus} = 'pending' and ${table.deliveredAt} is null and ${table.acknowledgedAt} is null and ${table.supersededAt} is null and ${table.supersededReason} is null)
        or (${table.deliveryStatus} = 'delivered' and ${table.deliveredAt} is not null and ${table.acknowledgedAt} is null and ${table.supersededAt} is null and ${table.supersededReason} is null)
        or (${table.deliveryStatus} = 'acknowledged' and ${table.deliveredAt} is not null and ${table.acknowledgedAt} is not null and ${table.supersededAt} is null and ${table.supersededReason} is null)
        or (${table.deliveryStatus} = 'superseded' and ${table.answeredByTaskId} is null and ${table.deliveredAt} is null and ${table.acknowledgedAt} is null and ${table.supersededAt} is not null and ${table.supersededReason} is not null)
      )`,
    ),
    check(
      "assistant_brain_result_delivery_binding_check",
      sql`(
        (${table.deliveryClaimRunId} is null and ${table.claimedAt} is null)
        or (${table.deliveryStatus} = 'pending' and ${table.deliveryClaimRunId} is not null and typeof(${table.claimedAt}) = 'integer' and ${table.claimedAt} >= 0)
      ) and (
        (${table.deliveryStatus} in ('pending', 'superseded') and ${table.deliveredMessageId} is null)
        or (${table.deliveryStatus} in ('delivered', 'acknowledged') and (${table.deliveredMessageId} is not null or ${table.legacyDelivery} = 1))
      )`,
    ),
    check(
      "assistant_brain_result_legacy_delivery_check",
      sql`typeof(${table.legacyDelivery}) = 'integer' and ${table.legacyDelivery} in (0, 1) and (${table.legacyDelivery} = 0 or (${table.deliveryStatus} in ('delivered', 'acknowledged') and ${table.deliveredMessageId} is null and ${table.deliveredAt} is not null))`,
    ),
  ],
);

/** Human DM 消息上的显式确定性取消意图；同一来源消息只绑定一次，避免误触后续排队任务。 */
export const assistantBrainHumanIntent = sqliteTable(
  "assistant_brain_human_intent",
  {
    sourceMessageId: text("source_message_id")
      .primaryKey()
      .references(() => message.id, { onDelete: "restrict" }),
    brainId: text("brain_id").references(() => assistantBrain.id, { onDelete: "cascade" }),
    action: text("action", { enum: ["cancel_active", "dispatch"] }).notNull(),
    targetTaskId: text("target_task_id").references(() => assistantBrainTask.id),
    changed: integer("changed", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.targetTaskId, table.brainId],
      foreignColumns: [assistantBrainTask.id, assistantBrainTask.brainId],
    }),
    check(
      "assistant_brain_human_intent_action_check",
      sql`${table.action} in ('cancel_active', 'dispatch') and (${table.action} <> 'dispatch' or ${table.targetTaskId} is not null) and (${table.targetTaskId} is null or ${table.brainId} is not null) and (${table.changed} = 0 or (${table.changed} = 1 and ${table.action} = 'cancel_active' and ${table.targetTaskId} is not null))`,
    ),
    check(
      "assistant_brain_human_intent_target_check",
      sql`${table.targetTaskId} is null or length(trim(${table.targetTaskId}, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100`,
    ),
  ],
);

/** 按大脑单调递增的不可变事件流，供 Info Hub/后台观察入队、启动、重试、完成、取消与投递确认。 */
export const assistantBrainEvent = sqliteTable(
  "assistant_brain_event",
  {
    id: text("id").primaryKey(),
    brainId: text("brain_id")
      .notNull()
      .references(() => assistantBrain.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    sequence: integer("sequence").notNull(),
    at: integer("at", { mode: "timestamp_ms" }).notNull(),
    payload: text("payload", { mode: "json" }).$type<AssistantBrainEventPayload>().notNull(),
  },
  (table) => [
    // 事件必须挂在本任务所属的大脑上，禁止跨 brain 引用。
    foreignKey({
      columns: [table.taskId, table.brainId],
      foreignColumns: [assistantBrainTask.id, assistantBrainTask.brainId],
    }).onDelete("cascade"),
    uniqueIndex("assistant_brain_event_brain_sequence_unique").on(table.brainId, table.sequence),
    index("assistant_brain_event_task_idx").on(table.taskId, table.sequence),
    check(
      "assistant_brain_event_sequence_check",
      sql`typeof(${table.sequence}) = 'integer' and ${table.sequence} >= 1`,
    ),
    check(
      "assistant_brain_event_payload_check",
      sql`json_valid(${table.payload})
        and json_type(${table.payload}) IS 'object'
        and json_type(${table.payload}, '$.kind') IS 'text'
        and json_extract(${table.payload}, '$.kind') in ('task_queued', 'task_started', 'task_steered', 'attempt_failed', 'task_completed', 'task_failed', 'task_cancelled', 'result_delivered', 'result_acknowledged', 'result_superseded')
        and json_type(${table.payload}, '$.taskId') IS 'text'
        and json_extract(${table.payload}, '$.taskId') = ${table.taskId}
        and (
          (
            json_extract(${table.payload}, '$.kind') = 'task_queued'
            and json_type(${table.payload}, '$.taskSequence') IS 'integer'
            and json_extract(${table.payload}, '$.taskSequence') >= 1
            and (
              json_type(${table.payload}, '$.model') IS 'null'
              or (
                json_type(${table.payload}, '$.model') IS 'text'
                and length(trim(json_extract(${table.payload}, '$.model'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200
              )
            )
            and (
              json_type(${table.payload}, '$.effort') IS 'null'
              or (
                json_type(${table.payload}, '$.effort') IS 'text'
                and length(trim(json_extract(${table.payload}, '$.effort'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 200
              )
            )
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'task_started'
            and json_type(${table.payload}, '$.attemptNumber') IS 'integer'
            and json_extract(${table.payload}, '$.attemptNumber') between 1 and 3
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'task_steered'
            and json_type(${table.payload}, '$.steerId') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.steerId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type(${table.payload}, '$.steerSequence') IS 'integer'
            and json_extract(${table.payload}, '$.steerSequence') >= 1
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'attempt_failed'
            and json_type(${table.payload}, '$.attemptNumber') IS 'integer'
            and json_extract(${table.payload}, '$.attemptNumber') between 1 and 3
            and json_type(${table.payload}, '$.errorCode') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.errorCode'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and (json_type(${table.payload}, '$.transient') IS 'true' or json_type(${table.payload}, '$.transient') IS 'false')
            and (
              json_type(${table.payload}, '$.nextAttemptAt') IS 'null'
              or (
                json_type(${table.payload}, '$.nextAttemptAt') IS 'text'
                and (
                  (
                    length(json_extract(${table.payload}, '$.nextAttemptAt')) = 20
                    and json_extract(${table.payload}, '$.nextAttemptAt') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'
                    and substr(json_extract(${table.payload}, '$.nextAttemptAt'), 12, 2) between '00' and '23'
                    and substr(json_extract(${table.payload}, '$.nextAttemptAt'), 15, 2) between '00' and '59'
                    and substr(json_extract(${table.payload}, '$.nextAttemptAt'), 18, 2) between '00' and '59'
                    and strftime('%Y-%m-%dT%H:%M:%SZ', json_extract(${table.payload}, '$.nextAttemptAt')) is not null
                    and strftime('%Y-%m-%dT%H:%M:%SZ', json_extract(${table.payload}, '$.nextAttemptAt')) = json_extract(${table.payload}, '$.nextAttemptAt')
                  )
                  or (
                    length(json_extract(${table.payload}, '$.nextAttemptAt')) = 24
                    and json_extract(${table.payload}, '$.nextAttemptAt') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                    and substr(json_extract(${table.payload}, '$.nextAttemptAt'), 12, 2) between '00' and '23'
                    and substr(json_extract(${table.payload}, '$.nextAttemptAt'), 15, 2) between '00' and '59'
                    and substr(json_extract(${table.payload}, '$.nextAttemptAt'), 18, 2) between '00' and '59'
                    and strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(${table.payload}, '$.nextAttemptAt')) is not null
                    and strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(${table.payload}, '$.nextAttemptAt')) = json_extract(${table.payload}, '$.nextAttemptAt')
                  )
                )
              )
            )
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'task_completed'
            and json_type(${table.payload}, '$.attemptNumber') IS 'integer'
            and json_extract(${table.payload}, '$.attemptNumber') between 1 and 3
            and json_type(${table.payload}, '$.resultId') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.resultId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type(${table.payload}, '$.resultKind') IS 'text'
            and json_extract(${table.payload}, '$.resultKind') in ('message', 'question')
            and json_type(${table.payload}, '$.resultSequence') IS 'integer'
            and json_extract(${table.payload}, '$.resultSequence') >= 1
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'task_failed'
            and json_type(${table.payload}, '$.attemptCount') IS 'integer'
            and json_extract(${table.payload}, '$.attemptCount') between 1 and 3
            and json_type(${table.payload}, '$.errorCode') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.errorCode'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and (
              json_type(${table.payload}, '$.errorMessage') IS 'null'
              or (
                json_type(${table.payload}, '$.errorMessage') IS 'text'
                and length(trim(json_extract(${table.payload}, '$.errorMessage'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 4000
              )
            )
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'task_cancelled'
            and json_type(${table.payload}, '$.cancelReason') IS 'text'
            and json_extract(${table.payload}, '$.cancelReason') in ('user', 'assistant_removed', 'chat_archived')
          )
          or (
            json_extract(${table.payload}, '$.kind') in ('result_delivered', 'result_acknowledged')
            and json_type(${table.payload}, '$.resultId') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.resultId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type(${table.payload}, '$.resultSequence') IS 'integer'
            and json_extract(${table.payload}, '$.resultSequence') >= 1
          )
          or (
            json_extract(${table.payload}, '$.kind') = 'result_superseded'
            and json_type(${table.payload}, '$.resultId') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.resultId'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 100
            and json_type(${table.payload}, '$.resultSequence') IS 'integer'
            and json_extract(${table.payload}, '$.resultSequence') >= 1
            and json_type(${table.payload}, '$.reason') IS 'text'
            and length(trim(json_extract(${table.payload}, '$.reason'), char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) between 1 and 500
          )
        )`,
    ),
  ],
);

/**
 * Agent 协作的两端。每条协作恰有两个参与端：发起方与目标方，各自保留原入口 Chat
 * （DM 或 Crew）；两端通过同一个 collab chatId 打开同一会话。Crew 端的实际执行者
 * 在执行/投递时按当前 Crew Lead 解析，不在行里固化。
 */
export const collabParticipant = sqliteTable(
  "collab_participant",
  {
    id: text("id").primaryKey(),
    collabChatId: text("collab_chat_id")
      .notNull()
      .references(() => chat.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    side: text("side", { enum: ["initiator", "target"] }).notNull(),
    endpointKind: text("endpoint_kind", { enum: ["agent", "crew"] }).notNull(),
    endpointProfileId: text("endpoint_profile_id"),
    entryChatId: text("entry_chat_id")
      .notNull()
      .references(() => chat.id),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("collab_participant_side_unique").on(table.collabChatId, table.side),
    uniqueIndex("collab_participant_entry_unique").on(table.collabChatId, table.entryChatId),
    index("collab_participant_entry_idx").on(table.entryChatId),
    index("collab_participant_profile_idx").on(table.projectId, table.endpointProfileId),
    check("collab_participant_side_check", sql`${table.side} in ('initiator', 'target')`),
    check(
      "collab_participant_endpoint_check",
      sql`${table.endpointKind} in ('agent', 'crew') and ((${table.endpointKind} = 'agent' and ${table.endpointProfileId} is not null and length(trim(${table.endpointProfileId})) > 0) or (${table.endpointKind} = 'crew' and ${table.endpointProfileId} is null))`,
    ),
  ],
);

/**
 * 系统事件：按 Project 统一收集租约竞争、Worker 断连、模型上游故障与恢复证据。
 * 活跃事件用 dedupe_key 合并重复信号；解决后清空 dedupe_key，让新事件可以重新建立。
 */
export const systemCollabEvent = sqliteTable(
  "system_collab_event",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    collabChatId: text("collab_chat_id")
      .notNull()
      .references(() => chat.id),
    category: text("category", {
      enum: ["lease_contention", "worker_network", "model_upstream"],
    }).notNull(),
    scopeKey: text("scope_key").notNull(),
    dedupeKey: text("dedupe_key"),
    status: text("status", { enum: ["open", "acknowledged", "resolved"] })
      .notNull()
      .default("open"),
    impact: text("impact").notNull(),
    summary: text("summary").notNull(),
    detail: text("detail", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    refs: text("refs", { mode: "json" })
      .$type<{
        machineId?: string;
        leaseId?: string;
        holderInstanceId?: string;
        waiterInstanceId?: string;
        runIds?: string[];
        crewChatIds?: string[];
        upstream?: string;
      }>()
      .notNull(),
    firstSeenAt: integer("first_seen_at", { mode: "timestamp" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp" }).notNull(),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("system_collab_event_active_unique").on(
      table.projectId,
      table.category,
      table.dedupeKey,
    ),
    index("system_collab_event_project_idx").on(table.projectId, table.status, table.lastSeenAt),
    check(
      "system_collab_event_category_check",
      sql`${table.category} in ('lease_contention', 'worker_network', 'model_upstream')`,
    ),
    check(
      "system_collab_event_status_check",
      sql`${table.status} in ('open', 'acknowledged', 'resolved')`,
    ),
    check(
      "system_collab_event_resolved_check",
      sql`(${table.status} = 'resolved' and ${table.dedupeKey} is null) or (${table.status} <> 'resolved' and ${table.dedupeKey} is not null)`,
    ),
  ],
);

/** 工具调用幂等记录：同一 run 的同一 requestId 只产生一次协作写入。 */
export const collabRequest = sqliteTable(
  "collab_request",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    runId: text("run_id").notNull(),
    requestId: text("request_id").notNull(),
    kind: text("kind", { enum: ["create", "send"] }).notNull(),
    collabChatId: text("collab_chat_id")
      .notNull()
      .references(() => chat.id),
    messageId: text("message_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("collab_request_run_request_unique").on(table.runId, table.requestId),
    index("collab_request_collab_idx").on(table.collabChatId),
    check("collab_request_kind_check", sql`${table.kind} in ('create', 'send')`),
  ],
);

/** 协作消息对目标端的投递状态：写入与送达是两件事。 */
export const collabDelivery = sqliteTable(
  "collab_delivery",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    collabChatId: text("collab_chat_id")
      .notNull()
      .references(() => chat.id),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id),
    targetSide: text("target_side", { enum: ["initiator", "target"] }).notNull(),
    targetEntryChatId: text("target_entry_chat_id").notNull(),
    targetEndpointKind: text("target_endpoint_kind", { enum: ["agent", "crew"] }).notNull(),
    targetProfileId: text("target_profile_id"),
    status: text("status", {
      enum: ["queued", "delivered", "waiting_lead", "invalid", "cancelled"],
    }).notNull(),
    runId: text("run_id"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" }),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("collab_delivery_message_side_unique").on(table.messageId, table.targetSide),
    index("collab_delivery_pending_idx").on(table.collabChatId, table.status, table.nextAttemptAt),
    check("collab_delivery_side_check", sql`${table.targetSide} in ('initiator', 'target')`),
    check(
      "collab_delivery_status_check",
      sql`${table.status} in ('queued', 'delivered', 'waiting_lead', 'invalid', 'cancelled')`,
    ),
  ],
);

/** 系统协作的待处理唤醒：事件先落库，唤醒独立持久化，重启/换任后可重发。 */
export const systemCollabWake = sqliteTable(
  "system_collab_wake",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    collabChatId: text("collab_chat_id")
      .notNull()
      .references(() => chat.id),
    eventId: text("event_id")
      .notNull()
      .references(() => systemCollabEvent.id),
    reason: text("reason", {
      enum: ["opened", "expanded", "recovery_pending", "recovery_unknown", "lead_failed"],
    }).notNull(),
    dedupeKey: text("dedupe_key"),
    state: text("state", { enum: ["pending", "delivered", "waiting_lead"] })
      .notNull()
      .default("pending"),
    messageId: text("message_id").references(() => message.id),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" }).notNull(),
    lastError: text("last_error"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("system_collab_wake_dedupe_unique").on(table.eventId, table.dedupeKey),
    index("system_collab_wake_pending_idx").on(table.state, table.nextAttemptAt),
    check(
      "system_collab_wake_reason_check",
      sql`${table.reason} in ('opened', 'expanded', 'recovery_pending', 'recovery_unknown', 'lead_failed')`,
    ),
    check(
      "system_collab_wake_state_check",
      sql`${table.state} in ('pending', 'delivered', 'waiting_lead')`,
    ),
  ],
);

/**
 * 成员唯一真值读视图：DM 与 Crew 都取 `chat_member`。Crew 的 Agent 行只在仍属本项目时
 * 存在，移出 Project 后同一读即消失；Human 行不受 project_member 限制。Crew 成员不继承
 * Project 后续加入的 Agent，必须显式写入 `chat_member`。
 */
export const chatThread = sqliteTable(
  "chat_thread",
  {
    chatId: text("chat_id")
      .primaryKey()
      .references(() => chat.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    parentChatId: text("parent_chat_id")
      .notNull()
      .references(() => chat.id),
    anchorMessageId: text("anchor_message_id"),
    agentProfileId: text("agent_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    index("chat_thread_parent_idx").on(table.parentChatId),
    index("chat_thread_activity_idx").on(table.lastActivityAt),
  ],
);

export const chatEffectiveMember = sqliteView("chat_effective_member", {
  chatId: text("chat_id").notNull(),
  projectId: text("project_id").notNull(),
  memberKind: text("member_kind", { enum: ["human", "agent"] }).notNull(),
  memberId: text("member_id").notNull(),
  addedAt: integer("added_at", { mode: "timestamp" }).notNull(),
  source: text("source", { enum: ["chat_member"] }).notNull(),
}).as(sql`
  WITH RECURSIVE chat_root(chat_id, crew_id) AS (
    SELECT id, id FROM chat WHERE kind = 'crew'
    UNION ALL
    SELECT c.id, r.crew_id
    FROM chat c
    JOIN chat_root r ON c.parent_crew_chat_id = r.chat_id
    WHERE c.kind = 'delegation'
  ),
  delegation_parent_lead(child_chat_id, parent_chat_id, parent_lead_profile_id) AS (
    SELECT d.child_chat_id, d.parent_crew_chat_id,
      CASE
        WHEN p.kind = 'crew' THEN p.lead_profile_id
        WHEN p.kind = 'delegation' THEN (
          SELECT pd.worker_profile_id FROM delegation pd WHERE pd.child_chat_id = p.id
        )
        ELSE NULL
      END
    FROM delegation d
    JOIN chat p ON p.id = d.parent_crew_chat_id
  )
  SELECT
    c.id AS chat_id,
    c.project_id,
    cm.member_kind,
    cm.member_id,
    cm.added_at,
    'chat_member' AS source
  FROM chat c
  JOIN chat_member cm ON cm.chat_id = c.id
  WHERE c.kind IN ('dm', 'crew', 'thread') AND (
    cm.member_kind = 'human' OR c.kind = 'dm' OR EXISTS (
      SELECT 1 FROM project_member pm
      WHERE pm.project_id = c.project_id AND pm.agent_profile_id = cm.member_id
    )
  )
  UNION ALL
  SELECT c.id, c.project_id, cm.member_kind, cm.member_id, cm.added_at, 'delegation'
  FROM chat c
  JOIN chat_root r ON r.chat_id = c.id
  JOIN chat_member cm ON cm.chat_id = r.crew_id AND cm.member_kind = 'human'
  WHERE c.kind = 'delegation'
    AND EXISTS (SELECT 1 FROM delegation d WHERE d.child_chat_id = c.id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent', l.parent_lead_profile_id, d.created_at, 'delegation'
  FROM chat c
  JOIN delegation d ON d.child_chat_id = c.id
  JOIN delegation_parent_lead l ON l.child_chat_id = c.id
  WHERE c.kind = 'delegation' AND l.parent_lead_profile_id IS NOT NULL
  UNION ALL
  SELECT c.id, c.project_id, 'agent', d.worker_profile_id, d.created_at, 'delegation'
  FROM chat c
  JOIN delegation d ON d.child_chat_id = c.id
  WHERE c.kind = 'delegation'
  UNION ALL
  SELECT c.id, c.project_id, 'human', cm.member_id, cm.added_at, 'delegation'
  FROM chat c
  JOIN chat p ON p.id = c.parent_crew_chat_id
  JOIN chat_member cm ON cm.chat_id = p.id AND cm.member_kind = 'human'
  WHERE c.kind = 'delegation'
    AND NOT EXISTS (SELECT 1 FROM delegation d WHERE d.child_chat_id = c.id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent',
    CASE
      WHEN p.kind = 'crew' THEN p.lead_profile_id
      WHEN p.kind = 'delegation' THEN (
        SELECT pd.worker_profile_id FROM delegation pd WHERE pd.child_chat_id = p.id
      )
      ELSE NULL
    END,
    c.created_at,
    'delegation'
  FROM chat c
  JOIN chat p ON p.id = c.parent_crew_chat_id
  WHERE c.kind = 'delegation'
    AND NOT EXISTS (SELECT 1 FROM delegation d WHERE d.child_chat_id = c.id)
    AND (
      (p.kind = 'crew' AND p.lead_profile_id IS NOT NULL)
      OR (p.kind = 'delegation' AND EXISTS (
        SELECT 1 FROM delegation pd WHERE pd.child_chat_id = p.id
      ))
    )
  UNION ALL
  SELECT c.id, c.project_id, 'human', c.created_by, c.created_at, 'chat_member'
  FROM chat c
  WHERE c.kind = 'collab'
  UNION ALL
  SELECT c.id, c.project_id, 'agent', p.endpoint_profile_id, p.created_at, 'collab'
  FROM chat c
  JOIN collab_participant p ON p.collab_chat_id = c.id
  WHERE c.kind = 'collab' AND p.endpoint_kind = 'agent'
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = p.endpoint_profile_id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent', e.lead_profile_id, p.created_at, 'collab'
  FROM chat c
  JOIN collab_participant p ON p.collab_chat_id = c.id AND p.endpoint_kind = 'crew'
  JOIN chat e ON e.id = p.entry_chat_id AND e.kind = 'crew'
  WHERE c.kind = 'collab' AND e.lead_profile_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = e.lead_profile_id)
  UNION ALL
  SELECT c.id, c.project_id, 'agent', pr.lead_profile_id, c.created_at, 'collab'
  FROM chat c
  JOIN project pr ON pr.id = c.project_id
  WHERE c.kind = 'collab' AND c.collab_kind = 'system' AND pr.lead_profile_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = c.project_id AND pm.agent_profile_id = pr.lead_profile_id)
`);

export const delegation = sqliteTable(
  "delegation",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    parentCrewChatId: text("parent_crew_chat_id").notNull(),
    childChatId: text("child_chat_id").notNull(),
    // Dispatch 时快照的 lead 与 Crew epoch；回收/投递前必须重新校验。
    dispatchLeadProfileId: text("dispatch_lead_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    crewEpoch: integer("crew_epoch").notNull(),
    workerProfileId: text("worker_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    workerInstanceId: text("worker_instance_id").references(() => agentInstance.id),
    requestSummary: text("request_summary").notNull(),
    status: text("status", {
      enum: ["queued", "running", "blocked", "completed", "failed", "canceling", "canceled"],
    })
      .notNull()
      .default("queued"),
    attempt: integer("attempt").notNull().default(1),
    resultRevision: integer("result_revision").notNull().default(0),
    clientRequestId: text("client_request_id").notNull(),
    terminalSummary: text("terminal_summary"),
    terminalReason: text("terminal_reason", {
      enum: [
        "completed",
        "failed",
        "canceled",
        "interrupted",
        "crew_stopped",
        "resource_unavailable",
      ],
    }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    startedAt: integer("started_at", { mode: "timestamp" }),
    settledAt: integer("settled_at", { mode: "timestamp" }),
  },
  (table) => [
    foreignKey({
      columns: [table.parentCrewChatId, table.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    foreignKey({
      columns: [table.childChatId, table.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    uniqueIndex("delegation_child_chat_unique").on(table.childChatId),
    uniqueIndex("delegation_crew_request_unique").on(table.parentCrewChatId, table.clientRequestId),
    index("delegation_crew_status_idx").on(table.parentCrewChatId, table.status, table.createdAt),
    check(
      "delegation_status_check",
      sql`${table.status} in ('queued', 'running', 'blocked', 'completed', 'failed', 'canceling', 'canceled')`,
    ),
    check("delegation_attempt_check", sql`${table.attempt} >= 1`),
    check("delegation_revision_check", sql`${table.resultRevision} >= 0`),
    check(
      "delegation_terminal_check",
      sql`(${table.status} in ('queued', 'running', 'blocked', 'canceling') and ${table.settledAt} is null and ${table.terminalReason} is null) or (${table.status} in ('completed', 'failed', 'canceled') and ${table.settledAt} is not null and ${table.terminalReason} is not null)`,
    ),
  ],
);

export const delegationEvent = sqliteTable(
  "delegation_event",
  {
    id: text("id").primaryKey(),
    delegationId: text("delegation_id")
      .notNull()
      .references(() => delegation.id),
    kind: text("kind", {
      enum: ["dispatched", "blocked", "completed", "failed", "canceled"],
    }).notNull(),
    revision: integer("revision").notNull(),
    summary: text("summary").notNull(),
    resultArtifactId: text("result_artifact_id"),
    progressCount: integer("progress_count").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("delegation_event_revision_unique").on(
      table.delegationId,
      table.revision,
      table.kind,
    ),
    check(
      "delegation_event_kind_check",
      sql`${table.kind} in ('dispatched', 'blocked', 'completed', 'failed', 'canceled')`,
    ),
    check("delegation_event_revision_check", sql`${table.revision} >= 0`),
  ],
);

export const delegationDelivery = sqliteTable(
  "delegation_delivery",
  {
    id: text("id").primaryKey(),
    delegationId: text("delegation_id")
      .notNull()
      .references(() => delegation.id),
    eventId: text("event_id")
      .notNull()
      .references(() => delegationEvent.id),
    leadProfileId: text("lead_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    crewEpoch: integer("crew_epoch").notNull(),
    state: text("state", {
      enum: ["pending", "bound", "injected", "acknowledged", "stale", "attention"],
    })
      .notNull()
      .default("pending"),
    runId: text("run_id").references(() => agentRun.id),
    messageId: text("message_id").references(() => message.id),
    attempts: integer("attempts").notNull().default(0),
    attentionReason: text("attention_reason"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    boundAt: integer("bound_at", { mode: "timestamp" }),
    injectedAt: integer("injected_at", { mode: "timestamp" }),
    acknowledgedAt: integer("acknowledged_at", { mode: "timestamp" }),
  },
  (table) => [
    uniqueIndex("delegation_delivery_event_unique").on(table.eventId),
    index("delegation_delivery_state_idx").on(table.state, table.updatedAt),
    check(
      "delegation_delivery_state_check",
      sql`${table.state} in ('pending', 'bound', 'injected', 'acknowledged', 'stale', 'attention')`,
    ),
    check(
      "delegation_delivery_shape_check",
      sql`(${table.state} in ('bound', 'injected', 'acknowledged') and ${table.runId} is not null and ${table.messageId} is not null) or (${table.state} in ('pending', 'stale', 'attention') and ${table.runId} is null and ${table.messageId} is null)`,
    ),
  ],
);

export const delegationResult = sqliteTable(
  "delegation_result",
  {
    id: text("id").primaryKey(),
    delegationId: text("delegation_id")
      .notNull()
      .references(() => delegation.id),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    mimeType: text("mime_type").notNull().default("text/html"),
    byteSize: integer("byte_size").notNull(),
    content: text("content").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("delegation_result_delegation_unique").on(table.delegationId),
    check("delegation_result_size_check", sql`${table.byteSize} between 1 and 262144`),
  ],
);

export const agentInstance = sqliteTable(
  "agent_instance",
  {
    id: text("id").primaryKey(),
    agentProfileId: text("agent_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    chatId: text("chat_id")
      .notNull()
      .references(() => chat.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("agent_instance_profile_chat_unique").on(table.agentProfileId, table.chatId),
    uniqueIndex("agent_instance_id_project_unique").on(table.id, table.projectId),
  ],
);

export const webhookRule = sqliteTable(
  "webhook_rule",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
    revision: integer("revision").notNull(),
    instruction: text("instruction").notNull(),
    action: text("action", { mode: "json" }).$type<AutomationAction>().notNull(),
    source: text("source", { enum: ["webhook", "cron"] })
      .notNull()
      .default("webhook"),
    secretDigest: text("secret_digest"),
    recoverableSecret: text("recoverable_secret"),
    expression: text("expression"),
    timezone: text("timezone"),
    nextAt: integer("next_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("webhook_rule_id_project_unique").on(t.id, t.projectId),
    check("webhook_rule_revision_check", sql`typeof(${t.revision})='integer' and ${t.revision}>=0`),
    check(
      "webhook_rule_secret_check",
      sql`coalesce((${t.source}='webhook' and length(${t.secretDigest})=64 and ${t.secretDigest} not glob '*[^0-9a-f]*' and ${t.expression} is null and ${t.timezone} is null and ${t.nextAt} is null) or (${t.source}='cron' and ${t.secretDigest} is null and length(trim(${t.expression}))>0 and length(trim(${t.timezone}))>0 and ((${t.enabled}=1 and typeof(${t.nextAt})='integer') or (${t.enabled}=0 and ${t.nextAt} is null))),0)`,
    ),
    check("automation_source_check", sql`${t.source} in ('webhook','cron')`),
    check(
      "webhook_rule_action_check",
      sql`json_valid(${t.action}) and coalesce(json_extract(${t.action}, '$.kind') in ('dm_agent','crew') and (json_type(${t.action}, '$.chatId')='text' or (json_extract(${t.action}, '$.kind')='dm_agent' and json_type(${t.action}, '$.chatId') is null)) and (json_extract(${t.action}, '$.kind')='dm_agent' or json_type(${t.action}, '$.chatId')='text') and (json_extract(${t.action}, '$.kind')='crew' or json_type(${t.action}, '$.agentProfileId')='text'),0)`,
    ),
  ],
);

export const webhookTrigger = sqliteTable(
  "webhook_trigger",
  {
    id: text("id").primaryKey(),
    ruleId: text("rule_id").notNull(),
    projectId: text("project_id").notNull(),
    mode: text("mode", { enum: ["live", "trial"] }).notNull(),
    eventId: text("event_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    source: text("source", { enum: ["webhook", "cron"] })
      .notNull()
      .default("webhook"),
    snapshot: text("snapshot", { mode: "json" })
      .$type<{
        revision: number;
        instruction: string;
        action: AutomationAction;
        enabled: boolean;
        createdBy: string;
        cron?: { expression: string; timezone: string; scheduledAt: string | null };
      }>()
      .notNull(),
    decision: text("decision", { enum: ["accepted", "skipped"] }).notNull(),
    reason: text("reason"),
    chatId: text("chat_id"),
    agentProfileId: text("agent_profile_id").references(() => agentProfile.id),
    messageId: text("message_id").references((): AnySQLiteColumn => message.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.ruleId, t.projectId],
      foreignColumns: [webhookRule.id, webhookRule.projectId],
    }),
    foreignKey({ columns: [t.chatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    uniqueIndex("webhook_trigger_event_unique").on(t.ruleId, t.mode, t.eventId),
    uniqueIndex("webhook_trigger_message_unique").on(t.messageId),
    uniqueIndex("webhook_trigger_source_unique").on(t.id, t.messageId, t.chatId),
    check("webhook_trigger_mode_check", sql`${t.mode} in ('live','trial')`),
    check(
      "webhook_trigger_decision_check",
      sql`(${t.decision}='accepted' and ${t.reason} is null and ${t.chatId} is not null and ${t.agentProfileId} is not null and ${t.messageId} is not null) or (${t.decision}='skipped' and ${t.reason} is not null and length(trim(${t.reason}))>0 and ${t.messageId} is null and ${t.chatId} is null and ${t.agentProfileId} is null)`,
    ),
    check("webhook_trigger_snapshot_check", sql`json_valid(${t.snapshot})`),
  ],
);

export const message = sqliteTable(
  "message",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chat.id),
    senderKind: text("sender_kind", {
      enum: [
        "human",
        "agent",
        "automation",
        "assistant_event",
        "assistant_work",
        "assistant_brain_wake",
        "delegation_event",
        "system_event",
      ],
    }).notNull(),
    senderId: text("sender_id").notNull(),
    body: text("body").notNull(),
    assistantEventId: text("assistant_event_id").references(
      (): AnySQLiteColumn => assistantEvent.id,
    ),
    assistantProposalId: text("assistant_proposal_id").references(
      (): AnySQLiteColumn => assistantProposal.id,
    ),
    automationTriggerId: text("automation_trigger_id").references(
      (): AnySQLiteColumn => webhookTrigger.id,
    ),
    taskId: text("task_id"),
    taskProjectId: text("task_project_id"),
    taskRecordSeq: integer("task_record_seq"),
    taskRecordKind: text("task_record_kind", { enum: ["start", "progress", "correction"] }),
    taskReferenceMessageId: text("task_reference_message_id"),
    taskAuthorRunId: text("task_author_run_id").references((): AnySQLiteColumn => agentRun.id),
    taskAssignmentRevision: integer("task_assignment_revision"),
    taskGovernanceRevision: integer("task_governance_revision"),
    taskStartRecipientId: text("task_start_recipient_id"),
    delegationId: text("delegation_id"),
    delegationPromptForChatId: text("delegation_prompt_for_chat_id").references(() => chat.id),
    systemEventId: text("system_event_id").references((): AnySQLiteColumn => systemCollabEvent.id),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    foreignKey({
      columns: [table.automationTriggerId, table.id, table.chatId],
      foreignColumns: [webhookTrigger.id, webhookTrigger.messageId, webhookTrigger.chatId],
    }),
    check(
      "message_sender_kind_check",
      sql`${table.senderKind} in ('human', 'agent', 'automation', 'assistant_event', 'assistant_work', 'assistant_brain_wake', 'delegation_event', 'system_event')`,
    ),
    check(
      "message_assistant_brain_wake_shape_check",
      sql`${table.senderKind} <> 'assistant_brain_wake' or (length(trim(${table.senderId})) between 1 and 100 and ${table.delegationId} is null and ${table.delegationPromptForChatId} is null)`,
    ),
    check(
      "message_automation_shape_check",
      sql`(${table.senderKind}='automation' and ${table.automationTriggerId} is not null and ${table.senderId}=${table.automationTriggerId} and ${table.taskId} is null) or (${table.senderKind}<>'automation' and ${table.automationTriggerId} is null)`,
    ),
    check(
      "message_assistant_source_check",
      sql`(${table.senderKind}='assistant_event' and ${table.assistantEventId}=${table.senderId} and ${table.assistantEventId} is not null and ${table.assistantProposalId} is null and ${table.taskId} is null) or (${table.senderKind}='assistant_work' and ${table.assistantProposalId}=${table.senderId} and ${table.assistantProposalId} is not null and ${table.assistantEventId} is null and ${table.taskId} is null) or (${table.senderKind} not in ('assistant_event','assistant_work') and ${table.assistantEventId} is null and ${table.assistantProposalId} is null)`,
    ),
    check(
      "message_system_event_source_check",
      sql`(${table.senderKind} = 'system_event' and ${table.systemEventId} = ${table.senderId} and ${table.systemEventId} is not null and ${table.assistantEventId} is null and ${table.assistantProposalId} is null) or (${table.senderKind} <> 'system_event' and ${table.systemEventId} is null)`,
    ),
    index("message_system_event_idx").on(table.systemEventId, table.createdAt),
    uniqueIndex("message_assistant_event_unique").on(table.assistantEventId),
    uniqueIndex("message_delegation_event_unique")
      .on(table.delegationId)
      .where(sql`${table.senderKind} = 'delegation_event'`),
    uniqueIndex("message_assistant_proposal_unique").on(table.assistantProposalId),
    uniqueIndex("message_assistant_brain_wake_unique")
      .on(table.chatId, table.senderId)
      .where(sql`${table.senderKind} = 'assistant_brain_wake'`),
    index("message_chat_created_at_idx").on(table.chatId, table.createdAt),
    uniqueIndex("message_id_chat_unique").on(table.id, table.chatId),
    index("message_delegation_prompt_idx").on(table.delegationPromptForChatId),
    foreignKey({
      columns: [table.taskId, table.taskProjectId],
      foreignColumns: [task.id, task.projectId],
    }),
    foreignKey({
      columns: [table.chatId, table.taskProjectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    foreignKey({
      columns: [table.taskReferenceMessageId, table.chatId],
      foreignColumns: [table.id, table.chatId],
    }),
    uniqueIndex("message_task_seq_unique").on(table.taskId, table.taskRecordSeq),
    check(
      "message_task_shape_check",
      sql`(
      (${table.taskId} is null and ${table.taskProjectId} is null and ${table.taskRecordSeq} is null
        and ${table.taskRecordKind} is null and ${table.taskReferenceMessageId} is null
        and ${table.taskAuthorRunId} is null and ${table.taskAssignmentRevision} is null
        and ${table.taskGovernanceRevision} is null and ${table.taskStartRecipientId} is null)
      or (${table.taskId} is not null and ${table.taskProjectId} is not null
        and ${table.taskRecordSeq} is not null and typeof(${table.taskRecordSeq})='integer'
        and ${table.taskRecordSeq} between 1 and 9007199254740991
        and ${table.taskRecordKind} is not null and ${table.taskRecordKind} in ('start','progress','correction')
        and length(trim(${table.body})) between 1 and 8000
        and ((${table.senderKind}='human' and ${table.taskAuthorRunId} is null)
          or (${table.senderKind}='agent' and ${table.taskAuthorRunId} is not null))
        and ((${table.taskRecordKind}='start' and ${table.senderKind}='human'
          and ${table.taskReferenceMessageId} is null
          and typeof(${table.taskAssignmentRevision})='integer' and ${table.taskAssignmentRevision} between 0 and 9007199254740991
          and typeof(${table.taskGovernanceRevision})='integer' and ${table.taskGovernanceRevision} between 0 and 9007199254740991
          and ${table.taskStartRecipientId} is not null and length(trim(${table.taskStartRecipientId}))>0)
        or (${table.taskRecordKind} in ('progress','correction') and ${table.taskAssignmentRevision} is null
          and ${table.taskGovernanceRevision} is null and ${table.taskStartRecipientId} is null)))
    )`,
    ),
  ],
);

export const chatThreadHandoff = sqliteTable(
  "chat_thread_handoff",
  {
    id: text("id").primaryKey(),
    threadChatId: text("thread_chat_id")
      .notNull()
      .references(() => chat.id),
    targetChatId: text("target_chat_id")
      .notNull()
      .references(() => chat.id),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id),
    requestId: text("request_id").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("thread_handoff_request_unique").on(table.threadChatId, table.requestId),
    index("thread_handoff_target_idx").on(table.targetChatId),
  ],
);

/**
 * 每个 (对话, 人类) 一行的已读游标：记住读到哪条消息。未读数由消息 rowid 与游标 rowid 比较得出，
 * 只存游标不存计数，天然吸收并发追加（照原 sprout 的读标记做法）。复合外键保证游标消息属于同一对话。
 */
export const chatReadMarker = sqliteTable(
  "chat_read_marker",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => chat.id),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    messageId: text("message_id").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.userId] }),
    foreignKey({
      columns: [table.messageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }),
  ],
);

/**
 * 消息内的 @mention 片段。偏移是半开区间 [start, end)，单位是 `message.body` 的字符下标；
 * 只存位置与成员身份，不复制正文，正文改写后由写入方负责重算。
 */
export const messageMention = sqliteTable(
  "message_mention",
  {
    chatId: text("chat_id").notNull(),
    messageId: text("message_id").notNull(),
    memberKind: text("member_kind", { enum: ["human", "agent"] }).notNull(),
    memberId: text("member_id").notNull(),
    start: integer("start").notNull(),
    end: integer("end").notNull(),
  },
  (table) => [
    // 复合外键让 mention 只能挂在同 chat 的 message 上，目标由 message 的
    // uniqueIndex("message_id_chat_unique") 提供；写法与 agent_run 的 assistant_message 一致。
    foreignKey({
      columns: [table.messageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }).onDelete("cascade"),
    uniqueIndex("message_mention_position_unique").on(table.chatId, table.messageId, table.start),
    index("message_mention_message_idx").on(table.chatId, table.messageId),
    check("message_mention_member_kind_check", sql`${table.memberKind} in ('human', 'agent')`),
    check("message_mention_member_id_check", sql`length(trim(${table.memberId})) > 0`),
    check(
      "message_mention_offsets_check",
      sql`typeof(${table.start}) = 'integer' and typeof(${table.end}) = 'integer'
      and ${table.start} >= 0 and ${table.end} > ${table.start}`,
    ),
  ],
);

export const messageSkill = sqliteTable(
  "message_skill",
  {
    chatId: text("chat_id").notNull(),
    messageId: text("message_id").notNull(),
    name: text("name").notNull(),
    start: integer("start").notNull(),
    end: integer("end").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.messageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }).onDelete("cascade"),
    uniqueIndex("message_skill_position_unique").on(table.chatId, table.messageId, table.start),
    check("message_skill_name_check", sql`length(trim(${table.name})) > 0`),
    check(
      "message_skill_offsets_check",
      sql`typeof(${table.start}) = 'integer' and typeof(${table.end}) = 'integer' and ${table.start} >= 0 and ${table.end} > ${table.start}`,
    ),
  ],
);

/**
 * 一条消息带的附件。字节落在 `<DATABASE_URL 同目录>/attachments/<id>`，这里只存元数据，
 * 磁盘文件名就是 id。`message_id` 非空：附件与消息在同一个事务里落库，没有「传了文件没发消息」的中间态。
 */
export const attachment = sqliteTable(
  "attachment",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id").notNull(),
    messageId: text("message_id").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    foreignKey({
      columns: [table.messageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }).onDelete("cascade"),
    index("attachment_message_idx").on(table.chatId, table.messageId),
    check("attachment_filename_check", sql`length(trim(${table.filename})) > 0`),
    check("attachment_mime_type_check", sql`length(trim(${table.mimeType})) > 0`),
    check(
      "attachment_byte_size_check",
      sql`typeof(${table.byteSize}) = 'integer' and ${table.byteSize} > 0`,
    ),
  ],
);

/** 正文里对附件的引用：与 message_mention / message_skill 同构，只存位置与附件 id。 */
export const messageAttachment = sqliteTable(
  "message_attachment",
  {
    chatId: text("chat_id").notNull(),
    messageId: text("message_id").notNull(),
    attachmentId: text("attachment_id").notNull(),
    start: integer("start").notNull(),
    end: integer("end").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.messageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.attachmentId],
      foreignColumns: [attachment.id],
    }).onDelete("cascade"),
    uniqueIndex("message_attachment_position_unique").on(
      table.chatId,
      table.messageId,
      table.start,
    ),
    index("message_attachment_message_idx").on(table.chatId, table.messageId),
    check(
      "message_attachment_offsets_check",
      sql`typeof(${table.start}) = 'integer' and typeof(${table.end}) = 'integer'
      and ${table.start} >= 0 and ${table.end} > ${table.start}`,
    ),
  ],
);

export const agentRun = sqliteTable(
  "agent_run",
  {
    id: text("id").primaryKey(),
    side: text("side", { enum: [AGENT_SIDE.working, AGENT_SIDE.chat] })
      .$type<AgentSide>()
      .notNull()
      .default(AGENT_SIDE.working),
    instanceId: text("instance_id")
      .notNull()
      .references(() => agentInstance.id),
    chatId: text("chat_id")
      .notNull()
      .references(() => chat.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    requestId: text("request_id").notNull(),
    status: text("status", { enum: AGENT_RUN_STATUSES }).notNull(),
    queuedAt: integer("queued_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    startedAt: integer("started_at", { mode: "timestamp" }),
    attentionPolicySnapshot: text("attention_policy_snapshot", {
      mode: "json",
    }).$type<RunAttentionSnapshot>(),
    attentionAt: integer("attention_at", { mode: "timestamp_ms" }),
    humanRequiredAt: integer("human_required_at", { mode: "timestamp_ms" }),
    humanNotifiedAt: integer("human_notified_at", { mode: "timestamp_ms" }),
    attentionMessageId: text("attention_message_id"),
    attentionNoticeNextAt: integer("attention_notice_next_at", { mode: "timestamp_ms" }),
    attentionNoticeAttempts: integer("attention_notice_attempts").notNull().default(0),
    settledAt: integer("settled_at", { mode: "timestamp" }),
    stopReason: text("stop_reason"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    sessionId: text("session_id").notNull(),
    configSnapshot: text("config_snapshot", { mode: "json" }).$type<RunConfigSnapshot>(),
    // 收尾时的工作记录：写入后不再变化，供消息底部回看这一轮做过什么。
    activity: text("activity", { mode: "json" }).$type<RunActivity>(),
    // 回复消息必须与 run 同属一个 chat（裁定 d9）。单列 message(id) 外键被这条复合外键覆盖，
    // 不再重复声明；目标由 message 上的 uniqueIndex("message_id_chat_unique") 提供。
    assistantMessageId: text("assistant_message_id"),
  },
  (table) => [
    foreignKey({
      columns: [table.assistantMessageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }),
    uniqueIndex("agent_run_one_active_instance")
      .on(table.instanceId)
      .where(sql`${table.status} in ('queued', 'running')`),
    index("agent_run_chat_queued_idx").on(table.chatId, table.queuedAt),
    uniqueIndex("agent_run_assistant_message_unique")
      .on(table.assistantMessageId)
      .where(sql`${table.assistantMessageId} is not null`),
    uniqueIndex("agent_run_id_project_unique").on(table.id, table.projectId),
    uniqueIndex("agent_run_bound_identity_unique").on(
      table.id,
      table.instanceId,
      table.projectId,
      table.chatId,
    ),
    check("agent_run_side_check", sql`"side" IN ('working', 'chat')`),
    check(
      "agent_run_status_check",
      sql`${table.status} in ('queued', 'running', 'completed', 'failed', 'aborted', 'interrupted')`,
    ),
    check(
      "agent_run_timestamps_check",
      sql`(
      (${table.status} = 'queued' and ${table.startedAt} is null and ${table.settledAt} is null)
      or (${table.status} = 'running' and ${table.startedAt} is not null and ${table.settledAt} is null)
      or (${table.status} in ('completed', 'failed', 'aborted', 'interrupted') and ${table.settledAt} is not null)
    )`,
    ),
    check(
      "agent_run_completed_check",
      sql`${table.status} != 'completed' or (
      ${table.assistantMessageId} is not null and ${table.configSnapshot} is not null
      and ${table.startedAt} is not null and ${table.stopReason} is not null and ${table.stopReason} = 'stop'
      and ${table.errorCode} is null and ${table.errorMessage} is null
    )`,
    ),
    check(
      "agent_run_failed_check",
      sql`${table.status} != 'failed' or (
      ${table.errorCode} is not null and ${table.errorMessage} is not null and ${table.errorMessage} != ''
    )`,
    ),
  ],
);

export const turnContext = sqliteTable(
  "turn_context",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => agentRun.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    instanceId: text("instance_id")
      .notNull()
      .references(() => agentInstance.id),
    serializedText: text("serialized_text").notNull(),
    contentHash: text("content_hash").notNull(),
    basisRevision: text("basis_revision").notNull(),
    capturedAt: integer("captured_at", { mode: "timestamp_ms" }).notNull(),
    record: text("record", { mode: "json" }).$type<TurnContextRecord>().notNull(),
    deliveryState: text("delivery_state", { enum: ["prepared", "submitted", "failed"] }).notNull(),
    submittedAt: integer("submitted_at", { mode: "timestamp_ms" }),
    failureCode: text("failure_code", {
      enum: ["serialization_failed", "persistence_failed", "submission_failed"],
    }),
  },
  (t) => [
    index("turn_context_project_idx").on(t.projectId),
    check(
      "turn_context_text_budget",
      sql`length(cast(${t.serializedText} as blob)) between 1 and 8192`,
    ),
    check(
      "turn_context_hash_check",
      sql`length(${t.contentHash}) = 64 and ${t.contentHash} not glob '*[^0-9a-f]*'`,
    ),
    check("turn_context_record_check", sql`json_valid(${t.record})`),
    check(
      "turn_context_delivery_check",
      sql`(${t.deliveryState} = 'prepared' and ${t.submittedAt} is null and ${t.failureCode} is null) or (${t.deliveryState} = 'submitted' and ${t.submittedAt} >= ${t.capturedAt} and ${t.failureCode} is null) or (${t.deliveryState} = 'failed' and ${t.submittedAt} is null and ${t.failureCode} is not null)`,
    ),
  ],
);

export const agentRunInput = sqliteTable(
  "agent_run_input",
  {
    runId: text("run_id")
      .notNull()
      .references(() => agentRun.id),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id),
    disposition: text("disposition", { enum: ["pending", "delivered", "cancelled"] })
      .notNull()
      .default("pending"),
    deliveredAt: integer("delivered_at", { mode: "timestamp" }),
    cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
    admittedAt: integer("admitted_at", { mode: "timestamp_ms" }),
    assistantContext: text("assistant_context", { mode: "json" }).$type<AssistantInputContext>(),
    assistantContextSubmittedAt: integer("assistant_context_submitted_at", {
      mode: "timestamp_ms",
    }),
    cancelReason: text("cancel_reason", {
      enum: [
        "membership_revoked",
        "human_stop",
        "group_dissolved",
        "task_context_changed",
        "automation_context_changed",
        "assistant_context_changed",
      ],
    }),
  },
  (table) => [
    // 联合主键让同一条消息可以扇出给多条 run；run_id 作为最左列继续服务按 run 的读取。
    primaryKey({ columns: [table.runId, table.messageId] }),
    index("agent_run_input_message_idx").on(table.messageId),
    index("agent_run_input_run_disposition_idx").on(table.runId, table.disposition),
    check(
      "agent_run_input_disposition_check",
      sql`(
      (${table.disposition} = 'pending' and ${table.deliveredAt} is null and ${table.cancelledAt} is null and ${table.cancelReason} is null)
      or (${table.disposition} = 'delivered' and ${table.deliveredAt} is not null and ${table.cancelledAt} is null and ${table.cancelReason} is null)
      or (${table.disposition} = 'cancelled' and ${table.deliveredAt} is null and ${table.cancelledAt} is not null and ${table.cancelReason} is not null)
    )`,
    ),
    check(
      "agent_run_input_cancel_reason_check",
      sql`${table.cancelReason} is null or ${table.cancelReason} in ('membership_revoked', 'human_stop', 'group_dissolved', 'task_context_changed', 'automation_context_changed', 'assistant_context_changed')`,
    ),
    check(
      "agent_run_input_admitted_at_check",
      sql`${table.admittedAt} is null or (typeof(${table.admittedAt})='integer' and ${table.admittedAt}>=0)`,
    ),
  ],
);

export const task = sqliteTable(
  "task",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    chatId: text("chat_id"),
    status: text("status", { enum: TASK_STATUSES }).notNull().default("proposed"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    constraints: text("constraints").notNull().default(""),
    completionRequirements: text("completion_requirements").notNull().default(""),
    revision: integer("revision").notNull().default(1),
    assignmentRevision: integer("assignment_revision").notNull().default(0),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.projectId, t.createdBy],
      foreignColumns: [project.id, project.createdBy],
    }),
    foreignKey({ columns: [t.chatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    uniqueIndex("task_id_project_unique").on(t.id, t.projectId),
    index("task_project_status_updated_idx").on(t.projectId, t.status, t.updatedAt, t.id),
    index("task_chat_status_idx").on(t.chatId, t.status, t.id),
    check("task_status_check", sql`${t.status} in ('proposed','assigned','finished','canceled')`),
    check(
      "task_assignment_check",
      sql`(${t.status}='proposed' and ${t.chatId} is null) or (${t.status} in ('assigned','finished') and ${t.chatId} is not null) or ${t.status}='canceled'`,
    ),
    check("task_title_check", sql`length(trim(${t.title})) between 1 and 120`),
    check("task_description_check", sql`length(${t.description})<=8000`),
    check("task_constraints_check", sql`length(${t.constraints})<=8000`),
    check("task_requirements_check", sql`length(${t.completionRequirements})<=8000`),
    check(
      "task_revision_check",
      sql`typeof(${t.revision})='integer' and ${t.revision} between 1 and 9007199254740991`,
    ),
    check(
      "task_assignment_revision_check",
      sql`typeof(${t.assignmentRevision})='integer' and ${t.assignmentRevision} between 0 and 9007199254740991`,
    ),
    check(
      "task_timestamps_check",
      sql`typeof(${t.createdAt})='integer' and ${t.createdAt}>=0 and typeof(${t.updatedAt})='integer' and ${t.updatedAt}>=${t.createdAt}`,
    ),
  ],
);

export const taskChecklistItem = sqliteTable(
  "task_checklist_item",
  {
    id: text("id").primaryKey().notNull(),
    taskId: text("task_id")
      .notNull()
      .references(() => task.id),
    position: integer("position").notNull(),
    body: text("body").notNull(),
    checked: integer("checked", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    removedAt: integer("removed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("task_checklist_position_unique").on(t.taskId, t.position),
    uniqueIndex("task_checklist_task_id_unique").on(t.taskId, t.id),
    check(
      "task_checklist_position_check",
      sql`typeof(${t.position})='integer' and ${t.position} between 1 and 9007199254740991`,
    ),
    check("task_checklist_body_check", sql`length(trim(${t.body})) between 1 and 1000`),
    check("task_checklist_checked_check", sql`${t.checked} in (0,1)`),
    check(
      "task_checklist_timestamps_check",
      sql`typeof(${t.createdAt})='integer' and ${t.createdAt}>=0 and typeof(${t.updatedAt})='integer' and ${t.updatedAt}>=${t.createdAt} and (${t.removedAt} is null or (typeof(${t.removedAt})='integer' and ${t.removedAt}>=${t.createdAt}))`,
    ),
  ],
);

export const taskEvent = sqliteTable(
  "task_event",
  {
    id: text("id").primaryKey().notNull(),
    taskId: text("task_id").notNull(),
    projectId: text("project_id").notNull(),
    seq: integer("seq").notNull(),
    action: text("action", { enum: TASK_ACTIONS }).notNull(),
    actorKind: text("actor_kind", { enum: ["human", "agent"] }).notNull(),
    actorId: text("actor_id").notNull(),
    actorRunId: text("actor_run_id").references(() => agentRun.id),
    fromStatus: text("from_status", { enum: TASK_STATUSES }),
    toStatus: text("to_status", { enum: TASK_STATUSES }).notNull(),
    fromChatId: text("from_chat_id"),
    toChatId: text("to_chat_id"),
    recordSeqAtEvent: integer("record_seq_at_event"),
    checklistItemId: text("checklist_item_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.taskId, t.projectId], foreignColumns: [task.id, task.projectId] }),
    foreignKey({ columns: [t.fromChatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    foreignKey({ columns: [t.toChatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    foreignKey({
      columns: [t.taskId, t.recordSeqAtEvent],
      foreignColumns: [message.taskId, message.taskRecordSeq],
    }),
    foreignKey({
      columns: [t.taskId, t.checklistItemId],
      foreignColumns: [taskChecklistItem.taskId, taskChecklistItem.id],
    }),
    uniqueIndex("task_event_task_seq_unique").on(t.taskId, t.seq),
    check(
      "task_event_seq_check",
      sql`typeof(${t.seq})='integer' and ${t.seq} between 1 and 9007199254740991`,
    ),
    check(
      "task_event_action_check",
      sql`${t.action} in (${sql.join(
        TASK_ACTIONS.map((a) => sql.raw(`'${a}'`)),
        sql`, `,
      )})`,
    ),
    check(
      "task_event_actor_check",
      sql`${t.actorKind} in ('human','agent') and length(trim(${t.actorId}))>0 and ((${t.actorKind}='human' and ${t.actorRunId} is null) or (${t.actorKind}='agent' and ${t.actorRunId} is not null))`,
    ),
    check(
      "task_event_status_check",
      sql`(${t.fromStatus} is null or ${t.fromStatus} in ('proposed','assigned','finished','canceled')) and ${t.toStatus} in ('proposed','assigned','finished','canceled')`,
    ),
    check(
      "task_event_record_seq_check",
      sql`${t.recordSeqAtEvent} is null or (typeof(${t.recordSeqAtEvent})='integer' and ${t.recordSeqAtEvent} between 1 and 9007199254740991)`,
    ),
    check(
      "task_event_create_check",
      sql`(${t.action}='create' and ${t.fromStatus} is null and ${t.fromChatId} is null and ${t.toStatus}='proposed') or (${t.action}<>'create' and ${t.fromStatus} is not null)`,
    ),
    check(
      "task_event_checklist_check",
      sql`(${t.action} in ('checklist_add','checklist_update','checklist_remove') and ${t.checklistItemId} is not null) or (${t.action} not in ('checklist_add','checklist_update','checklist_remove') and ${t.checklistItemId} is null)`,
    ),
    check(
      "task_event_created_at_check",
      sql`typeof(${t.createdAt})='integer' and ${t.createdAt}>=0`,
    ),
  ],
);

export const diagnosticEvent = sqliteTable(
  "diagnostic_event",
  {
    id: text("id").primaryKey(),
    at: integer("at", { mode: "timestamp" }).notNull(),
    level: text("level", { enum: DIAGNOSTIC_LEVELS }).notNull(),
    event: text("event").notNull(),
    requestId: text("request_id").notNull(),
    projectId: text("project_id").references(() => project.id),
    chatId: text("chat_id"),
    instanceId: text("instance_id"),
    runId: text("run_id"),
    executionId: text("execution_id"),
    message: text("message").notNull(),
    data: text("data"),
  },
  (table) => [
    check(
      "diagnostic_event_level_check",
      sql`${table.level} in (${sql.join(
        DIAGNOSTIC_LEVELS.map((level) => sql.raw(`'${level}'`)),
        sql`, `,
      )})`,
    ),
    index("diagnostic_event_at_idx").on(table.at),
    index("diagnostic_event_request_id_idx").on(table.requestId),
    index("diagnostic_event_project_id_idx").on(table.projectId),
  ],
);

export const runtimeBoot = sqliteTable(
  "runtime_boot",
  {
    id: text("id").primaryKey(),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    stoppedAt: integer("stopped_at", { mode: "timestamp" }),
    phase: text("phase", {
      enum: ["starting", "ready", "stopping", "stopped", "interrupted"],
    }).notNull(),
    pid: integer("pid").notNull(),
    appVersion: text("app_version").notNull(),
  },
  (table) => [
    check(
      "runtime_boot_phase_check",
      sql`${table.phase} in ('starting', 'ready', 'stopping', 'stopped', 'interrupted')`,
    ),
  ],
);

export const repoCheckout = sqliteTable(
  "repo_checkout",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    path: text("path").notNull(),
    sourceKind: text("source_kind", { enum: ["managed_clone", "bound_copy"] }).notNull(),
    source: text("source").notNull(),
    ref: text("ref").notNull(),
    commit: text("commit").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }).notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    status: text("status", { enum: ["preparing", "ready"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("repo_checkout_project_unique").on(table.projectId),
    check("repo_checkout_status_check", sql`${table.status} in ('preparing', 'ready')`),
    check(
      "repo_checkout_ready_check",
      sql`${table.status} != 'ready' or (
      ${table.path} != '' and ${table.commit} != '' and ${table.ref} != '' and ${table.source} != ''
    )`,
    ),
  ],
);

export const repoProvenance = sqliteTable(
  "repo_provenance",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .unique()
      .references(() => agentRun.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    checkoutId: text("checkout_id")
      .notNull()
      .references(() => repoCheckout.id),
    path: text("path").notNull(),
    source: text("source").notNull(),
    sourceKind: text("source_kind", { enum: ["managed_clone", "bound_copy"] }).notNull(),
    ref: text("ref").notNull(),
    commit: text("commit").notNull(),
    fresh: integer("fresh", { mode: "boolean" }).notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp" }),
  },
  (table) => [
    index("repo_provenance_project_idx").on(table.projectId),
    check("repo_provenance_fresh_check", sql`${table.fresh} in (0, 1)`),
    check("repo_provenance_commit_check", sql`${table.commit} != ''`),
  ],
);

export const machine = sqliteTable(
  "machine",
  {
    id: text("id").primaryKey().notNull(),
    name: text("name").notNull(),
    rootDirectory: text("root_directory"),
    rootRevision: integer("root_revision").notNull().default(1),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("machine_id_owner_unique").on(t.id, t.createdBy),
    check("machine_name_check", sql`length(trim(${t.name})) between 1 and 80`),
    check(
      "machine_root_directory_check",
      sql`${t.rootDirectory} is null or (length(${t.rootDirectory}) between 1 and 4096 and substr(${t.rootDirectory}, 1, 1) = '/' and instr(${t.rootDirectory}, char(0)) = 0)`,
    ),
    check(
      "machine_root_revision_check",
      sql`typeof(${t.rootRevision}) = 'integer' and ${t.rootRevision} between 1 and 9007199254740991`,
    ),
  ],
);

export const environmentHost = sqliteTable(
  "environment_host",
  {
    id: text("id").primaryKey().notNull(),
    scope: text("scope", { enum: ["local", "worker"] }).notNull(),
    machineId: text("machine_id").references(() => machine.id),
    identityKey: text("identity_key").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("environment_host_id_scope_unique").on(t.id, t.scope),
    uniqueIndex("environment_host_machine_unique").on(t.machineId),
    uniqueIndex("environment_host_identity_unique").on(t.identityKey),
    uniqueIndex("environment_host_one_local")
      .on(t.scope)
      .where(sql`${t.scope} = 'local'`),
    check(
      "environment_host_scope_check",
      sql`(${t.scope} = 'local' AND ${t.machineId} IS NULL) OR (${t.scope} = 'worker' AND ${t.machineId} IS NOT NULL)`,
    ),
    check("environment_host_identity_check", sql`length(trim(${t.identityKey})) > 0`),
  ],
);

export const environment = sqliteTable(
  "environment",
  {
    id: text("id").primaryKey().notNull(),
    kind: text("kind", { enum: ENVIRONMENT_KINDS }).notNull(),
    hostId: text("host_id").notNull(),
    hostScope: text("host_scope", { enum: ["local", "worker"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("environment_id_kind_unique").on(t.id, t.kind),
    uniqueIndex("environment_id_host_unique").on(t.id, t.hostId),
    foreignKey({
      columns: [t.hostId, t.hostScope],
      foreignColumns: [environmentHost.id, environmentHost.scope],
    }),
    check(
      "environment_kind_host_check",
      sql`(${t.kind} = 'remote_machine' AND ${t.hostScope} = 'worker') OR (${t.kind} IN ('localmachine', 'worktree') AND ${t.hostScope} = 'local') OR (${t.kind} = 'container')`,
    ),
  ],
);

export const projectEnvironment = sqliteTable(
  "project_environment",
  {
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    kind: text("kind", { enum: ENVIRONMENT_KINDS }).notNull(),
    activeKind: text("active_kind", { enum: ENVIRONMENT_KINDS }),
    slotKey: text("slot_key").notNull(),
    createdBy: text("created_by").notNull(),
    description: text("description").notNull().default(""),
    revision: integer("revision").notNull(),
    config: text("config", { mode: "json" }).$type<Record<string, unknown>>().notNull().default({}),
    attachedAt: integer("attached_at", { mode: "timestamp_ms" }).notNull(),
    retiredAt: integer("retired_at", { mode: "timestamp_ms" }),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.environmentId] }),
    uniqueIndex("project_environment_environment_unique").on(t.environmentId),
    uniqueIndex("project_environment_project_slot_unique")
      .on(t.projectId, t.slotKey)
      .where(sql`${t.retiredAt} IS NULL`),
    foreignKey({
      columns: [t.projectId, t.createdBy],
      foreignColumns: [project.id, project.createdBy],
    }),
    foreignKey({
      columns: [t.environmentId, t.kind],
      foreignColumns: [environment.id, environment.kind],
    }),
    foreignKey({
      columns: [t.projectId, t.activeKind],
      foreignColumns: [projectProfile.projectId, projectProfile.environmentKind],
    }),
    check("project_environment_slot_check", sql`length(trim(${t.slotKey})) > 0`),
    check(
      "project_environment_revision_check",
      sql`typeof(${t.revision}) = 'integer' AND ${t.revision} BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "project_environment_active_check",
      sql`(${t.retiredAt} IS NULL AND ${t.activeKind} IS NOT NULL AND ${t.activeKind} = ${t.kind}) OR (${t.retiredAt} IS NOT NULL AND ${t.activeKind} IS NULL)`,
    ),
  ],
);

export const environmentBoundary = sqliteTable(
  "environment_boundary",
  {
    environmentId: text("environment_id").primaryKey().notNull(),
    hostId: text("host_id").notNull(),
    boundaryKey: text("boundary_key").notNull(),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("environment_boundary_host_key_unique").on(t.hostId, t.boundaryKey),
    foreignKey({
      columns: [t.environmentId, t.hostId],
      foreignColumns: [environment.id, environment.hostId],
    }),
    check("environment_boundary_key_check", sql`length(trim(${t.boundaryKey})) > 0`),
  ],
);

export const environmentResource = sqliteTable(
  "environment_resource",
  {
    environmentId: text("environment_id").notNull(),
    incarnation: integer("incarnation").notNull(),
    state: text("state", {
      enum: ["creating", "ready", "retained", "lost", "destroyed"],
    }).notNull(),
    providerRef: text("provider_ref", { mode: "json" }).$type<Record<string, unknown>>(),
    settingsSnapshot: text("settings_snapshot", { mode: "json" }).$type<Record<string, unknown>>(),
    profileRevision: integer("profile_revision").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.environmentId, t.incarnation] }),
    uniqueIndex("environment_resource_live_unique")
      .on(t.environmentId)
      .where(sql`${t.state} IN ('creating', 'ready', 'retained')`),
    foreignKey({ columns: [t.environmentId], foreignColumns: [environment.id] }),
    check(
      "environment_resource_incarnation_check",
      sql`typeof(${t.incarnation}) = 'integer' AND ${t.incarnation} >= 1`,
    ),
    check(
      "environment_resource_profile_revision_check",
      sql`typeof(${t.profileRevision}) = 'integer' AND ${t.profileRevision} >= 1`,
    ),
  ],
);

export const machineCredential = sqliteTable(
  "machine_credential",
  {
    machineId: text("machine_id")
      .primaryKey()
      .notNull()
      .references(() => machine.id),
    ticketHash: text("ticket_hash").notNull(),
    ticketExpiresAt: integer("ticket_expires_at", { mode: "timestamp_ms" }).notNull(),
    secretHash: text("secret_hash"),
    activatedAt: integer("activated_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("machine_ticket_hash_unique").on(t.ticketHash),
    uniqueIndex("machine_secret_hash_unique").on(t.secretHash),
    check(
      "machine_ticket_hash_check",
      sql`length(${t.ticketHash}) = 64 and ${t.ticketHash} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "machine_secret_hash_check",
      sql`${t.secretHash} is null or (length(${t.secretHash}) = 64 and ${t.secretHash} not glob '*[^0-9a-f]*')`,
    ),
    check(
      "machine_activation_check",
      sql`(${t.secretHash} is null and ${t.activatedAt} is null) or (${t.secretHash} is not null and ${t.activatedAt} is not null)`,
    ),
  ],
);

export const machineConnectionCounter = sqliteTable(
  "machine_connection_counter",
  {
    machineId: text("machine_id")
      .primaryKey()
      .notNull()
      .references(() => machine.id),
    highWater: integer("high_water").notNull().default(0),
  },
  (t) => [
    check(
      "machine_high_water_check",
      sql`typeof(${t.highWater}) = 'integer' and ${t.highWater} between 0 and 9007199254740991`,
    ),
  ],
);

export const machineConnection = sqliteTable(
  "machine_connection",
  {
    machineId: text("machine_id")
      .notNull()
      .references(() => machine.id),
    generation: integer("generation").notNull(),
    attemptId: text("attempt_id").notNull(),
    bootId: text("boot_id")
      .notNull()
      .references(() => runtimeBoot.id),
    status: text("status", { enum: ["open", "closed"] }).notNull(),
    openedAt: integer("opened_at", { mode: "timestamp_ms" }).notNull(),
    lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }).notNull(),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    seq: integer("seq").notNull().default(0),
    capability: text("capability", { mode: "json" }).$type<CapabilitySnapshot>(),
    lastPayloadHash: text("last_payload_hash"),
  },
  (t) => [
    primaryKey({ columns: [t.machineId, t.generation] }),
    uniqueIndex("machine_connection_attempt_unique").on(t.machineId, t.attemptId),
    uniqueIndex("machine_connection_mcp_session_unique").on(
      t.machineId,
      t.generation,
      t.bootId,
      t.attemptId,
    ),
    check(
      "machine_generation_check",
      sql`typeof(${t.generation}) = 'integer' and ${t.generation} between 1 and 9007199254740991`,
    ),
    check(
      "machine_seq_check",
      sql`typeof(${t.seq}) = 'integer' and ${t.seq} between 0 and 9007199254740991`,
    ),
    check("machine_attempt_check", sql`length(${t.attemptId}) > 0`),
    check(
      "machine_connection_status_check",
      sql`(${t.status} = 'open' and ${t.closedAt} is null) or (${t.status} = 'closed' and ${t.closedAt} is not null)`,
    ),
    check(
      "machine_connection_payload_check",
      sql`(${t.seq} = 0 and ${t.capability} is null and ${t.lastPayloadHash} is null) or (${t.seq} > 0 and ${t.capability} is not null and ${t.lastPayloadHash} is not null and length(${t.lastPayloadHash}) = 64 and ${t.lastPayloadHash} not glob '*[^0-9a-f]*')`,
    ),
    check(
      "machine_capability_json_check",
      sql`case when ${t.capability} is null then 1 when json_valid(${t.capability}) then json_type(${t.capability}) = 'object' else 0 end`,
    ),
  ],
);

export const projectMachine = sqliteTable(
  "project_machine",
  {
    projectId: text("project_id").notNull(),
    machineId: text("machine_id").notNull(),
    createdBy: text("created_by").notNull(),
    description: text("description").notNull().default(""),
    revision: integer("revision").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.machineId] }),
    foreignKey({
      columns: [t.projectId, t.createdBy],
      foreignColumns: [project.id, project.createdBy],
    }),
    foreignKey({
      columns: [t.machineId, t.createdBy],
      foreignColumns: [machine.id, machine.createdBy],
    }),
    check(
      "project_machine_revision_check",
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} between 1 and 9007199254740991`,
    ),
    check("project_machine_description_check", sql`length(${t.description}) <= 500`),
  ],
);

export const directoryObservation = sqliteTable(
  "directory_observation",
  {
    machineId: text("machine_id").notNull(),
    generation: integer("generation").notNull(),
    projectId: text("project_id").notNull(),
    revision: integer("revision").notNull(),
    seq: integer("seq").notNull(),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
    kind: text("kind", { enum: ["accessible", "unavailable"] }).notNull(),
    realPath: text("real_path"),
    reason: text("reason", { enum: ["missing", "not_directory", "denied", "io_error"] }),
  },
  (t) => [
    primaryKey({ columns: [t.machineId, t.generation, t.projectId, t.revision] }),
    foreignKey({
      columns: [t.machineId, t.generation],
      foreignColumns: [machineConnection.machineId, machineConnection.generation],
    }),
    foreignKey({
      columns: [t.projectId, t.machineId],
      foreignColumns: [projectMachine.projectId, projectMachine.machineId],
    }),
    check(
      "directory_observation_revision_check",
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} between 1 and 9007199254740991`,
    ),
    check(
      "directory_observation_seq_check",
      sql`typeof(${t.seq}) = 'integer' and ${t.seq} between 1 and 9007199254740991`,
    ),
    check(
      "directory_observation_result_check",
      sql`(${t.kind} = 'accessible' and ${t.realPath} is not null and ${t.reason} is null and length(${t.realPath}) between 1 and 4096 and substr(${t.realPath}, 1, 1) = '/' and instr(${t.realPath}, char(0)) = 0) or (${t.kind} = 'unavailable' and ${t.realPath} is null and ${t.reason} is not null and ${t.reason} in ('missing', 'not_directory', 'denied', 'io_error'))`,
    ),
  ],
);

export const environmentLease = sqliteTable(
  "environment_lease",
  {
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    incarnation: integer("incarnation").notNull().default(1),
    generation: integer("generation").notNull(),
    state: text("state", { enum: ["free", "held", "fencing"] }).notNull(),
    holderInstanceId: text("holder_instance_id"),
    ownerKind: text("owner_kind", { enum: ["instance", "crew"] }),
    holderCrewChatId: text("holder_crew_chat_id"),
    changedAt: integer("changed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    check(
      "environment_lease_check_1",
      sql`typeof(generation)='integer' AND generation BETWEEN 0 AND 9007199254740991`,
    ),
    check("environment_lease_check_2", sql`state IN ('free','held','fencing')`),
    check("environment_lease_check_3", sql`typeof(changed_at)='integer' AND changed_at>=0`),
    check(
      "environment_lease_incarnation_check",
      sql`typeof(incarnation)='integer' AND incarnation >= 1`,
    ),
    primaryKey({ columns: [t.projectId, t.environmentId] }),
    foreignKey({
      columns: [t.projectId, t.environmentId],
      foreignColumns: [projectEnvironment.projectId, projectEnvironment.environmentId],
    }),
    foreignKey({
      columns: [t.holderInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    check(
      "environment_lease_check_7",
      sql`(state='free' AND holder_instance_id IS NULL AND owner_kind IS NULL AND holder_crew_chat_id IS NULL) OR
        (state IN ('held','fencing') AND owner_kind IS NOT NULL AND ((owner_kind='instance' AND holder_instance_id IS NOT NULL AND holder_crew_chat_id IS NULL) OR (owner_kind='crew' AND holder_instance_id IS NULL AND holder_crew_chat_id IS NOT NULL)))`,
    ),
    check("environment_lease_check_8", sql`state='free' OR generation>0`),
    foreignKey({
      columns: [t.holderCrewChatId, t.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
  ],
);

export const leaseAuthorization = sqliteTable(
  "lease_authorization",
  {
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    generation: integer("generation").notNull(),
    holderInstanceId: text("holder_instance_id"),
    ownerKind: text("owner_kind", { enum: ["instance", "crew"] }),
    ownerCrewChatId: text("owner_crew_chat_id"),
    // `escrowed` 是「挂靠中」的授权态:租约仍被占用,但发起者已交出操作权。它不是 revoked
    // （记录未终结，仍占着 lease_one_live_authorization 的活跃位），也不是 active（没有操作权）。
    state: text("state", {
      enum: ["free", "active", "draining", "escrowed", "revoked"],
    }).notNull(),
    issuedAt: integer("issued_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    /** 授权因何而建立：`escrow` 建立挂靠态，`claim` 是领取者取得的新授权，`escrow_cancel` 是撤销挂靠后回到发起者。 */
    reason: text("reason", {
      enum: [
        "initial",
        "acquire",
        "release",
        "handoff",
        "reclaim",
        "escrow",
        "claim",
        "escrow_cancel",
        "grant",
        "revoke_grant",
      ],
    }).notNull(),
  },
  (t) => [
    check(
      "lease_authorization_check_1",
      sql`typeof(generation)='integer' AND generation BETWEEN 0 AND 9007199254740991`,
    ),
    check(
      "lease_authorization_check_2",
      sql`state IN ('free','active','draining','escrowed','revoked')`,
    ),
    check("lease_authorization_check_3", sql`typeof(issued_at)='integer' AND issued_at>=0`),
    check(
      "lease_authorization_check_4",
      sql`reason IN ('initial','acquire','release','handoff','reclaim','escrow','claim','escrow_cancel','grant','revoke_grant')`,
    ),
    primaryKey({ columns: [t.projectId, t.environmentId, t.generation] }),
    uniqueIndex(
      "lease_authorization_project_id_environment_id_generation_holder_instance_id_unique",
    ).on(t.projectId, t.environmentId, t.generation, t.holderInstanceId),
    foreignKey({
      columns: [t.projectId, t.environmentId],
      foreignColumns: [environmentLease.projectId, environmentLease.environmentId],
    }),
    foreignKey({
      columns: [t.holderInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    check(
      "lease_authorization_check_9",
      sql`(state='free' AND holder_instance_id IS NULL AND revoked_at IS NULL) OR
        (state IN ('active','draining','escrowed') AND holder_instance_id IS NOT NULL AND revoked_at IS NULL) OR
        (state='revoked' AND revoked_at IS NOT NULL AND typeof(revoked_at)='integer' AND revoked_at>=issued_at)`,
    ),
    check("lease_authorization_check_10", sql`generation>0 OR holder_instance_id IS NULL`),
    check(
      "lease_authorization_owner_check",
      sql`(owner_kind IS NULL AND owner_crew_chat_id IS NULL AND holder_instance_id IS NULL) OR (owner_kind IS NOT NULL AND owner_kind='instance' AND owner_crew_chat_id IS NULL AND holder_instance_id IS NOT NULL) OR (owner_kind IS NOT NULL AND owner_kind='crew' AND owner_crew_chat_id IS NOT NULL AND holder_instance_id IS NOT NULL)`,
    ),
    foreignKey({
      columns: [t.ownerCrewChatId, t.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    // 挂靠中仍是「这一代唯一的活跃授权」：唯一约束的语义不变，只是多了一个活跃授权态。
    uniqueIndex("lease_one_live_authorization")
      .on(t.projectId, t.environmentId)
      .where(sql`state IN ('free','active','draining','escrowed')`),
  ],
);

export const leaseMutation = sqliteTable(
  "lease_mutation",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    actorKind: text("actor_kind", { enum: ["agent", "human"] }).notNull(),
    actorId: text("actor_id").notNull(),
    requestId: text("request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    action: text("action", {
      enum: ["acquire", "release", "handoff", "reclaim", "grant", "revoke_grant"],
    }).notNull(),
    expectedGeneration: integer("expected_generation").notNull(),
    targetInstanceId: text("target_instance_id"),
    resourceRequestId: text("resource_request_id").references(
      (): AnySQLiteColumn => crewResourceRequest.id,
    ),
    targetRunId: text("target_run_id").references(() => agentRun.id),
    targetAttempt: integer("target_attempt"),
    crewEpoch: integer("crew_epoch"),
    state: text("state", { enum: ["pending", "completed"] }).notNull(),
    completedGeneration: integer("completed_generation"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("lease_mutation_check_1", sql`actor_kind IN ('agent','human')`),
    check(
      "lease_mutation_check_2",
      sql`length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "lease_mutation_check_3",
      sql`action IN ('acquire','release','handoff','reclaim','grant','revoke_grant')`,
    ),
    check(
      "lease_mutation_check_4",
      sql`typeof(expected_generation)='integer' AND expected_generation BETWEEN 0 AND 9007199254740991`,
    ),
    check("lease_mutation_check_5", sql`state IN ('pending','completed')`),
    check("lease_mutation_check_6", sql`typeof(created_at)='integer' AND created_at>=0`),
    uniqueIndex("lease_mutation_actor_kind_actor_id_request_id_unique").on(
      t.actorKind,
      t.actorId,
      t.requestId,
    ),
    foreignKey({
      columns: [t.projectId, t.environmentId],
      foreignColumns: [environmentLease.projectId, environmentLease.environmentId],
    }),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.expectedGeneration],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
      ],
    }),
    foreignKey({
      columns: [t.targetInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.completedGeneration],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
      ],
    }),
    check(
      "lease_mutation_check_12",
      sql`(action IN ('handoff','grant') AND target_instance_id IS NOT NULL) OR (action NOT IN ('handoff','grant') AND target_instance_id IS NULL)`,
    ),
    check(
      "lease_mutation_check_13",
      sql`(actor_kind='agent' AND action IN ('acquire','release','handoff','grant','revoke_grant')) OR (actor_kind='human' AND action='reclaim')`,
    ),
    check(
      "lease_mutation_check_14",
      sql`(state='pending' AND action!='acquire' AND completed_at IS NULL AND completed_generation IS NULL) OR
        (state='completed' AND completed_at IS NOT NULL AND typeof(completed_at)='integer' AND completed_at>=created_at
          AND completed_generation IS NOT NULL AND typeof(completed_generation)='integer'
          AND completed_generation BETWEEN expected_generation AND 9007199254740991)`,
    ),
    check(
      "lease_mutation_check_15",
      sql`state='pending' OR completed_generation=expected_generation+1 OR
        (action='acquire' AND completed_generation=expected_generation)`,
    ),
    uniqueIndex("lease_one_pending_mutation")
      .on(t.projectId, t.environmentId)
      .where(sql`state='pending'`),
  ],
);

export const projectMachineMembership = sqliteTable(
  "project_machine_membership",
  {
    projectId: text("project_id").notNull(),
    machineId: text("machine_id").notNull(),
    /** 一段加入生命周期一行；rejoin 只新建 epoch+1，不删除历史行。 */
    epoch: integer("epoch").notNull(),
    state: text("state", { enum: MEMBERSHIP_STATES }).notNull(),
    joinedAt: integer("joined_at", { mode: "timestamp_ms" }).notNull(),
    requestedBy: text("requested_by"),
    requestId: text("request_id"),
    payloadHash: text("payload_hash"),
    requestedAt: integer("requested_at", { mode: "timestamp_ms" }),
    removalMutationId: text("removal_mutation_id"),
    removedAt: integer("removed_at", { mode: "timestamp_ms" }),
    revokedGeneration: integer("revoked_generation"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.machineId, t.epoch] }),
    foreignKey({
      columns: [t.projectId, t.machineId],
      foreignColumns: [projectMachine.projectId, projectMachine.machineId],
    }),
    foreignKey({ columns: [t.removalMutationId], foreignColumns: [leaseMutation.id] }),
    check(
      "project_machine_membership_check_1",
      sql`typeof(${t.epoch})='integer' AND ${t.epoch} BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "project_machine_membership_check_2",
      sql`${t.state} IN ('active','detaching','removed')`,
    ),
    check(
      "project_machine_membership_check_3",
      sql`typeof(${t.joinedAt})='integer' AND ${t.joinedAt}>=0`,
    ),
    check(
      "project_machine_membership_check_4",
      sql`${t.requestedAt} IS NULL OR (typeof(${t.requestedAt})='integer' AND ${t.requestedAt}>=${t.joinedAt})`,
    ),
    check(
      "project_machine_membership_check_5",
      sql`${t.removedAt} IS NULL OR (typeof(${t.removedAt})='integer' AND ${t.removedAt}>=0 AND ${t.requestedAt} IS NOT NULL AND ${t.removedAt}>=${t.requestedAt})`,
    ),
    check(
      "project_machine_membership_check_6",
      sql`${t.payloadHash} IS NULL OR (length(${t.payloadHash})=64 AND ${t.payloadHash} NOT GLOB '*[^0-9a-f]*')`,
    ),
    check(
      "project_machine_membership_check_7",
      sql`${t.revokedGeneration} IS NULL OR (typeof(${t.revokedGeneration})='integer' AND ${t.revokedGeneration} BETWEEN 0 AND 9007199254740991)`,
    ),
    // 可空参与项逐个显式判定，不让 NULL 让整条 CHECK 恒真。
    check(
      "project_machine_membership_check_8",
      sql`(${t.state}='active' AND ${t.requestedBy} IS NULL AND ${t.requestId} IS NULL AND ${t.payloadHash} IS NULL AND ${t.requestedAt} IS NULL AND ${t.removalMutationId} IS NULL AND ${t.removedAt} IS NULL AND ${t.revokedGeneration} IS NULL) OR
        (${t.state}='detaching' AND ${t.requestedBy} IS NOT NULL AND ${t.requestId} IS NOT NULL AND ${t.payloadHash} IS NOT NULL AND ${t.requestedAt} IS NOT NULL AND ${t.removalMutationId} IS NOT NULL AND ${t.removedAt} IS NULL AND ${t.revokedGeneration} IS NULL) OR
        (${t.state}='removed' AND ${t.requestedBy} IS NOT NULL AND ${t.requestId} IS NOT NULL AND ${t.payloadHash} IS NOT NULL AND ${t.requestedAt} IS NOT NULL AND ${t.removedAt} IS NOT NULL AND ${t.revokedGeneration} IS NOT NULL)`,
    ),
    uniqueIndex("project_machine_membership_one_live_epoch")
      .on(t.projectId, t.machineId)
      .where(sql`state IN ('active','detaching')`),
    uniqueIndex("project_machine_membership_actor_request_unique")
      .on(t.requestedBy, t.requestId)
      .where(sql`request_id IS NOT NULL`),
  ],
);

export const runResourceNotice = sqliteTable(
  "run_resource_notice",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    machineId: text("machine_id").notNull(),
    runId: text("run_id").notNull(),
    instanceId: text("instance_id").notNull(),
    chatId: text("chat_id").notNull(),
    kind: text("kind", { enum: RUN_RESOURCE_NOTICE_KINDS }).notNull(),
    /** 前三者用原 lease mutation id；machine_removed 用 membership:<project>:<machine>:<epoch>。 */
    causeId: text("cause_id").notNull(),
    payloadJson: text("payload_json", { mode: "json" }).$type<RunResourceNoticePayload>().notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    foreignKey({
      columns: [t.projectId, t.machineId],
      foreignColumns: [projectMachine.projectId, projectMachine.machineId],
    }),
    foreignKey({
      columns: [t.runId, t.instanceId, t.projectId, t.chatId],
      foreignColumns: [agentRun.id, agentRun.instanceId, agentRun.projectId, agentRun.chatId],
    }),
    check(
      "run_resource_notice_check_1",
      sql`${t.kind} IN ('lease_handed_off','lease_released','lease_reclaimed','machine_removed')`,
    ),
    check(
      "run_resource_notice_check_2",
      sql`CASE WHEN json_valid(${t.payloadJson}) THEN json_type(${t.payloadJson})='object' ELSE 0 END`,
    ),
    check(
      "run_resource_notice_check_3",
      sql`typeof(${t.createdAt})='integer' AND ${t.createdAt}>=0`,
    ),
    check(
      "run_resource_notice_check_4",
      sql`${t.deliveredAt} IS NULL OR (typeof(${t.deliveredAt})='integer' AND ${t.deliveredAt}>=${t.createdAt})`,
    ),
    uniqueIndex("run_resource_notice_kind_cause_id_run_id_unique").on(t.kind, t.causeId, t.runId),
    index("run_resource_notice_undelivered_idx")
      .on(t.runId, t.createdAt, t.id)
      .where(sql`delivered_at IS NULL`),
  ],
);

export const workerExchangeFrame = sqliteTable(
  "worker_exchange_frame",
  {
    machineId: text("machine_id").notNull(),
    connectionGeneration: integer("connection_generation").notNull(),
    seq: integer("seq").notNull(),
    payloadHash: text("payload_hash").notNull(),
    responseJson: text("response_json", { mode: "json" })
      .$type<Extract<WorkerExchangeResponse, { ok: true }>["data"]>()
      .notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    check(
      "worker_exchange_frame_check_1",
      sql`typeof(connection_generation)='integer' AND connection_generation BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "worker_exchange_frame_check_2",
      sql`typeof(seq)='integer' AND seq BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "worker_exchange_frame_check_3",
      sql`length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "worker_exchange_frame_check_4",
      sql`CASE WHEN json_valid(response_json) THEN json_type(response_json)='object' ELSE 0 END`,
    ),
    check("worker_exchange_frame_check_5", sql`typeof(created_at)='integer' AND created_at>=0`),
    primaryKey({ columns: [t.machineId, t.connectionGeneration, t.seq] }),
    foreignKey({
      columns: [t.machineId, t.connectionGeneration],
      foreignColumns: [machineConnection.machineId, machineConnection.generation],
    }),
  ],
);

export const crewResourceRequest = sqliteTable(
  "crew_resource_request",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    crewChatId: text("crew_chat_id").notNull(),
    crewEpoch: integer("crew_epoch").notNull(),
    revision: integer("revision").notNull().default(0),
    subjectKind: text("subject_kind", { enum: ["delegation", "lead_run"] }).notNull(),
    delegationId: text("delegation_id").references(() => delegation.id),
    attempt: integer("attempt"),
    runId: text("run_id").notNull(),
    instanceId: text("instance_id").notNull(),
    chatId: text("chat_id").notNull(),
    machineId: text("machine_id").notNull(),
    membershipEpoch: integer("membership_epoch").notNull(),
    directoryRealPath: text("directory_real_path").notNull(),
    directoryRevision: integer("directory_revision").notNull(),
    operationsJson: text("operations_json").notNull(),
    clientRequestId: text("client_request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    approval: text("approval", { enum: ["pending", "approved", "revoked"] }).notNull(),
    approvedByProfileId: text("approved_by_profile_id").references(() => agentProfile.id),
    approvedByInstanceId: text("approved_by_instance_id").references(() => agentInstance.id),
    state: text("state", {
      enum: ["queued", "allocated", "active", "releasing", "released", "held", "attention"],
    }).notNull(),
    mutationId: text("mutation_id").references((): AnySQLiteColumn => leaseMutation.id),
    grantId: text("grant_id").references((): AnySQLiteColumn => leaseGrant.id),
    generation: integer("generation"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    releasedAt: integer("released_at", { mode: "timestamp_ms" }),
    reason: text("reason"),
  },
  (t) => [
    uniqueIndex("crew_resource_client_unique").on(t.crewChatId, t.clientRequestId),
    uniqueIndex("crew_resource_subject_machine_unique")
      .on(t.runId, t.machineId)
      .where(sql`state != 'released'`),
    uniqueIndex("crew_resource_machine_slot")
      .on(t.projectId, t.machineId)
      .where(sql`state IN ('allocated','active','releasing','held')`),
    foreignKey({ columns: [t.crewChatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    foreignKey({ columns: [t.chatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    foreignKey({
      columns: [t.runId, t.instanceId, t.projectId, t.chatId],
      foreignColumns: [agentRun.id, agentRun.instanceId, agentRun.projectId, agentRun.chatId],
    }),
    foreignKey({
      columns: [t.projectId, t.machineId, t.membershipEpoch],
      foreignColumns: [
        projectMachineMembership.projectId,
        projectMachineMembership.machineId,
        projectMachineMembership.epoch,
      ],
    }),
    check(
      "crew_resource_subject_check",
      sql`(subject_kind='delegation' AND delegation_id IS NOT NULL AND attempt IS NOT NULL AND attempt>=1) OR (subject_kind='lead_run' AND delegation_id IS NULL AND attempt IS NULL)`,
    ),
    check(
      "crew_resource_state_check",
      sql`state IN ('queued','allocated','active','releasing','released','held','attention') AND approval IN ('pending','approved','revoked') AND crew_epoch>=0 AND revision>=0`,
    ),
    check(
      "crew_resource_active_check",
      sql`state!='active' OR (grant_id IS NOT NULL AND generation IS NOT NULL AND approval='approved')`,
    ),
    check("crew_resource_released_check", sql`state!='released' OR released_at IS NOT NULL`),
  ],
);

export const crewResourceEvent = sqliteTable(
  "crew_resource_event",
  {
    id: text("id").primaryKey().notNull(),
    requestId: text("request_id")
      .notNull()
      .references(() => crewResourceRequest.id),
    revision: integer("revision").notNull(),
    kind: text("kind").notNull(),
    audience: text("audience", { enum: ["worker", "lead", "human"] }).notNull(),
    crewEpoch: integer("crew_epoch").notNull(),
    state: text("state", { enum: ["pending", "bound", "acked", "attention"] }).notNull(),
    payloadJson: text("payload_json").notNull(),
    messageId: text("message_id").references(() => message.id),
    boundRunId: text("bound_run_id").references(() => agentRun.id),
    attentionReason: text("attention_reason"),
  },
  (t) => [
    uniqueIndex("crew_resource_event_delivery_unique").on(
      t.requestId,
      t.revision,
      t.kind,
      t.audience,
    ),
    check(
      "crew_resource_event_state_check",
      sql`state IN ('pending','bound','acked','attention') AND audience IN ('worker','lead','human')`,
    ),
  ],
);

export const leaseGrant = sqliteTable(
  "lease_grant",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    generation: integer("generation").notNull(),
    crewChatId: text("crew_chat_id").notNull(),
    crewEpoch: integer("crew_epoch").notNull(),
    subjectKind: text("subject_kind", { enum: ["delegation", "lead_run"] }).notNull(),
    delegationId: text("delegation_id").references(() => delegation.id),
    attempt: integer("attempt"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    grantorInstanceId: text("grantor_instance_id").notNull(),
    granteeInstanceId: text("grantee_instance_id").notNull(),
    granteeRunId: text("grantee_run_id").notNull(),
    state: text("state", { enum: ["active", "revoked"] }).notNull(),
    requestId: text("request_id").notNull(),
    issuedAt: integer("issued_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("lease_grant_check_1", sql`state IN ('active','revoked')`),
    check(
      "lease_grant_subject_check",
      sql`crew_epoch>=0 AND expires_at>issued_at AND ((subject_kind='delegation' AND delegation_id IS NOT NULL AND attempt IS NOT NULL AND attempt>=1) OR (subject_kind='lead_run' AND delegation_id IS NULL AND attempt IS NULL))`,
    ),
    check(
      "lease_grant_check_2",
      sql`(state='active' AND revoked_at IS NULL) OR (state='revoked' AND revoked_at IS NOT NULL)`,
    ),
    check(
      "lease_grant_check_3",
      sql`typeof(issued_at)='integer' AND issued_at>=0 AND (revoked_at IS NULL OR (typeof(revoked_at)='integer' AND revoked_at>=issued_at))`,
    ),
    uniqueIndex("lease_grant_generation_grantee_unique").on(
      t.projectId,
      t.environmentId,
      t.generation,
      t.granteeInstanceId,
    ),
    uniqueIndex("lease_grant_grantor_request_unique").on(t.grantorInstanceId, t.requestId),
    uniqueIndex("lease_grant_one_active_per_environment")
      .on(t.projectId, t.environmentId)
      .where(sql`state = 'active'`),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.generation, t.granteeInstanceId],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
        leaseAuthorization.holderInstanceId,
      ],
    }),
    foreignKey({
      columns: [t.granteeRunId, t.projectId],
      foreignColumns: [agentRun.id, agentRun.projectId],
    }),
    foreignKey({
      columns: [t.crewChatId, t.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    foreignKey({
      columns: [t.grantorInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    foreignKey({
      columns: [t.granteeInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
  ],
);

export const leaseEscrow = sqliteTable(
  "lease_escrow",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    state: text("state", {
      enum: ["escrowed", "claimed", "cancelled", "superseded"],
    }).notNull(),
    /** 挂靠目标：当前 Project 内的一个 Group，或 Group 内的一个 Agent profile（Public Channel 也算 Group）。 */
    chatId: text("chat_id").notNull(),
    targetAgentProfileId: text("target_agent_profile_id"),
    escrowedByInstanceId: text("escrowed_by_instance_id").notNull(),
    escrowedAt: integer("escrowed_at", { mode: "timestamp_ms" }).notNull(),
    escrowRequestId: text("escrow_request_id").notNull(),
    escrowPayloadHash: text("escrow_payload_hash").notNull(),
    /** 挂靠是在哪一代上生效的（= 旧的 active 授权被置为 escrowed 的那一代）。 */
    escrowGeneration: integer("escrow_generation").notNull(),
    claimedByInstanceId: text("claimed_by_instance_id"),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    claimedGeneration: integer("claimed_generation"),
    claimRequestId: text("claim_request_id"),
    claimPayloadHash: text("claim_payload_hash"),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    /**
     * I-P8b 挂靠超时：只记事实，不参与占用与权限判定。超时绝不释放租约（T6），
     * 这里四列的意义仅是「提醒过一次没有」「唤醒投递要不要重试」「升级过没有」。
     */
    timeoutNotifiedAt: integer("timeout_notified_at", { mode: "timestamp_ms" }),
    timeoutNoticeAttempt: integer("timeout_notice_attempt"),
    timeoutNoticeNextAt: integer("timeout_notice_next_at", { mode: "timestamp_ms" }),
    timeoutEscalatedAt: integer("timeout_escalated_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("lease_escrow_check_1", sql`state IN ('escrowed','claimed','cancelled','superseded')`),
    check("lease_escrow_check_2", sql`typeof(escrowed_at)='integer' AND escrowed_at>=0`),
    check(
      "lease_escrow_check_3",
      sql`typeof(escrow_generation)='integer' AND escrow_generation BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "lease_escrow_check_4",
      sql`length(escrow_payload_hash)=64 AND escrow_payload_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    // 活跃挂靠没有任何领取痕迹、也没有结束时间；结束的挂靠必须带结束时间。
    check(
      "lease_escrow_check_5",
      sql`(state='escrowed' AND claimed_by_instance_id IS NULL AND claimed_at IS NULL AND claimed_generation IS NULL AND claim_request_id IS NULL AND claim_payload_hash IS NULL AND closed_at IS NULL) OR
        (state<>'escrowed' AND closed_at IS NOT NULL AND typeof(closed_at)='integer' AND closed_at>=escrowed_at)`,
    ),
    // 只有领取会留下领取者和新一代授权；撤销/被取代不留。
    check(
      "lease_escrow_check_6",
      sql`(state='claimed' AND claimed_by_instance_id IS NOT NULL AND typeof(claimed_generation)='integer' AND claimed_generation>escrow_generation) OR
        (state<>'claimed' AND claimed_by_instance_id IS NULL AND claimed_generation IS NULL)`,
    ),
    check(
      "lease_escrow_check_7",
      sql`(claimed_at IS NULL AND claim_request_id IS NULL AND claim_payload_hash IS NULL) OR
        (claimed_at IS NOT NULL AND typeof(claimed_at)='integer' AND claimed_at>=escrowed_at AND claim_request_id IS NOT NULL AND length(claim_payload_hash)=64 AND claim_payload_hash NOT GLOB '*[^0-9a-f]*')`,
    ),
    // 超时事实只能发生在挂靠被接受之后；提醒才可能有唤醒重试；提醒才可能升级。
    check(
      "lease_escrow_check_8",
      sql`(timeout_notified_at IS NULL OR (typeof(timeout_notified_at)='integer' AND timeout_notified_at>=escrowed_at)) AND
        (timeout_escalated_at IS NULL OR (typeof(timeout_escalated_at)='integer' AND timeout_escalated_at>=escrowed_at AND timeout_notified_at IS NOT NULL)) AND
        ((timeout_notice_attempt IS NULL AND timeout_notice_next_at IS NULL) OR
          (timeout_notice_attempt IS NOT NULL AND typeof(timeout_notice_attempt)='integer' AND timeout_notice_attempt>=1 AND
           timeout_notice_next_at IS NOT NULL AND typeof(timeout_notice_next_at)='integer' AND timeout_notice_next_at>=escrowed_at)) AND
        (timeout_notice_attempt IS NULL OR timeout_notified_at IS NOT NULL)`,
    ),
    foreignKey({
      columns: [t.projectId, t.environmentId],
      foreignColumns: [environmentLease.projectId, environmentLease.environmentId],
    }),
    foreignKey({
      columns: [t.chatId, t.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    foreignKey({ columns: [t.targetAgentProfileId], foreignColumns: [agentProfile.id] }),
    foreignKey({
      columns: [t.escrowedByInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    foreignKey({
      columns: [t.claimedByInstanceId, t.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    uniqueIndex("lease_escrow_id_project_unique").on(t.id, t.projectId),
    // 同一个租约同一时刻只有一个活跃挂靠；结束的行保留为历史，不被覆盖。
    uniqueIndex("lease_one_live_escrow")
      .on(t.projectId, t.environmentId)
      .where(sql`state='escrowed'`),
    // 幂等键：同一发起者的同一 requestId 只对应一次挂靠 / 领取。
    uniqueIndex("lease_escrow_escrow_request_unique").on(t.escrowedByInstanceId, t.escrowRequestId),
    uniqueIndex("lease_escrow_claim_request_unique").on(t.claimedByInstanceId, t.claimRequestId),
  ],
);

export const remoteExecution = sqliteTable(
  "remote_execution",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    incarnation: integer("incarnation").notNull().default(1),
    /** Transport only: the worker machine that runs this execution. The lease key is the environment. */
    machineId: text("machine_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    runId: text("run_id").notNull(),
    chatId: text("chat_id").notNull(),
    requestId: text("request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    operationJson: text("operation_json", { mode: "json" }).$type<RemoteOperation>().notNull(),
    directoryRevision: integer("directory_revision"),
    state: text("state", { enum: REMOTE_EXECUTION_STATES }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    dispatchDeadlineAt: integer("dispatch_deadline_at", { mode: "timestamp_ms" }).notNull(),
    runtimeDeadlineAt: integer("runtime_deadline_at", { mode: "timestamp_ms" }),
    maxRuntimeMs: integer("max_runtime_ms"),
    runnerToken: text("runner_token"),
    logState: text("log_state", { enum: EXECUTION_LOG_STATES }).notNull().default("none"),
    /** Worker 已声明该执行不会再产出新帧；没有这个事实就不能判 `full`。 */
    logSealed: integer("log_sealed", { mode: "boolean" }).notNull().default(false),
    producedThroughSeq: integer("produced_through_seq"),
    acknowledgedThroughSeq: integer("acknowledged_through_seq"),
    availableFromSeq: integer("available_from_seq"),
    dispatchConnectionGeneration: integer("dispatch_connection_generation"),
    dispatchSeq: integer("dispatch_seq"),
    dispatchedAt: integer("dispatched_at", { mode: "timestamp_ms" }),
    drainedAt: integer("drained_at", { mode: "timestamp_ms" }),
    terminalAt: integer("terminal_at", { mode: "timestamp_ms" }),
    failureReason: text("failure_reason", { enum: REMOTE_FAILURE_REASONS }),
    // 恢复归约给出的 unknown 原因。取值由 contracts/remote 的枚举约束，不在这里再写 CHECK：
    // SQLite 加检查约束要重建整张表，而它已被结果、日志、取消三张表按复合键引用。
    recoveryReason: text("recovery_reason", { enum: EXECUTION_RECOVERY_REASONS }),
    // 最近一次被接受、且来自当前或更新连接代次的归约报告时间。过期判定只认这个事实，
    // 不把「没收到任何报告」和「报告说 running」混为一谈。
    recoveryReportedAt: integer("recovery_reported_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check(
      "remote_execution_check_1",
      sql`typeof(authorization_generation)='integer' AND authorization_generation BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "remote_execution_check_2",
      sql`length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "remote_execution_check_3",
      sql`CASE WHEN json_valid(operation_json) THEN json_type(operation_json)='object' ELSE 0 END`,
    ),
    check(
      "remote_execution_incarnation_check",
      sql`typeof(incarnation)='integer' AND incarnation >= 1`,
    ),
    check(
      "remote_execution_check_4",
      sql`directory_revision IS NULL OR (typeof(directory_revision)='integer' AND directory_revision BETWEEN 1 AND 9007199254740991)`,
    ),
    check(
      "remote_execution_check_5",
      sql`state IN ('queued','dispatched','running','draining','succeeded','failed','rejected','timed_out','unknown')`,
    ),
    check("remote_execution_check_6", sql`typeof(created_at)='integer' AND created_at>=0`),
    check(
      "remote_execution_check_7",
      sql`typeof(dispatch_deadline_at)='integer' AND dispatch_deadline_at>created_at`,
    ),
    check(
      "remote_execution_check_8",
      sql`failure_reason IS NULL OR failure_reason IN ('stale_generation','not_holder','authorization_revoked','cancelled','deadline','worker_lost','executor_error','capability_unavailable','directory_unavailable')`,
    ),
    uniqueIndex("remote_execution_holder_instance_id_request_id_unique").on(
      t.holderInstanceId,
      t.requestId,
    ),
    uniqueIndex(
      "remote_execution_id_project_id_environment_id_authorization_generation_holder_instance_id_unique",
    ).on(t.id, t.projectId, t.environmentId, t.authorizationGeneration, t.holderInstanceId),
    // 按 environment scope 的稳定分页索引。
    index("remote_execution_scope_idx").on(t.projectId, t.environmentId, t.createdAt, t.id),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.authorizationGeneration, t.holderInstanceId],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
        leaseAuthorization.holderInstanceId,
      ],
    }),
    foreignKey({
      columns: [t.runId, t.holderInstanceId, t.projectId, t.chatId],
      foreignColumns: [agentRun.id, agentRun.instanceId, agentRun.projectId, agentRun.chatId],
    }),
    // 投递帧在同一 immediate 事务里后写，因此 0013 把这条外键写成
    // DEFERRABLE INITIALLY DEFERRED；drizzle 的 schema DSL 不表达该修饰，SQL 才是权威。
    // 任何重建 remote_execution 的迁移（如 0019）都必须手写保留该修饰，否卿首次下发
    // 会在帧写入之前撞上外键检查，命令永远发不出去。
    foreignKey({
      columns: [t.machineId, t.dispatchConnectionGeneration, t.dispatchSeq],
      foreignColumns: [
        workerExchangeFrame.machineId,
        workerExchangeFrame.connectionGeneration,
        workerExchangeFrame.seq,
      ],
    }),
    check(
      "remote_execution_check_14",
      sql`(dispatch_connection_generation IS NULL AND dispatch_seq IS NULL AND dispatched_at IS NULL AND drained_at IS NULL) OR
        (dispatch_connection_generation IS NOT NULL AND typeof(dispatch_connection_generation)='integer' AND dispatch_connection_generation>=1
          AND dispatch_seq IS NOT NULL AND typeof(dispatch_seq)='integer' AND dispatch_seq>=1
          AND dispatched_at IS NOT NULL AND typeof(dispatched_at)='integer' AND dispatched_at>=created_at)`,
    ),
    check(
      "remote_execution_check_15",
      sql`drained_at IS NULL OR (typeof(drained_at)='integer' AND dispatched_at IS NOT NULL AND drained_at>=dispatched_at)`,
    ),
    check(
      "remote_execution_check_16",
      sql`state NOT IN ('dispatched','running','draining') OR dispatch_connection_generation IS NOT NULL`,
    ),
    check(
      "remote_execution_check_17",
      sql`state!='queued' OR dispatch_connection_generation IS NULL`,
    ),
    check(
      "remote_execution_check_18",
      sql`state!='succeeded' OR (dispatch_connection_generation IS NOT NULL AND drained_at IS NOT NULL)`,
    ),
    check(
      "remote_execution_check_19",
      sql`(state IN ('queued','dispatched','running','draining') AND terminal_at IS NULL AND failure_reason IS NULL) OR
        (state='succeeded' AND terminal_at IS NOT NULL AND typeof(terminal_at)='integer' AND terminal_at>=created_at AND failure_reason IS NULL) OR
        (state IN ('failed','rejected','timed_out','unknown') AND terminal_at IS NOT NULL AND typeof(terminal_at)='integer' AND terminal_at>=created_at AND failure_reason IS NOT NULL)`,
    ),
    check(
      "remote_execution_check_20",
      sql`runner_token IS NULL OR (length(runner_token)=32 AND runner_token NOT GLOB '*[^0-9a-f]*')`,
    ),
    check(
      "remote_execution_check_21",
      sql`log_state IN ('none','partial','full','gap','truncated')`,
    ),
    check(
      "remote_execution_check_22",
      sql`(max_runtime_ms IS NULL AND runtime_deadline_at IS NULL) OR
        (max_runtime_ms IS NOT NULL AND typeof(max_runtime_ms)='integer' AND max_runtime_ms BETWEEN 1 AND 9007199254740991
          AND runtime_deadline_at IS NOT NULL AND typeof(runtime_deadline_at)='integer'
          AND dispatched_at IS NOT NULL AND runtime_deadline_at>=dispatched_at)`,
    ),
    check(
      "remote_execution_check_23",
      sql`(produced_through_seq IS NULL OR (typeof(produced_through_seq)='integer' AND produced_through_seq>=1))
        AND (acknowledged_through_seq IS NULL OR (typeof(acknowledged_through_seq)='integer' AND acknowledged_through_seq>=1))
        AND (available_from_seq IS NULL OR (typeof(available_from_seq)='integer' AND available_from_seq>=1))
        AND (acknowledged_through_seq IS NULL OR produced_through_seq IS NOT NULL)
        AND (acknowledged_through_seq IS NULL OR produced_through_seq IS NULL OR acknowledged_through_seq<=produced_through_seq)
        AND (available_from_seq IS NULL OR produced_through_seq IS NULL OR available_from_seq<=produced_through_seq+1)`,
    ),
    check("remote_execution_check_24", sql`log_state='none' OR produced_through_seq IS NOT NULL`),
    check(
      "remote_execution_check_25",
      sql`log_state!='full' OR acknowledged_through_seq IS NOT NULL`,
    ),
  ],
);

/**
 * 本机 supervisor 的执行账本。与 `remote_execution` 同合同、同终态语义，但不经 Worker
 * 投递帧：没有 machine、没有 dispatch 代次，退出事实由 supervisor 自己观测后写入。
 * 逐帧日志属于 Worker 的流式协议，本机结果完整落在 `result_json`，日志状态固定 `none`。
 */
export const localExecution = sqliteTable(
  "local_execution",
  {
    id: text("id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    incarnation: integer("incarnation").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    runId: text("run_id").notNull(),
    chatId: text("chat_id").notNull(),
    requestId: text("request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    operationJson: text("operation_json", { mode: "json" }).$type<RemoteOperation>().notNull(),
    state: text("state", { enum: REMOTE_EXECUTION_STATES }).notNull(),
    resultJson: text("result_json", { mode: "json" }).$type<RemoteResultPayload>(),
    failureReason: text("failure_reason", { enum: REMOTE_FAILURE_REASONS }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    dispatchDeadlineAt: integer("dispatch_deadline_at", { mode: "timestamp_ms" }).notNull(),
    terminalAt: integer("terminal_at", { mode: "timestamp_ms" }),
    /** 子进程身份：pid 只有和启动令牌一起才可信，防止 PID 复用被当成本次执行。 */
    pid: integer("pid"),
    pidStart: text("pid_start"),
    processGroupId: integer("process_group_id"),
    cancelId: text("cancel_id"),
    cancelState: text("cancel_state", { enum: CANCELLATION_STATES }),
    cancelSignalOutcome: text("cancel_signal_outcome", { enum: CANCELLATION_SIGNAL_OUTCOMES }),
    cancelFailureReason: text("cancel_failure_reason", { enum: CANCELLATION_FAILURE_REASONS }),
    cancelRequestedAt: integer("cancel_requested_at", { mode: "timestamp_ms" }),
    cancelDeliveredAt: integer("cancel_delivered_at", { mode: "timestamp_ms" }),
    cancelExitedAt: integer("cancel_exited_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("local_execution_request_unique").on(t.holderInstanceId, t.requestId),
    index("local_execution_scope_idx").on(t.projectId, t.environmentId, t.createdAt, t.id),
    foreignKey({
      columns: [t.projectId, t.environmentId],
      foreignColumns: [projectEnvironment.projectId, projectEnvironment.environmentId],
    }),
    foreignKey({
      columns: [t.environmentId, t.incarnation],
      foreignColumns: [environmentResource.environmentId, environmentResource.incarnation],
    }),
    foreignKey({
      columns: [t.runId, t.holderInstanceId, t.projectId, t.chatId],
      foreignColumns: [agentRun.id, agentRun.instanceId, agentRun.projectId, agentRun.chatId],
    }),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.authorizationGeneration, t.holderInstanceId],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
        leaseAuthorization.holderInstanceId,
      ],
    }),
    check(
      "local_execution_check_1",
      sql`typeof(authorization_generation)='integer' AND authorization_generation BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "local_execution_check_2",
      sql`length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "local_execution_check_3",
      sql`CASE WHEN json_valid(operation_json) THEN json_type(operation_json)='object' ELSE 0 END`,
    ),
    check(
      "local_execution_incarnation_check",
      sql`typeof(incarnation)='integer' AND incarnation >= 1`,
    ),
    check("local_execution_check_4", sql`typeof(created_at)='integer' AND created_at>=0`),
    check(
      "local_execution_check_5",
      sql`state IN ('queued','dispatched','running','draining','succeeded','failed','rejected','timed_out','unknown')`,
    ),
    check(
      "local_execution_check_6",
      sql`dispatch_deadline_at>created_at AND typeof(dispatch_deadline_at)='integer'`,
    ),
    check(
      "local_execution_check_7",
      sql`(state IN ('queued','dispatched','running','draining') AND terminal_at IS NULL AND result_json IS NULL) OR
        (state IN ('succeeded','failed','rejected','timed_out','unknown') AND terminal_at IS NOT NULL AND result_json IS NOT NULL)`,
    ),
    check(
      "local_execution_check_8",
      sql`failure_reason IS NULL OR failure_reason IN ('stale_generation','not_holder','authorization_revoked','cancelled','deadline','worker_lost','executor_error','capability_unavailable','directory_unavailable')`,
    ),
    check(
      "local_execution_check_9",
      sql`(pid IS NULL AND pid_start IS NULL AND process_group_id IS NULL) OR
        (pid IS NOT NULL AND pid_start IS NOT NULL AND process_group_id IS NOT NULL
          AND typeof(pid)='integer' AND pid>=1 AND typeof(process_group_id)='integer' AND process_group_id>=1)`,
    ),
    check(
      "local_execution_cancel_check",
      sql`cancel_state IS NULL OR cancel_state IN ('requested','delivered','exited_observed','already_exited','failed','unknown')`,
    ),
  ],
);

/** 追加流：一行一个有序帧，或者一行只表达 gap。裁剪不新建表，靠 `available_from_seq` + gap 行。 */
export const executionLogFrame = sqliteTable(
  "execution_log_frame",
  {
    executionId: text("execution_id").notNull(),
    sequence: integer("sequence").notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    stream: text("stream", { enum: ["stdout", "stderr"] }).notNull(),
    byteStart: integer("byte_start").notNull(),
    byteEnd: integer("byte_end").notNull(),
    payloadBytes: blob("payload_bytes", { mode: "buffer" }),
    checksum: text("checksum").notNull(),
    gapFromSeq: integer("gap_from_seq"),
    gapToSeq: integer("gap_to_seq"),
    durableAt: integer("durable_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    check(
      "execution_log_frame_check_1",
      sql`typeof(sequence)='integer' AND sequence BETWEEN 1 AND 9007199254740991`,
    ),
    check("execution_log_frame_check_2", sql`stream IN ('stdout','stderr')`),
    check(
      "execution_log_frame_check_3",
      sql`typeof(byte_start)='integer' AND byte_start>=0 AND typeof(byte_end)='integer' AND byte_end>=byte_start`,
    ),
    check(
      "execution_log_frame_check_4",
      sql`payload_bytes IS NULL OR length(payload_bytes)<=16384`,
    ),
    check(
      "execution_log_frame_check_5",
      sql`length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'`,
    ),
    check("execution_log_frame_check_6", sql`typeof(durable_at)='integer' AND durable_at>=0`),
    check(
      "execution_log_frame_check_7",
      sql`(payload_bytes IS NOT NULL AND gap_from_seq IS NULL AND gap_to_seq IS NULL) OR
        (payload_bytes IS NULL AND gap_from_seq IS NOT NULL AND gap_to_seq IS NOT NULL
          AND typeof(gap_from_seq)='integer' AND typeof(gap_to_seq)='integer'
          AND gap_from_seq>=1 AND gap_to_seq>=gap_from_seq)`,
    ),
    primaryKey({ columns: [t.executionId, t.sequence] }),
    foreignKey({
      columns: [
        t.executionId,
        t.projectId,
        t.environmentId,
        t.authorizationGeneration,
        t.holderInstanceId,
      ],
      foreignColumns: [
        remoteExecution.id,
        remoteExecution.projectId,
        remoteExecution.environmentId,
        remoteExecution.authorizationGeneration,
        remoteExecution.holderInstanceId,
      ],
    }),
  ],
);

/** 取消是独立于执行与租约的事实：`delivered` 只证明意图送达，不证明进程已停。 */
export const executionCancellation = sqliteTable(
  "execution_cancellation",
  {
    id: text("id").primaryKey().notNull(),
    executionId: text("execution_id").notNull(),
    requestId: text("request_id").notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    /** Transport only: the worker machine that receives the cancel intent. */
    machineId: text("machine_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    // 取消是人类或分身的显式动作：两种 actor 共用一列形状，不用可空外键冒充。
    actorKind: text("actor_kind", { enum: ["agent", "human"] }).notNull(),
    actorId: text("actor_id").notNull(),
    state: text("state", { enum: CANCELLATION_STATES }).notNull(),
    signalOutcome: text("signal_outcome", { enum: CANCELLATION_SIGNAL_OUTCOMES })
      .notNull()
      .default("none"),
    // 取消策略是入参事实，不是下发时的常量：请求留下什么，Worker 就收到什么。
    policy: text("policy", { enum: ["term_then_kill", "kill"] })
      .notNull()
      .default("term_then_kill"),
    termWaitMs: integer("term_wait_ms").notNull().default(2000),
    requestedAt: integer("requested_at", { mode: "timestamp_ms" }).notNull(),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    exitedAt: integer("exited_at", { mode: "timestamp_ms" }),
    failureReason: text("failure_reason", { enum: CANCELLATION_FAILURE_REASONS }),
  },
  (t) => [
    check(
      "execution_cancellation_check_1",
      sql`state IN ('requested','delivered','exited_observed','already_exited','failed','unknown')`,
    ),
    check(
      "execution_cancellation_check_2",
      sql`signal_outcome IN ('none','term_delivered','kill_delivered')`,
    ),
    check(
      "execution_cancellation_check_3",
      sql`typeof(requested_at)='integer' AND requested_at>=0`,
    ),
    check(
      "execution_cancellation_check_4",
      sql`delivered_at IS NULL OR (typeof(delivered_at)='integer' AND delivered_at>=requested_at)`,
    ),
    check(
      "execution_cancellation_check_5",
      sql`exited_at IS NULL OR (typeof(exited_at)='integer' AND delivered_at IS NOT NULL AND exited_at>=delivered_at)`,
    ),
    check(
      "execution_cancellation_check_6",
      sql`failure_reason IS NULL OR failure_reason IN ('signal_failed','delivery_unconfirmed','exit_not_observed')`,
    ),
    check(
      "execution_cancellation_check_7",
      sql`(state='requested' AND delivered_at IS NULL AND exited_at IS NULL AND failure_reason IS NULL AND signal_outcome='none') OR
        (state='delivered' AND delivered_at IS NOT NULL AND exited_at IS NULL AND failure_reason IS NULL) OR
        (state IN ('exited_observed','already_exited') AND delivered_at IS NOT NULL AND exited_at IS NOT NULL AND failure_reason IS NULL) OR
        (state='failed' AND delivered_at IS NOT NULL AND exited_at IS NULL AND failure_reason IS NOT NULL) OR
        (state='unknown' AND exited_at IS NULL AND failure_reason IS NOT NULL)`,
    ),
    check(
      "execution_cancellation_check_8",
      sql`length(request_id)>7 AND substr(request_id,1,7)='cancel:'`,
    ),
    check("execution_cancellation_check_9", sql`policy IN ('term_then_kill','kill')`),
    check("execution_cancellation_check_10", sql`term_wait_ms BETWEEN 1 AND 10000`),
    check("execution_cancellation_check_11", sql`actor_kind IN ('agent','human')`),
    check("execution_cancellation_check_12", sql`length(actor_id)>0`),
    uniqueIndex("execution_cancellation_holder_instance_id_request_id_unique").on(
      t.holderInstanceId,
      t.requestId,
    ),
    uniqueIndex(
      "execution_cancellation_id_project_id_environment_id_authorization_generation_holder_instance_id_unique",
    ).on(t.id, t.projectId, t.environmentId, t.authorizationGeneration, t.holderInstanceId),
    foreignKey({
      columns: [t.executionId],
      foreignColumns: [remoteExecution.id],
    }),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.authorizationGeneration, t.holderInstanceId],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
        leaseAuthorization.holderInstanceId,
      ],
    }),
  ],
);

export const executionResult = sqliteTable(
  "execution_result",
  {
    executionId: text("execution_id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    outcome: text("outcome", { enum: REMOTE_OUTCOMES }).notNull(),
    payloadJson: text("payload_json", { mode: "json" }).$type<RemoteResultPayload>().notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    check(
      "execution_result_check_1",
      sql`length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    check(
      "execution_result_check_2",
      sql`outcome IN ('succeeded','failed','rejected','timed_out','unknown')`,
    ),
    check(
      "execution_result_check_3",
      sql`CASE WHEN json_valid(payload_json) THEN json_type(payload_json)='object' ELSE 0 END`,
    ),
    check("execution_result_check_4", sql`typeof(recorded_at)='integer' AND recorded_at>=0`),
    foreignKey({
      columns: [
        t.executionId,
        t.projectId,
        t.environmentId,
        t.authorizationGeneration,
        t.holderInstanceId,
      ],
      foreignColumns: [
        remoteExecution.id,
        remoteExecution.projectId,
        remoteExecution.environmentId,
        remoteExecution.authorizationGeneration,
        remoteExecution.holderInstanceId,
      ],
    }),
  ],
);

export const remoteToolGrant = sqliteTable(
  "remote_tool_grant",
  {
    id: text("id").primaryKey().notNull(),
    secretHash: text("secret_hash").notNull(),
    side: text("side", { enum: [AGENT_SIDE.working, AGENT_SIDE.chat] })
      .$type<AgentSide>()
      .notNull()
      .default(AGENT_SIDE.working),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    chatId: text("chat_id").notNull(),
    instanceId: text("instance_id").notNull(),
    runId: text("run_id").notNull(),
    issuedAt: integer("issued_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("remote_tool_grant_side_check", sql`${t.side} IN ('working', 'chat')`),
    uniqueIndex("remote_tool_grant_secret_hash_unique").on(t.secretHash),
    uniqueIndex("remote_tool_grant_mcp_session_unique").on(
      t.id,
      t.runId,
      t.instanceId,
      t.projectId,
      t.chatId,
    ),
    check(
      "remote_tool_grant_check_2",
      sql`length(secret_hash)=64 AND secret_hash NOT GLOB '*[^0-9a-f]*'`,
    ),
    uniqueIndex("remote_tool_grant_run_id_unique").on(t.runId),
    check("remote_tool_grant_check_4", sql`typeof(issued_at)='integer' AND issued_at>=0`),
    check("remote_tool_grant_check_5", sql`typeof(expires_at)='integer' AND expires_at>issued_at`),
    check(
      "remote_tool_grant_check_6",
      sql`revoked_at IS NULL OR (typeof(revoked_at)='integer' AND revoked_at>=issued_at)`,
    ),
    foreignKey({
      columns: [t.projectId, t.userId],
      foreignColumns: [project.id, project.createdBy],
    }),
    foreignKey({
      columns: [t.runId, t.instanceId, t.projectId, t.chatId],
      foreignColumns: [agentRun.id, agentRun.instanceId, agentRun.projectId, agentRun.chatId],
    }),
  ],
);

// The relay stores millisecond timestamps and safe integers; nullable state fields
// use explicit IS predicates because SQLite accepts a NULL CHECK result.
const mcpInteger = (name: string, minimum = 0) =>
  check(
    "mcp_" + name + "_integer",
    sql.raw(
      "typeof(" +
        name +
        ")='integer' AND " +
        name +
        " BETWEEN " +
        minimum +
        " AND 9007199254740991",
    ),
  );
const mcpHash = (name: string) =>
  check(
    "mcp_" + name + "_hash",
    sql.raw("length(" + name + ")=64 AND " + name + " NOT GLOB '*[^0-9a-f]*'"),
  );

export const mcpServerRegistration = sqliteTable(
  "mcp_server_registration",
  {
    id: text("id").notNull(),
    revision: integer("revision").notNull(),
    projectId: text("project_id").notNull(),
    machineId: text("machine_id").notNull(),
    name: text("name").notNull(),
    transport: text("transport", { enum: ["stdio", "streamableHttp"] }).notNull(),
    configRef: text("config_ref").notNull(),
    configHash: text("config_hash").notNull(),
    configJson: text("config_json", { mode: "json" }).$type<McpConfig>().notNull(),
    createdAt: integer("created_at").notNull(),
    retiredAt: integer("retired_at"),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.revision] }),
    uniqueIndex("mcp_registration_identity_unique").on(t.id, t.revision, t.projectId, t.machineId),
    uniqueIndex("mcp_registration_config_unique").on(
      t.id,
      t.revision,
      t.projectId,
      t.machineId,
      t.transport,
      t.configHash,
    ),
    uniqueIndex("mcp_server_registration_live_name")
      .on(t.projectId, t.machineId, t.name)
      .where(sql`retired_at IS NULL`),
    foreignKey({
      columns: [t.projectId, t.machineId],
      foreignColumns: [projectMachine.projectId, projectMachine.machineId],
    }),
    mcpInteger("revision", 1),
    mcpInteger("created_at"),
    mcpHash("config_hash"),
    check(
      "mcp_registration_name",
      sql`length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-z0-9_-]*' AND substr(name,1,1) GLOB '[a-z]'`,
    ),
    check("mcp_registration_transport", sql`transport IN ('stdio','streamableHttp')`),
    check("mcp_registration_ref", sql`length(config_ref) BETWEEN 1 AND 128`),
    check(
      "mcp_registration_config_object",
      sql`CASE WHEN json_valid(config_json) THEN json_type(config_json)='object' ELSE 0 END`,
    ),
    check(
      "mcp_registration_config_transport",
      sql`CASE WHEN json_valid(config_json) THEN json_extract(config_json,'$.transport') IS transport ELSE 0 END`,
    ),
    check(
      "mcp_registration_retired_at",
      sql`retired_at IS NULL OR (typeof(retired_at)='integer' AND retired_at>=created_at)`,
    ),
  ],
);

export const mcpServerProcess = sqliteTable(
  "mcp_server_process",
  {
    id: text("id").primaryKey().notNull(),
    registrationId: text("registration_id").notNull(),
    registrationRevision: integer("registration_revision").notNull(),
    projectId: text("project_id").notNull(),
    machineId: text("machine_id").notNull(),
    transport: text("transport", { enum: ["stdio", "streamableHttp"] }).notNull(),
    configHash: text("config_hash").notNull(),
    workerIncarnationId: text("worker_incarnation_id").notNull(),
    launchNonce: text("launch_nonce").notNull(),
    pid: integer("pid"),
    processStartedAt: integer("process_started_at"),
    endpoint: text("endpoint"),
    state: text("state", {
      enum: ["starting", "running", "stopping", "exited", "failed", "lost"],
    }).notNull(),
    stateRevision: integer("state_revision").notNull(),
    stateHash: text("state_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    lastObservedAt: integer("last_observed_at").notNull(),
    endedAt: integer("ended_at"),
    exitCode: integer("exit_code"),
    endReason: text("end_reason"),
  },
  (t) => [
    foreignKey({
      columns: [t.registrationId, t.registrationRevision, t.projectId, t.machineId],
      foreignColumns: [
        mcpServerRegistration.id,
        mcpServerRegistration.revision,
        mcpServerRegistration.projectId,
        mcpServerRegistration.machineId,
      ],
    }),
    uniqueIndex("mcp_process_session_identity_unique").on(
      t.id,
      t.registrationId,
      t.registrationRevision,
      t.projectId,
      t.machineId,
      t.transport,
      t.workerIncarnationId,
    ),
    mcpInteger("registration_revision", 1),
    mcpInteger("state_revision", 1),
    mcpInteger("created_at", 0),
    mcpInteger("last_observed_at", 0),
    mcpHash("state_hash"),
    mcpHash("config_hash"),
    check(
      "mcp_process_started_at_integer",
      sql`process_started_at IS NULL OR (typeof(process_started_at)='integer' AND process_started_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check(
      "mcp_ended_at_integer",
      sql`ended_at IS NULL OR (typeof(ended_at)='integer' AND ended_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check(
      "mcp_process_pid",
      sql`pid IS NULL OR (typeof(pid)='integer' AND pid BETWEEN 1 AND 9007199254740991)`,
    ),
    check(
      "mcp_process_exit_code",
      sql`exit_code IS NULL OR (typeof(exit_code)='integer' AND exit_code BETWEEN -9007199254740991 AND 9007199254740991)`,
    ),
    check("mcp_process_transport", sql`transport IN ('stdio','streamableHttp')`),
    check(
      "mcp_process_state",
      sql`state IN ('starting','running','stopping','exited','failed','lost')`,
    ),
    check("mcp_process_endpoint", sql`transport='streamableHttp' OR endpoint IS NULL`),
    check(
      "mcp_process_running",
      sql`state<>'running' OR (pid IS NOT NULL OR (transport='streamableHttp' AND endpoint IS NOT NULL))`,
    ),
    check(
      "mcp_process_lifecycle",
      sql`(state IN ('starting','running','stopping') AND ended_at IS NULL AND end_reason IS NULL AND exit_code IS NULL) OR (state IN ('exited','failed','lost') AND ended_at IS NOT NULL AND end_reason IS NOT NULL)`,
    ),
    check(
      "mcp_process_end_reason",
      sql`end_reason IS NULL OR end_reason IN ('owner_stopped','spawn_failed','exited','crashed','unreachable','worker_lost','config_retired')`,
    ),
  ],
);

export const mcpSession = sqliteTable(
  "mcp_session",
  {
    id: text("id").primaryKey().notNull(),
    processId: text("process_id").notNull(),
    projectId: text("project_id").notNull(),
    environmentId: text("environment_id").notNull(),
    /** Transport and registration scope: MCP processes stay keyed by Machine. */
    machineId: text("machine_id").notNull(),
    registrationId: text("registration_id").notNull(),
    registrationRevision: integer("registration_revision").notNull(),
    transport: text("transport", { enum: ["stdio", "streamableHttp"] }).notNull(),
    configHash: text("config_hash").notNull(),
    workerIncarnationId: text("worker_incarnation_id").notNull(),
    runId: text("run_id").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    grantId: text("grant_id").notNull(),
    chatId: text("chat_id").notNull(),
    openRequestId: text("open_request_id").notNull(),
    openHash: text("open_hash").notNull(),
    state: text("state", {
      enum: ["connecting", "connected", "disconnected", "failed", "closed"],
    }).notNull(),
    createdAt: integer("created_at").notNull(),
    attachedAt: integer("attached_at"),
    connectedAt: integer("connected_at"),
    endedAt: integer("ended_at"),
    endReason: text("end_reason"),
    protocolVersion: text("protocol_version"),
    clientHighWater: integer("client_high_water").notNull(),
    workerAckClientSeq: integer("worker_ack_client_seq").notNull(),
    serverHighWater: integer("server_high_water").notNull(),
    hostAckServerSeq: integer("host_ack_server_seq").notNull(),
    workerStateRevision: integer("worker_state_revision").notNull(),
    workerStateHash: text("worker_state_hash"),
    workerDetachedAt: integer("worker_detached_at"),
    fenceMutationId: text("fence_mutation_id"),
    workerConnectionGeneration: integer("worker_connection_generation").notNull(),
    serverBootId: text("server_boot_id").notNull(),
    workerAttemptId: text("worker_attempt_id").notNull(),
  },
  (t) => [
    uniqueIndex("mcp_session_open_unique").on(t.grantId, t.openRequestId),
    uniqueIndex("mcp_session_process_unique")
      .on(t.processId)
      .where(sql`${t.state} IN ('connecting','connected')`),
    uniqueIndex("mcp_session_frame_identity_unique").on(
      t.id,
      t.projectId,
      t.machineId,
      t.authorizationGeneration,
      t.holderInstanceId,
      t.processId,
    ),
    foreignKey({
      columns: [
        t.processId,
        t.registrationId,
        t.registrationRevision,
        t.projectId,
        t.machineId,
        t.transport,
        t.workerIncarnationId,
      ],
      foreignColumns: [
        mcpServerProcess.id,
        mcpServerProcess.registrationId,
        mcpServerProcess.registrationRevision,
        mcpServerProcess.projectId,
        mcpServerProcess.machineId,
        mcpServerProcess.transport,
        mcpServerProcess.workerIncarnationId,
      ],
    }),
    foreignKey({
      columns: [t.projectId, t.environmentId, t.authorizationGeneration],
      foreignColumns: [
        leaseAuthorization.projectId,
        leaseAuthorization.environmentId,
        leaseAuthorization.generation,
      ],
    }),
    foreignKey({
      columns: [t.runId, t.holderInstanceId, t.projectId, t.chatId],
      foreignColumns: [agentRun.id, agentRun.instanceId, agentRun.projectId, agentRun.chatId],
    }),
    foreignKey({
      columns: [t.grantId, t.runId, t.holderInstanceId, t.projectId, t.chatId],
      foreignColumns: [
        remoteToolGrant.id,
        remoteToolGrant.runId,
        remoteToolGrant.instanceId,
        remoteToolGrant.projectId,
        remoteToolGrant.chatId,
      ],
    }),
    foreignKey({
      columns: [t.machineId, t.workerConnectionGeneration, t.serverBootId, t.workerAttemptId],
      foreignColumns: [
        machineConnection.machineId,
        machineConnection.generation,
        machineConnection.bootId,
        machineConnection.attemptId,
      ],
    }),
    mcpInteger("registration_revision", 1),
    mcpInteger("worker_connection_generation", 1),
    mcpInteger("authorization_generation", 0),
    mcpInteger("created_at", 0),
    mcpInteger("client_high_water", 0),
    mcpInteger("worker_ack_client_seq", 0),
    mcpInteger("server_high_water", 0),
    mcpInteger("host_ack_server_seq", 0),
    mcpInteger("worker_state_revision", 0),
    mcpHash("config_hash"),
    mcpHash("open_hash"),
    check(
      "mcp_attached_at_integer",
      sql`attached_at IS NULL OR (typeof(attached_at)='integer' AND attached_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check(
      "mcp_connected_at_integer",
      sql`connected_at IS NULL OR (typeof(connected_at)='integer' AND connected_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check(
      "mcp_ended_at_integer",
      sql`ended_at IS NULL OR (typeof(ended_at)='integer' AND ended_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check(
      "mcp_worker_detached_at_integer",
      sql`worker_detached_at IS NULL OR (typeof(worker_detached_at)='integer' AND worker_detached_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check("mcp_session_transport", sql`transport IN ('stdio','streamableHttp')`),
    check(
      "mcp_session_state",
      sql`state IN ('connecting','connected','disconnected','failed','closed')`,
    ),
    check(
      "mcp_session_cursors",
      sql`worker_ack_client_seq<=client_high_water AND host_ack_server_seq<=server_high_water`,
    ),
    check(
      "mcp_session_protocol",
      sql`protocol_version IS NULL OR length(protocol_version) BETWEEN 1 AND 64`,
    ),
    check("mcp_session_attached", sql`attached_at IS NULL OR attached_at>=created_at`),
    check(
      "mcp_session_connected",
      sql`connected_at IS NULL OR (attached_at IS NOT NULL AND connected_at>=attached_at AND protocol_version IS NOT NULL)`,
    ),
    check("mcp_session_connecting", sql`state<>'connecting' OR connected_at IS NULL`),
    check("mcp_session_connected_state", sql`state<>'connected' OR connected_at IS NOT NULL`),
    check(
      "mcp_session_lifecycle",
      sql`(state IN ('connecting','connected') AND ended_at IS NULL AND end_reason IS NULL) OR (state IN ('disconnected','failed','closed') AND ended_at IS NOT NULL AND (connected_at IS NULL OR ended_at>=connected_at) AND end_reason IS NOT NULL)`,
    ),
    check(
      "mcp_session_end_reason",
      sql`end_reason IS NULL OR end_reason IN ('client_closed','grant_expired','run_ended','authorization_revoked','target_lost','worker_lost','transport_error','overflow','timeout')`,
    ),
    check(
      "mcp_session_worker_state",
      sql`(worker_state_revision=0 AND worker_state_hash IS NULL) OR (worker_state_revision>0 AND worker_state_hash IS NOT NULL AND length(worker_state_hash)=64 AND worker_state_hash NOT GLOB '*[^0-9a-f]*')`,
    ),
  ],
);

export const mcpFrame = sqliteTable(
  "mcp_frame",
  {
    id: text("id").primaryKey().notNull(),
    sessionId: text("session_id").notNull(),
    projectId: text("project_id").notNull(),
    machineId: text("machine_id").notNull(),
    authorizationGeneration: integer("authorization_generation").notNull(),
    holderInstanceId: text("holder_instance_id").notNull(),
    processId: text("process_id").notNull(),
    direction: text("direction", { enum: ["client_to_server", "server_to_client"] }).notNull(),
    seq: integer("seq").notNull(),
    payloadBase64: text("payload_base64"),
    payloadBytes: integer("payload_bytes").notNull(),
    payloadHash: text("payload_hash").notNull(),
    state: text("state", { enum: ["queued", "sent", "acked", "dropped", "unknown"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    sentAt: integer("sent_at"),
    terminalAt: integer("terminal_at"),
    dispositionReason: text("disposition_reason"),
  },
  (t) => [
    uniqueIndex("mcp_frame_sequence_unique").on(t.sessionId, t.direction, t.seq),
    foreignKey({
      columns: [
        t.sessionId,
        t.projectId,
        t.machineId,
        t.authorizationGeneration,
        t.holderInstanceId,
        t.processId,
      ],
      foreignColumns: [
        mcpSession.id,
        mcpSession.projectId,
        mcpSession.machineId,
        mcpSession.authorizationGeneration,
        mcpSession.holderInstanceId,
        mcpSession.processId,
      ],
    }),
    mcpInteger("authorization_generation", 0),
    mcpInteger("created_at", 0),
    mcpInteger("expires_at", 0),
    mcpInteger("seq", 1),
    mcpInteger("payload_bytes", 1),
    check(
      "mcp_sent_at_integer",
      sql`sent_at IS NULL OR (typeof(sent_at)='integer' AND sent_at BETWEEN 0 AND 9007199254740991)`,
    ),
    check(
      "mcp_terminal_at_integer",
      sql`terminal_at IS NULL OR (typeof(terminal_at)='integer' AND terminal_at BETWEEN 0 AND 9007199254740991)`,
    ),
    mcpHash("payload_hash"),
    check("mcp_frame_direction", sql`direction IN ('client_to_server','server_to_client')`),
    check("mcp_frame_state", sql`state IN ('queued','sent','acked','dropped','unknown')`),
    check("mcp_frame_bytes", sql`payload_bytes BETWEEN 1 AND 131072`),
    check(
      "mcp_frame_base64",
      sql`payload_base64 IS NULL OR (length(payload_base64) BETWEEN 4 AND 174764 AND length(payload_base64)%4=0 AND payload_base64 NOT GLOB '*[^A-Za-z0-9+/=]*')`,
    ),
    check(
      "mcp_frame_payload_live",
      sql`state NOT IN ('queued','sent') OR payload_base64 IS NOT NULL`,
    ),
    check("mcp_frame_expires", sql`expires_at>created_at`),
    check("mcp_frame_sent_at", sql`sent_at IS NULL OR sent_at>=created_at`),
    check(
      "mcp_frame_lifecycle",
      sql`(state IN ('queued','sent') AND terminal_at IS NULL AND disposition_reason IS NULL) OR (state='acked' AND terminal_at IS NOT NULL AND disposition_reason IS NULL) OR (state IN ('dropped','unknown') AND terminal_at IS NOT NULL AND disposition_reason IS NOT NULL)`,
    ),
    check(
      "mcp_frame_disposition",
      sql`disposition_reason IS NULL OR disposition_reason IN ('authorization_revoked','expired','client_closed','worker_lost','overflow','transport_error')`,
    ),
    check("mcp_frame_queued", sql`state<>'queued' OR sent_at IS NULL`),
    check("mcp_frame_sent", sql`state NOT IN ('sent','acked') OR sent_at IS NOT NULL`),
  ],
);

export const channelConfig = sqliteTable(
  "channel_config",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    kind: text("kind").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    settings: text("settings", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    secrets: text("secrets", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    revision: integer("revision").notNull().default(0),
    updatedAtMs: integer("updated_at_ms").notNull(),
    updatedByHumanId: text("updated_by_human_id").references(() => user.id),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.kind] }),
    check("channel_config_enabled_check", sql`${table.enabled} in (0,1)`),
    check("channel_config_revision_check", sql`${table.revision} >= 0`),
    check("channel_config_settings_json_check", sql`json_valid(${table.settings})`),
    check("channel_config_secrets_json_check", sql`json_valid(${table.secrets})`),
  ],
);

export const memoryConfig = sqliteTable(
  "memory_config",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    provider: text("provider").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    settings: text("settings", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    secrets: text("secrets", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    revision: integer("revision").notNull().default(0),
    updatedAtMs: integer("updated_at_ms").notNull(),
    updatedByHumanId: text("updated_by_human_id").references(() => user.id),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.provider] }),
    check("memory_config_enabled_check", sql`${table.enabled} in (0,1)`),
    check("memory_config_revision_check", sql`${table.revision} >= 0`),
    check("memory_config_settings_json_check", sql`json_valid(${table.settings})`),
    check("memory_config_secrets_json_check", sql`json_valid(${table.secrets})`),
  ],
);

export const memoryInstall = sqliteTable(
  "memory_install",
  {
    component: text("component").primaryKey(),
    version: text("version").notNull(),
    status: text("status", { enum: ["missing", "installing", "ready", "failed"] }).notNull(),
    error: text("error"),
    updatedAtMs: integer("updated_at_ms").notNull(),
  },
  (table) => [
    check(
      "memory_install_status_check",
      sql`${table.status} in ('missing','installing','ready','failed')`,
    ),
  ],
);

export const feishuIdentitySlot = sqliteTable(
  "feishu_identity_slot",
  {
    humanId: text("human_id")
      .notNull()
      .references(() => user.id),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    revision: integer("revision").notNull().default(0),
    appId: text("app_id"),
    tenantKey: text("tenant_key"),
    openId: text("open_id"),
    nickname: text("nickname"),
  },
  (t) => [
    primaryKey({ columns: [t.humanId, t.projectId] }),
    uniqueIndex("feishu_identity_active_unique").on(t.appId, t.tenantKey, t.openId),
    check("feishu_slot_revision", sql`${t.revision} >= 0`),
    check(
      "feishu_slot_identity",
      sql`(${t.appId} IS NULL AND ${t.tenantKey} IS NULL AND ${t.openId} IS NULL) OR (${t.appId} IS NOT NULL AND ${t.tenantKey} IS NOT NULL AND ${t.openId} IS NOT NULL AND length(${t.appId}) > 0 AND length(${t.tenantKey}) > 0 AND length(${t.openId}) > 0)`,
    ),
  ],
);

export const feishuChallenge = sqliteTable(
  "feishu_challenge",
  {
    hash: text("hash").primaryKey(),
    /** 绑定页要能跨刷新回读，所以存明文；生存期 10 分钟，成功即作废。 */
    code: text("code").notNull(),
    humanId: text("human_id").notNull(),
    revision: integer("revision").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    chatId: text("chat_id").notNull(),
    expiresAtMs: integer("expires_at_ms").notNull(),
    consumedAtMs: integer("consumed_at_ms"),
  },
  (t) => [
    foreignKey({
      columns: [t.humanId, t.projectId],
      foreignColumns: [feishuIdentitySlot.humanId, feishuIdentitySlot.projectId],
    }),
    foreignKey({ columns: [t.chatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
  ],
);

export const feishuRoute = sqliteTable(
  "feishu_route",
  {
    id: text("id").primaryKey(),
    humanId: text("human_id").notNull(),
    revision: integer("revision").notNull(),
    appId: text("app_id").notNull(),
    tenantKey: text("tenant_key").notNull(),
    openId: text("open_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    chatId: text("chat_id").notNull(),
    openedAtMs: integer("opened_at_ms").notNull().default(0),
    closedAtMs: integer("closed_at_ms"),
  },
  (t) => [
    foreignKey({ columns: [t.chatId, t.projectId], foreignColumns: [chat.id, chat.projectId] }),
    foreignKey({
      columns: [t.humanId, t.projectId],
      foreignColumns: [feishuIdentitySlot.humanId, feishuIdentitySlot.projectId],
    }),
    uniqueIndex("feishu_route_generation_unique").on(t.humanId, t.projectId, t.revision),
    uniqueIndex("feishu_route_active_unique")
      .on(t.humanId, t.projectId)
      .where(sql`${t.closedAtMs} IS NULL`),
  ],
);

export const feishuConnectionEpoch = sqliteTable(
  "feishu_connection_epoch",
  {
    id: text("id").primaryKey(),
    appId: text("app_id").notNull(),
    openedAtMs: integer("opened_at_ms").notNull(),
    openedBy: text("opened_by", { enum: ["ready", "reconnected"] }).notNull(),
    closedAtMs: integer("closed_at_ms"),
  },
  (t) => [
    uniqueIndex("feishu_epoch_active_unique")
      .on(t.appId)
      .where(sql`${t.closedAtMs} IS NULL`),
    check("feishu_epoch_reason", sql`${t.openedBy} IN ('ready','reconnected')`),
  ],
);

export const feishuInboundReceipt = sqliteTable(
  "feishu_inbound_receipt",
  {
    appId: text("app_id").notNull(),
    platformMessageId: text("platform_message_id").notNull(),
    routeId: text("route_id")
      .notNull()
      .references(() => feishuRoute.id),
    epochId: text("epoch_id")
      .notNull()
      .references(() => feishuConnectionEpoch.id),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id),
    createdAtMs: integer("created_at_ms").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.platformMessageId] }),
    uniqueIndex("feishu_receipt_message_unique").on(t.messageId),
  ],
);

export const channelDelivery = sqliteTable(
  "channel_delivery",
  {
    id: text("id").primaryKey(),
    adapter: text("adapter").notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id),
    route: text("route", { mode: "json" })
      .$type<import("../contracts/channel").ChannelRoute>()
      .notNull(),
    envelope: text("envelope", { mode: "json" })
      .$type<import("../contracts/channel").ChannelEnvelope>()
      .notNull(),
    state: text("state", {
      enum: ["ready", "armed", "accepted", "suppressed", "failed", "uncertain"],
    }).notNull(),
    uuid: text("uuid").notNull(),
    attempts: integer("attempts").notNull().default(0),
    createdAtMs: integer("created_at_ms").notNull(),
    dueAtMs: integer("due_at_ms").notNull(),
    deadlineMs: integer("deadline_ms").notNull(),
    platformMessageId: text("platform_message_id"),
    error: text("error"),
  },
  (t) => [
    uniqueIndex("channel_delivery_source_unique").on(t.adapter, t.messageId),
    index("channel_delivery_due_idx").on(t.adapter, t.state, t.dueAtMs),
    check(
      "channel_delivery_state",
      sql`${t.state} IN ('ready','armed','accepted','suppressed','failed','uncertain')`,
    ),
    check("channel_delivery_attempts", sql`${t.attempts} >= 0 AND ${t.attempts} <= 3`),
  ],
);

export const channelAttempt = sqliteTable(
  "channel_attempt",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id")
      .notNull()
      .references(() => channelDelivery.id),
    number: integer("number").notNull(),
    armedAtMs: integer("armed_at_ms").notNull(),
    outcome: text("outcome", {
      enum: ["armed", "accepted", "not_accepted", "suppressed", "uncertain"],
    }).notNull(),
    code: text("code"),
    platformMessageId: text("platform_message_id"),
  },
  (t) => [
    uniqueIndex("channel_attempt_number_unique").on(t.deliveryId, t.number),
    check(
      "channel_attempt_outcome",
      sql`${t.outcome} IN ('armed','accepted','not_accepted','suppressed','uncertain')`,
    ),
  ],
);

export const channelActionGrant = sqliteTable("channel_action_grant", {
  tokenHash: text("token_hash").primaryKey(),
  deliveryId: text("delivery_id")
    .notNull()
    .references(() => channelDelivery.id),
  action: text("action", { mode: "json" })
    .$type<import("../contracts/channel").ChannelNativeAction>()
    .notNull(),
  expiresAtMs: integer("expires_at_ms").notNull(),
});

export const channelActionReceipt = sqliteTable("channel_action_receipt", {
  tokenHash: text("token_hash")
    .primaryKey()
    .references(() => channelActionGrant.tokenHash),
  result: text("result", { mode: "json" })
    .$type<import("../contracts/channel").ChannelActionResult>()
    .notNull(),
  consumedAtMs: integer("consumed_at_ms").notNull(),
});

export const feishuConnectionLease = sqliteTable("feishu_connection_lease", {
  appId: text("app_id").primaryKey(),
  holder: text("holder").notNull(),
  expiresAtMs: integer("expires_at_ms").notNull(),
});

export const approvalCard = sqliteTable(
  "approval_card",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    chatId: text("chat_id").notNull(),
    systemEventId: text("system_event_id").references(() => systemCollabEvent.id),
    anchorMessageId: text("anchor_message_id").notNull(),
    authorProfileId: text("author_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    authorInstanceId: text("author_instance_id").notNull(),
    authorRunId: text("author_run_id")
      .notNull()
      .references(() => agentRun.id),
    kind: text("kind", { enum: ["blocking", "answer_needed", "report"] }).notNull(),
    status: text("status", {
      enum: [
        "waiting",
        "pending",
        "unread",
        "answered",
        "read",
        "canceled",
        "timed_out",
        "interrupted",
        "archived",
      ],
    }).notNull(),
    resolution: text("resolution", {
      enum: ["answered", "read", "canceled", "timed_out", "interrupted"],
    }),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    questions: text("questions", { mode: "json" })
      .$type<import("../contracts/approval-card").ApprovalQuestion[]>()
      .notNull(),
    timeoutMessage: text("timeout_message"),
    deadlineAt: integer("deadline_at", { mode: "timestamp_ms" }),
    latestAnswerRevision: integer("latest_answer_revision").notNull().default(0),
    stateRevision: integer("state_revision").notNull().default(1),
    archiveAt: integer("archive_at", { mode: "timestamp_ms" }),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    canceledAt: integer("canceled_at", { mode: "timestamp_ms" }),
    canceledByKind: text("canceled_by_kind", { enum: ["human", "agent"] }),
    canceledById: text("canceled_by_id"),
    cancelReason: text("cancel_reason"),
    interruptedReason: text("interrupted_reason"),
    interruptedByMessageId: text("interrupted_by_message_id"),
    hiddenFromDashboard: integer("hidden_from_dashboard", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("approval_card_anchor_unique").on(table.anchorMessageId),
    uniqueIndex("approval_card_id_project_unique").on(table.id, table.projectId),
    index("approval_card_project_status_idx").on(table.projectId, table.status),
    index("approval_card_chat_idx").on(table.chatId, table.createdAt),
    index("approval_card_author_run_idx").on(table.authorRunId),
    index("approval_card_deadline_idx").on(table.status, table.deadlineAt),
    index("approval_card_archive_idx").on(table.status, table.archiveAt),
    foreignKey({
      columns: [table.chatId, table.projectId],
      foreignColumns: [chat.id, chat.projectId],
    }),
    foreignKey({
      columns: [table.anchorMessageId, table.chatId],
      foreignColumns: [message.id, message.chatId],
    }),
    foreignKey({
      columns: [table.authorInstanceId, table.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    check(
      "approval_card_kind_check",
      sql`${table.kind} in ('blocking', 'answer_needed', 'report')`,
    ),
    check(
      "approval_card_status_check",
      sql`${table.status} in ('waiting','pending','unread','answered','read','canceled','timed_out','interrupted','archived')`,
    ),
    check(
      "approval_card_resolution_check",
      sql`${table.resolution} is null or ${table.resolution} in ('answered','read','canceled','timed_out','interrupted')`,
    ),
    check(
      "approval_card_revision_check",
      sql`typeof(${table.latestAnswerRevision}) = 'integer' and ${table.latestAnswerRevision} >= 0 and typeof(${table.stateRevision}) = 'integer' and ${table.stateRevision} >= 1`,
    ),
    check(
      "approval_card_cancel_check",
      sql`${table.canceledByKind} is null or ${table.canceledByKind} in ('human','agent')`,
    ),
    check(
      "approval_card_timeout_shape_check",
      sql`(${table.deadlineAt} is null) or (${table.kind} = 'blocking')`,
    ),
  ],
);

export const approvalAnswerRevision = sqliteTable(
  "approval_answer_revision",
  {
    id: text("id").primaryKey(),
    cardId: text("card_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    revision: integer("revision").notNull(),
    answers: text("answers", { mode: "json" })
      .$type<import("../contracts/approval-card").ApprovalAnswerItem[]>()
      .notNull(),
    submittedBy: text("submitted_by")
      .notNull()
      .references(() => user.id),
    submittedAt: integer("submitted_at", { mode: "timestamp_ms" }).notNull(),
    messageId: text("message_id").references(() => message.id),
    editSessionId: text("edit_session_id"),
  },
  (table) => [
    uniqueIndex("approval_answer_revision_unique").on(table.cardId, table.revision),
    uniqueIndex("approval_answer_message_unique")
      .on(table.messageId)
      .where(sql`${table.messageId} is not null`),
    index("approval_answer_card_idx").on(table.cardId, table.revision),
    foreignKey({
      columns: [table.cardId, table.projectId],
      foreignColumns: [approvalCard.id, approvalCard.projectId],
    }),
    check(
      "approval_answer_revision_check",
      sql`typeof(${table.revision}) = 'integer' and ${table.revision} >= 1`,
    ),
  ],
);

export const approvalEditSession = sqliteTable(
  "approval_edit_session",
  {
    id: text("id").primaryKey(),
    cardId: text("card_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    state: text("state", { enum: ["active", "ended"] }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    endedAt: integer("ended_at", { mode: "timestamp_ms" }),
    endReason: text("end_reason", {
      enum: ["submitted", "exited", "idle", "canceled", "archived"],
    }),
    baseRevision: integer("base_revision").notNull(),
  },
  (table) => [
    uniqueIndex("approval_edit_session_active_unique")
      .on(table.cardId)
      .where(sql`${table.state} = 'active'`),
    index("approval_edit_session_card_idx").on(table.cardId, table.state),
    index("approval_edit_session_expiry_idx").on(table.state, table.expiresAt),
    foreignKey({
      columns: [table.cardId, table.projectId],
      foreignColumns: [approvalCard.id, approvalCard.projectId],
    }),
    check("approval_edit_session_state_check", sql`${table.state} in ('active','ended')`),
    check(
      "approval_edit_session_reason_check",
      sql`${table.endReason} is null or ${table.endReason} in ('submitted','exited','idle','canceled','archived')`,
    ),
    check(
      "approval_edit_session_base_check",
      sql`typeof(${table.baseRevision}) = 'integer' and ${table.baseRevision} >= 1`,
    ),
    check("approval_edit_session_time_check", sql`${table.expiresAt} >= ${table.startedAt}`),
  ],
);

export const approvalReadMarker = sqliteTable(
  "approval_read_marker",
  {
    cardId: text("card_id")
      .notNull()
      .references(() => approvalCard.id),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    readAt: integer("read_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.cardId, table.userId] })],
);

export const approvalDelivery = sqliteTable(
  "approval_delivery",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    cardId: text("card_id").notNull(),
    kind: text("kind", { enum: ["blocking_outcome", "answer_result"] }).notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    revision: integer("revision").notNull().default(0),
    targetProfileId: text("target_profile_id")
      .notNull()
      .references(() => agentProfile.id),
    targetInstanceId: text("target_instance_id").notNull(),
    targetChatId: text("target_chat_id").notNull(),
    messageId: text("message_id").references(() => message.id),
    outcome: text("outcome", { mode: "json" }).$type<Record<string, unknown> | null>(),
    state: text("state", {
      enum: ["pending", "claimed", "bound", "delivered", "attention", "canceled"],
    })
      .notNull()
      .default("pending"),
    reason: text("reason"),
    fallbackWake: integer("fallback_wake", { mode: "boolean" }).notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
    claimRunId: text("claim_run_id").references(() => agentRun.id),
    claimExpiresAt: integer("claim_expires_at", { mode: "timestamp_ms" }),
    runId: text("run_id").references(() => agentRun.id),
    deliveredVia: text("delivered_via", { enum: ["tool_result", "chat_input"] }),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("approval_delivery_dedupe_unique").on(table.dedupeKey),
    uniqueIndex("approval_delivery_message_unique")
      .on(table.messageId)
      .where(sql`${table.messageId} is not null`),
    index("approval_delivery_card_idx").on(table.cardId, table.revision),
    index("approval_delivery_state_idx").on(table.state, table.nextAttemptAt),
    index("approval_delivery_claim_idx").on(table.state, table.claimExpiresAt),
    foreignKey({
      columns: [table.cardId, table.projectId],
      foreignColumns: [approvalCard.id, approvalCard.projectId],
    }),
    foreignKey({
      columns: [table.targetInstanceId, table.projectId],
      foreignColumns: [agentInstance.id, agentInstance.projectId],
    }),
    check(
      "approval_delivery_kind_check",
      sql`${table.kind} in ('blocking_outcome','answer_result')`,
    ),
    check(
      "approval_delivery_state_check",
      sql`${table.state} in ('pending','claimed','bound','delivered','attention','canceled')`,
    ),
    check(
      "approval_delivery_via_check",
      sql`${table.deliveredVia} is null or ${table.deliveredVia} in ('tool_result','chat_input')`,
    ),
    check(
      "approval_delivery_revision_check",
      sql`typeof(${table.revision}) = 'integer' and ${table.revision} >= 0`,
    ),
    check("approval_delivery_attempts_check", sql`${table.attempts} >= 0`),
  ],
);
