import { waitForDelegationStart } from "../domain/delegation-start";
import { coordinateCrewResource } from "./crew-resource-coordinator";
import { CrewResourceError } from "../domain/crew-resource";
import { assistantCallSchema } from "../contracts/assistant";
import {
  assistantPrincipal,
  assistantBrainPrincipal,
  dispatchAssistantCall,
  dispatchAssistantBrainCall,
} from "../domain/assistant";
import {
  assistantBrainControlInputSchema,
  assistantBrainControlResponseSchema,
  assistantBrainSubmitInputSchema,
  assistantBrainSubmitResponseSchema,
} from "../contracts/assistant-brain";
import { dispatchAssistantBrainControl } from "../domain/assistant-brain-foreground";
import {
  getAssistantBrainAttemptRuntime,
  resolveAssistantBrainContextSteerSequence,
  recordAssistantBrainSubmission,
} from "../domain/assistant-brain-runtime";
import { readRunActivity } from "./pi-host/run-activity";
import { randomBytes } from "node:crypto";
import { and, eq, isNull, lt } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import {
  remoteAgentRequestSchema,
  taskGetResponseSchema,
  taskListResponseSchema,
  taskMutateResponseSchema,
  chatGetResponseSchema,
  chatSendResponseSchema,
  readChatResponseSchema,
  threadCreateResponseSchema,
  threadSendBackResponseSchema,
} from "../contracts/remote";
import type { RemoteToolGrant } from "../contracts/remote";
import { toAppError } from "../contracts/result";
import { db, sqlite } from "../db";
import {
  agentInstance,
  agentProfile,
  agentRun,
  assistantBrain,
  assistantBrainAttempt,
  assistantBrainTask,
  assistantBrainToolGrant,
  chat,
  chatEffectiveMember,
  project,
  projectMember,
  remoteToolGrant,
} from "../db/schema";
import type { ProjectContext } from "../domain/access";
import { getInfoHub } from "../domain/info-hub";
import { CollabError, createCollab, sendCollab } from "../domain/collab";
import type { CollabCreateInput, CollabSendInput } from "../contracts/collab";
import { reportLeaseWaitTimeout } from "../domain/fault-store";
import { getTaskDetail, getTasksForChat, mutateTask } from "../domain/task";
import {
  awaitApprovalCard,
  cancelApprovalCardByAgent,
  createApprovalCard,
  getApprovalCardForAgent,
} from "../domain/approval-card";
import {
  approvalAwaitResponseSchema,
  approvalCancelResponseSchema,
  approvalCreateResponseSchema,
  approvalGetResponseSchema,
} from "../contracts/approval-card";
import {
  blockDelegation,
  cancelDelegation,
  completeDelegation,
  dispatchDelegation,
  listCrewDelegations,
  sendDelegationInput,
} from "../domain/delegation";
import { crewMutateResponseSchema, delegationMutateResponseSchema } from "../contracts/delegation";
import { listMessages, sendMessage } from "../domain/chat";
import { createThread, readChat, sendThreadBack } from "../domain/thread";
import { getChatSession } from "../domain/chat-session";
import { hashCredential } from "../domain/machine";
import { config } from "../lib/config";
import {
  acquireLease,
  cancelLeaseEscrow,
  claimLease,
  escrowLease,
  getLease,
  grantLease,
  handoffLease,
  releaseLease,
  revokeLeaseGrant,
} from "./lease";
import type { AgentRemoteContext } from "./lease";
import {
  mcpCatalogGet,
  mcpSessionClose,
  mcpSessionExchange,
  mcpSessionOpen,
  parseMcpExchange,
} from "./mcp-relay";
import type { PiSessionProcess } from "./pi-host/process";
import {
  enqueueCancellation,
  getExecution,
  listHolderExecutions,
  readExecutionLog,
  requestExecution,
  RemoteError,
} from "./remote";
import { machineRuntimeContext, runtimeSnapshot } from "./runtime";

type RuntimeContext = { bootId: string; requestId: string; now: Date };
type LiveGrant = { runId: string; bootId: string; process: PiSessionProcess };
// Process-scoped, server-only identity registry. SQL alone cannot revive a grant after restart.
const scope = globalThis as typeof globalThis & { sproutRemoteGrants?: Map<string, LiveGrant> };
const registry = (scope.sproutRemoteGrants ??= new Map());
const GRANT_TTL_MS = 15 * 60 * 1000;
const BRAIN_GRANT_TTL_MS = 30 * 60 * 1000;
type LiveBrainGrant = {
  grantId: string;
  attemptId: string;
  bootId: string;
  process: PiSessionProcess;
};
const brainScope = globalThis as typeof globalThis & {
  sproutAssistantBrainGrants?: Map<string, LiveBrainGrant>;
};
const brainRegistry = (brainScope.sproutAssistantBrainGrants ??= new Map());
function actor(runId: string) {
  const run = db.select().from(agentRun).where(eq(agentRun.id, runId)).get();
  const instance =
    run && db.select().from(agentInstance).where(eq(agentInstance.id, run.instanceId)).get();
  const owner = run && db.select().from(project).where(eq(project.id, run.projectId)).get();
  if (
    !run ||
    !instance ||
    !owner ||
    instance.projectId !== run.projectId ||
    instance.chatId !== run.chatId ||
    !db
      .select()
      .from(chatEffectiveMember)
      // 与 sendMessage 同源。DM 历史成员仍在视图里，d19 要求同时保有 Project 参与权。
      .innerJoin(
        projectMember,
        and(
          eq(projectMember.projectId, chatEffectiveMember.projectId),
          eq(projectMember.agentProfileId, chatEffectiveMember.memberId),
        ),
      )
      .where(
        and(
          eq(chatEffectiveMember.projectId, run.projectId),
          eq(chatEffectiveMember.chatId, run.chatId),
          eq(chatEffectiveMember.memberKind, "agent"),
          eq(chatEffectiveMember.memberId, instance.agentProfileId),
        ),
      )
      .get()
  )
    throw new RemoteError("remote_run_inactive");
  return { run, instance, owner };
}
export function issueRemoteToolGrant(
  runId: string,
  process: PiSessionProcess,
  ctx: RuntimeContext,
): RemoteToolGrant {
  const snapshot = runtimeSnapshot();
  if (!snapshot.ready || snapshot.bootId !== ctx.bootId || !process.pid)
    throw new RemoteError("remote_run_inactive");
  const secret = randomBytes(32).toString("base64url");
  const grant = sqlite
    .transaction(() => {
      const { run, instance, owner } = actor(runId);
      const purpose =
        db.select().from(agentProfile).where(eq(agentProfile.id, instance.agentProfileId)).get()
          ?.purpose ?? "worker";
      if (purpose === "assistant") {
        const was = run.status;
        if (was === "running") assistantPrincipal(run.id, owner.createdBy, ctx.requestId);
      }
      if (run.status !== "queued" && run.status !== "running")
        throw new RemoteError("remote_run_inactive");
      if (db.select().from(remoteToolGrant).where(eq(remoteToolGrant.runId, runId)).get())
        throw new RemoteError("remote_request_conflict");
      const id = newId(ID_PREFIXES.remoteToolGrant),
        expiresAt = new Date(ctx.now.getTime() + GRANT_TTL_MS);
      db.insert(remoteToolGrant)
        .values({
          id,
          purpose,
          secretHash: hashCredential(secret),
          userId: owner.createdBy,
          projectId: run.projectId,
          chatId: run.chatId,
          instanceId: run.instanceId,
          runId,
          issuedAt: ctx.now,
          expiresAt,
        })
        .run();
      return { id, projectId: run.projectId, expiresAt };
    })
    .immediate();
  // The run adapter owns PiSessionProcess.onDispose and calls revoke synchronously
  // on failure/abort/close. Keeping the exact process here prevents a replacement
  // runner from sharing this run's grant.
  registry.set(grant.id, { runId, bootId: ctx.bootId, process });
  // Runner 是本进程拉起的子进程，走回环直连本实例；经 APP_ORIGIN 回连要绕一趟
  // 公网边缘（TLS 终止代理），实测出现数秒甚至超过客户端 15 秒超时的抖动。
  return {
    endpoint: new URL("/api/remote/agent", `http://127.0.0.1:${config.PORT}`).href,
    secret,
    expiresAt: grant.expiresAt.toISOString(),
    projectId: grant.projectId,
  };
}
export function revokeRemoteToolGrant(runId: string, ctx: RuntimeContext): void {
  // Close admission before persistence, including when persistence itself fails.
  for (const [id, live] of registry) if (live.runId === runId) registry.delete(id);
  sqlite
    .transaction(() => {
      const grant = db.select().from(remoteToolGrant).where(eq(remoteToolGrant.runId, runId)).get();
      if (grant && !grant.revokedAt)
        db.update(remoteToolGrant)
          .set({ revokedAt: new Date(Math.max(ctx.now.getTime(), grant.issuedAt.getTime())) })
          .where(eq(remoteToolGrant.id, grant.id))
          .run();
    })
    .immediate();
}
export function issueAssistantBrainToolGrant(
  taskId: string,
  attemptId: string,
  process: PiSessionProcess,
  ctx: RuntimeContext,
): RemoteToolGrant {
  const snapshot = runtimeSnapshot();
  if (!snapshot.ready || snapshot.bootId !== ctx.bootId || !process.pid)
    throw new RemoteError("remote_run_inactive");
  const secret = randomBytes(32).toString("base64url");
  const grant = sqlite
    .transaction(() => {
      const attempt = db
        .select()
        .from(assistantBrainAttempt)
        .where(eq(assistantBrainAttempt.id, attemptId))
        .get();
      const task = attempt &&
        db.select().from(assistantBrainTask).where(eq(assistantBrainTask.id, taskId)).get();
      const brain = task
        ? db.select().from(assistantBrain).where(eq(assistantBrain.id, task.brainId)).get()
        : undefined;
      if (!attempt || !task || !brain || attempt.taskId !== task.id || task.brainId !== brain.id)
        throw new RemoteError("remote_run_inactive");
      const chatRow = db.select().from(chat).where(eq(chat.id, brain.assistantChatId)).get();
      if (
        !chatRow ||
        !chatRow.createdBy ||
        !attempt ||
        !task ||
        !brain ||
        attempt.status !== "running" ||
        task.status !== "running"
      )
        throw new RemoteError("remote_run_inactive");
      const ownerId = chatRow.ownerId ?? chatRow.createdBy;
      assistantBrainPrincipal({
        userId: ownerId,
        projectId: brain.projectId,
        chatId: brain.assistantChatId,
        agentProfileId: brain.agentProfileId,
        taskId: task.id,
        attemptId: attempt.id,
        requestId: ctx.requestId,
      });
      if (db.select().from(assistantBrainToolGrant).where(eq(assistantBrainToolGrant.attemptId, attemptId)).get())
        throw new RemoteError("remote_request_conflict");
      const id = newId(ID_PREFIXES.remoteToolGrant);
      const expiresAt = new Date(ctx.now.getTime() + BRAIN_GRANT_TTL_MS);
      db.insert(assistantBrainToolGrant)
        .values({
          id,
          secretHash: hashCredential(secret),
          brainId: brain.id,
          taskId: task.id,
          attemptId: attempt.id,
          userId: ownerId,
          projectId: brain.projectId,
          chatId: brain.assistantChatId,
          issuedAt: ctx.now,
          expiresAt,
        })
        .run();
      return { id, projectId: brain.projectId, expiresAt };
    })
    .immediate();
  brainRegistry.set(grant.id, {
    grantId: grant.id,
    attemptId,
    bootId: ctx.bootId,
    process,
  });
  return {
    endpoint: new URL("/api/remote/agent", `http://127.0.0.1:${config.PORT}`).href,
    secret,
    expiresAt: grant.expiresAt.toISOString(),
    projectId: grant.projectId,
  };
}

export function revokeAssistantBrainToolGrant(attemptId: string, ctx: RuntimeContext): void {
  for (const [id, live] of brainRegistry)
    if (live.attemptId === attemptId) brainRegistry.delete(id);
  sqlite
    .transaction(() => {
      const grant = db
        .select()
        .from(assistantBrainToolGrant)
        .where(eq(assistantBrainToolGrant.attemptId, attemptId))
        .get();
      if (grant && !grant.revokedAt)
        db.update(assistantBrainToolGrant)
          .set({ revokedAt: new Date(Math.max(ctx.now.getTime(), grant.issuedAt.getTime())) })
          .where(eq(assistantBrainToolGrant.id, grant.id))
          .run();
    })
    .immediate();
}

type BrainRemoteContext = {
  kind: "brain";
  grantId: string;
  brainId: string;
  taskId: string;
  attemptId: string;
  userId: string;
  projectId: string;
  chatId: string;
  agentProfileId: string;
  requestId: string;
  now: Date;
};

function authenticateBrain(
  request: Request,
  ctx: RuntimeContext,
): BrainRemoteContext | null {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
  if (!bearer) return null;
  const grant = db
    .select()
    .from(assistantBrainToolGrant)
    .where(eq(assistantBrainToolGrant.secretHash, hashCredential(bearer[1])))
    .get();
  if (!grant) return null;
  if (grant.revokedAt || grant.expiresAt <= ctx.now)
    throw new RemoteError("remote_grant_invalid");
  const live = brainRegistry.get(grant.id);
  if (
    !live ||
    live.attemptId !== grant.attemptId ||
    live.bootId !== ctx.bootId ||
    !live.process.pid
  )
    throw new RemoteError("remote_run_inactive");
  const { attempt, task, brain } = getAssistantBrainAttemptRuntime(grant.attemptId);
  if (
    attempt.taskId !== grant.taskId ||
    task.id !== grant.taskId ||
    brain.id !== grant.brainId ||
    brain.projectId !== grant.projectId ||
    brain.assistantChatId !== grant.chatId ||
    attempt.id !== grant.attemptId ||
    attempt.status !== "running" ||
    task.status !== "running"
  )
    throw new RemoteError("remote_run_inactive");
  assistantBrainPrincipal({
    userId: grant.userId,
    projectId: grant.projectId,
    chatId: grant.chatId,
    agentProfileId: brain.agentProfileId,
    taskId: grant.taskId,
    attemptId: grant.attemptId,
    requestId: ctx.requestId,
  });
  return {
    kind: "brain",
    grantId: grant.id,
    brainId: grant.brainId,
    taskId: grant.taskId,
    attemptId: grant.attemptId,
    userId: grant.userId,
    projectId: grant.projectId,
    chatId: grant.chatId,
    agentProfileId: brain.agentProfileId,
    requestId: ctx.requestId,
    now: ctx.now,
  };
}

function authenticateRequest(
  request: Request,
  ctx: RuntimeContext,
): (AgentRemoteContext & { kind: "run"; purpose: "worker" | "assistant" }) | BrainRemoteContext {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
  if (bearer) {
    const runGrant = db
      .select({ id: remoteToolGrant.id })
      .from(remoteToolGrant)
      .where(eq(remoteToolGrant.secretHash, hashCredential(bearer[1])))
      .get();
    if (runGrant)
      return { kind: "run", ...authenticate(request, ctx) };
  }
  const brain = authenticateBrain(request, ctx);
  if (brain) return brain;
  throw new RemoteError("remote_grant_invalid");
}

function renewApprovalWaitGrant(grantId: string, now: Date): void {
  if (!registry.has(grantId)) return;
  const expiresAt = new Date(now.getTime() + GRANT_TTL_MS);
  db.update(remoteToolGrant)
    .set({ expiresAt })
    .where(
      and(
        eq(remoteToolGrant.id, grantId),
        isNull(remoteToolGrant.revokedAt),
        lt(remoteToolGrant.expiresAt, expiresAt),
      ),
    )
    .run();
}

function authenticate(
  request: Request,
  ctx: RuntimeContext,
): AgentRemoteContext & { purpose: "worker" | "assistant" } {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
  const grant =
    bearer &&
    db
      .select()
      .from(remoteToolGrant)
      .where(eq(remoteToolGrant.secretHash, hashCredential(bearer[1])))
      .get();
  if (!grant || grant.revokedAt || grant.expiresAt <= ctx.now)
    throw new RemoteError("remote_grant_invalid");
  const live = registry.get(grant.id);
  if (!live || live.runId !== grant.runId || live.bootId !== ctx.bootId || !live.process.pid)
    throw new RemoteError("remote_run_inactive");
  const { run, instance, owner } = actor(grant.runId);
  const purpose =
    db.select().from(agentProfile).where(eq(agentProfile.id, instance.agentProfileId)).get()
      ?.purpose ?? "worker";
  if (purpose !== grant.purpose || (run.configSnapshot?.purpose ?? "worker") !== grant.purpose)
    throw new RemoteError("remote_run_inactive");
  if (purpose === "assistant") assistantPrincipal(run.id, owner.createdBy, ctx.requestId);
  if (
    run.status !== "running" ||
    run.instanceId !== grant.instanceId ||
    run.projectId !== grant.projectId ||
    run.chatId !== grant.chatId ||
    owner.createdBy !== grant.userId
  )
    throw new RemoteError("remote_run_inactive");
  return {
    ...ctx,
    userId: grant.userId,
    projectId: grant.projectId,
    chatId: grant.chatId,
    instanceId: grant.instanceId,
    runId: grant.runId,
    grantId: grant.id,
    purpose,
  };
}
async function body(request: Request) {
  const limit = 1024 * 1024;
  if (Number(request.headers.get("content-length")) > limit || !request.body)
    throw new RemoteError("validation_failed");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new RemoteError("validation_failed");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new RemoteError("validation_failed");
  }
}
export async function remoteAgentResponse(request: Request): Promise<Response> {
  const { getRequestContext, REQUEST_ID_HEADER } = await import("./request-context");
  const { requestId } = getRequestContext(request);
  const headers = { [REQUEST_ID_HEADER]: requestId, "cache-control": "no-store" };
  try {
    // 鉴权只有 grant 本身：每个 run 一份 43 字符 secret，且绑定 run/instance/chat/
    // user 与本进程存活的 runner。request.url 的 origin 不能作为边界：实例在 TLS
    // 终止代理之后运行，进程看到的是代理转发来的 http URL，与 APP_ORIGIN 永不相等。
    const runtime = await machineRuntimeContext();
    const ctx = { ...runtime, requestId };
    // Fail missing/invalid credentials before consuming body, then recheck in the
    // immediate transaction after the asynchronous body read.
    sqlite.transaction(() => authenticateRequest(request, ctx)).immediate();
    const raw = await body(request);
    const current = { ...(await machineRuntimeContext()), requestId };
    const startWait: {
      dispatch?: {
        projectId: string;
        chatId: string;
        delegationId: string;
        blockMs: number;
        reused?: boolean;
      };
    } = {};
    const data = sqlite
      .transaction(() => {
        const actorContext = authenticateRequest(request, current);
        const parsed = remoteAgentRequestSchema.parse(raw);
        if (parsed.call.input.projectId !== actorContext.projectId)
          throw new RemoteError("not_found");
        const assistant = assistantCallSchema.safeParse(parsed.call);
        if (actorContext.kind === "brain") {
          const brainContext = {
            userId: actorContext.userId,
            projectId: actorContext.projectId,
            chatId: actorContext.chatId,
            agentProfileId: actorContext.agentProfileId,
            taskId: actorContext.taskId,
            attemptId: actorContext.attemptId,
            requestId,
          };
          if (assistant.success)
            return dispatchAssistantBrainCall(brainContext, assistant.data, readRunActivity);
          if (parsed.call.type === "assistant_brain_submit") {
            const input = assistantBrainSubmitInputSchema.parse(parsed.call.input);
            const steerSequence =
              input.contextSteerMessageIds === undefined
                ? getAssistantBrainAttemptRuntime(actorContext.attemptId).attempt.appliedSteerSequence
                : resolveAssistantBrainContextSteerSequence(
                    actorContext.attemptId,
                    input.contextSteerMessageIds,
                  );
            recordAssistantBrainSubmission(
              actorContext.attemptId,
              { kind: input.kind, text: input.text },
              steerSequence,
              current.now,
            );
            return assistantBrainSubmitResponseSchema.parse({ accepted: true });
          }
          throw new RemoteError("not_found");
        }
        if (actorContext.purpose === "assistant") {
          if (parsed.call.type === "assistant_brain_control") {
            const input = assistantBrainControlInputSchema.parse(parsed.call.input);
            const principal = assistantPrincipal(
              actorContext.runId,
              actorContext.userId,
              requestId,
            );
            return assistantBrainControlResponseSchema.parse(
              dispatchAssistantBrainControl(
                {
                  chatId: principal.current.id,
                  projectId: principal.current.projectId,
                  runId: principal.run.id,
                  userId: actorContext.userId,
                  requestId,
                },
                input,
                current.now,
              ),
            );
          }
          if (!assistant.success) throw new RemoteError("not_found");
          return dispatchAssistantCall(
            actorContext.runId,
            actorContext.userId,
            requestId,
            assistant.data,
            readRunActivity,
          );
        }
        if (assistant.success) throw new RemoteError("not_found");
        if (
          parsed.call.type === "assistant_brain_submit" ||
          parsed.call.type === "assistant_brain_control"
        )
          throw new RemoteError("not_found");
        switch (parsed.call.type) {
          case "crew_resource":
            try {
              return coordinateCrewResource(parsed.call.input.command, actorContext);
            } catch (error) {
              if (error instanceof CrewResourceError)
                throw new RemoteError(
                  error.code === "invalid" ? "validation_failed" : error.code,
                  error.message,
                );
              throw error;
            }
          case "collab_system_report": {
            const input = parsed.call.input;
            if (input.category !== "lease_contention") throw new RemoteError("validation_failed");
            reportLeaseWaitTimeout({
              projectId: actorContext.projectId,
              requesterInstanceId: actorContext.instanceId,
              environmentId: input.scopeKey,
              requesterRunId: actorContext.runId,
              now: current.now,
              detail: input.detail,
            });
            return { recorded: true };
          }
          case "collab_mutate":
          case "approval_mutate":
          case "info_hub_get":
          case "task_get":
          case "task_list":
          case "task_mutate":
          case "delegation_mutate":
          case "crew_mutate":
          case "chat_get":
          case "chat_send":
          case "read_chat":
          case "thread_create":
          case "thread_send_back": {
            const { instance } = actor(actorContext.runId);
            const projectContext: ProjectContext = {
              userId: actorContext.userId,
              requestId,
              agent: {
                agentProfileId: instance.agentProfileId,
                instanceId: actorContext.instanceId,
                runId: actorContext.runId,
              },
            };
            const call = parsed.call;
            const projectId = actorContext.projectId;
            const chatId = actorContext.chatId;
            switch (call.type) {
              case "collab_mutate": {
                const { action, ...payload } = call.input;
                if (action === "create")
                  return createCollab(
                    payload as CollabCreateInput,
                    projectContext,
                    requestId,
                    current.now,
                  );
                return sendCollab(
                  payload as CollabSendInput,
                  projectContext,
                  requestId,
                  current.now,
                );
              }
              case "approval_mutate": {
                const input = call.input;
                if (input.action === "await") {
                  return {
                    approvalAwait: {
                      projectId,
                      cardId: input.cardId,
                      waitMs: input.waitMs,
                    },
                    projectContext,
                    approvalGrantId: actorContext.grantId,
                  };
                }
                if (input.action === "create") {
                  const { action: _action, projectId: _projectId, wait, ...payload } = input;
                  const created = approvalCreateResponseSchema.parse(
                    createApprovalCard(
                      projectId,
                      payload,
                      projectContext,
                      current.now,
                      wait === true,
                    ),
                  );
                  if (
                    created.kind === "blocking" &&
                    created.status === "waiting" &&
                    wait === true
                  ) {
                    renewApprovalWaitGrant(actorContext.grantId, current.now);
                  }
                  return created;
                }
                if (input.action === "get") {
                  const { action: _action, projectId: _projectId, ...payload } = input;
                  return approvalGetResponseSchema.parse(
                    getApprovalCardForAgent(projectId, payload, projectContext),
                  );
                }
                const { action: _action, projectId: _projectId, ...payload } = input;
                return approvalCancelResponseSchema.parse(
                  cancelApprovalCardByAgent(projectId, payload, projectContext),
                );
              }
              case "info_hub_get": {
                const { projectId: _projectId, ...query } = call.input;
                return getInfoHub(projectId, query, { ...projectContext, ...current });
              }
              case "task_get":
                return taskGetResponseSchema.parse(
                  getTaskDetail(call.input.taskId, projectContext),
                );
              case "task_list":
                return taskListResponseSchema.parse({
                  projectId,
                  chatId,
                  items: getTasksForChat(chatId, projectContext),
                });
              case "task_mutate": {
                const { projectId: _projectId, action, ...input } = call.input;
                return taskMutateResponseSchema.parse(mutateTask(action, input, projectContext));
              }
              case "crew_mutate": {
                const input = call.input;
                if (input.action === "dispatch") {
                  const dispatched = dispatchDelegation(
                    {
                      chatId,
                      workerProfileId: input.workerProfileId,
                      resources: input.resources,
                      request: input.request,
                      clientRequestId: input.clientRequestId,
                    },
                    projectContext,
                  );
                  startWait.dispatch = {
                    projectId,
                    chatId,
                    delegationId: dispatched.delegationId,
                    blockMs: input.blockMs,
                    ...(input.clientRequestId === undefined ? { reused: !dispatched.created } : {}),
                  };
                  return { projectId, chatId, ...dispatched };
                }
                if (input.action === "input")
                  return crewMutateResponseSchema.parse({
                    projectId,
                    chatId,
                    ...sendDelegationInput(input.delegationId, input.text, projectContext),
                  });
                if (input.action === "cancel")
                  return crewMutateResponseSchema.parse({
                    projectId,
                    chatId,
                    ...cancelDelegation(
                      { delegationId: input.delegationId, reason: input.reason },
                      projectContext,
                    ),
                  });
                return crewMutateResponseSchema.parse({
                  projectId,
                  chatId,
                  view: listCrewDelegations(chatId, projectContext),
                });
              }
              case "delegation_mutate": {
                const delegationInput = call.input;
                const result =
                  delegationInput.action === "complete"
                    ? completeDelegation(
                        delegationInput.delegationId,
                        { summary: delegationInput.summary, artifact: delegationInput.artifact },
                        projectContext,
                      )
                    : blockDelegation(
                        delegationInput.delegationId,
                        { summary: delegationInput.summary, reason: delegationInput.reason },
                        projectContext,
                      );
                return delegationMutateResponseSchema.parse({
                  projectId,
                  chatId,
                  delegationId: result.delegationId,
                  status: result.status,
                });
              }
              case "chat_get":
                return chatGetResponseSchema.parse({
                  projectId,
                  chatId,
                  session: getChatSession(chatId, projectContext),
                  messages: listMessages(chatId, projectContext),
                });
              case "chat_send":
                return chatSendResponseSchema.parse({
                  projectId,
                  chatId,
                  message: sendMessage(
                    chatId,
                    {
                      senderKind: "agent",
                      senderId: instance.agentProfileId,
                      body: call.input.body,
                    },
                    projectContext,
                  ),
                });
              case "read_chat": {
                const { projectId: _projectId, ...query } = call.input;
                return readChatResponseSchema.parse({
                  projectId,
                  chatId: query.chatId,
                  window: readChat(query, projectContext),
                });
              }
              case "thread_create": {
                const detail = createThread(
                  {
                    parentChatId: chatId,
                    ...(call.input.anchorMessageId
                      ? { anchorMessageId: call.input.anchorMessageId }
                      : {}),
                    ...(call.input.body ? { body: call.input.body } : {}),
                  },
                  projectContext,
                );
                const thread = detail.chat.thread;
                return threadCreateResponseSchema.parse({
                  projectId,
                  chatId: detail.chat.id,
                  parentChatId: thread?.parentChatId ?? chatId,
                  agentProfileId: instance.agentProfileId,
                  ...(thread?.anchorMessageId ? { anchorMessageId: thread.anchorMessageId } : {}),
                });
              }
              case "thread_send_back": {
                const result = sendThreadBack(
                  {
                    chatId: call.input.chatId ?? chatId,
                    body: call.input.body,
                    ...(call.input.requestId ? { requestId: call.input.requestId } : {}),
                    ...(call.input.wake === undefined ? {} : { wake: call.input.wake }),
                  },
                  projectContext,
                );
                return threadSendBackResponseSchema.parse({
                  projectId,
                  chatId: result.threadChatId,
                  threadChatId: result.threadChatId,
                  targetChatId: result.targetChatId,
                  messageId: result.messageId,
                });
              }
            }
          }
          case "lease_get":
            return getLease(parsed.call.input, actorContext);
          case "execution_submit":
            return requestExecution(parsed.call.input, actorContext);
          case "execution_get":
            return getExecution(parsed.call.input, actorContext);
          case "execution_list":
            return listHolderExecutions(parsed.call.input, actorContext);
          case "execution_cancel":
            // 入队意图，不代表进程已停。
            return enqueueCancellation(parsed.call.input, actorContext);
          case "execution_log_read":
            return readExecutionLog(parsed.call.input, actorContext);
          case "mcp_catalog_get":
            return mcpCatalogGet(parsed.call.input, actorContext);
          case "mcp_session_open":
            return mcpSessionOpen(parsed.call.input, actorContext);
          case "mcp_session_close":
            return mcpSessionClose(parsed.call.input, actorContext);
          case "mcp_session_exchange":
            // exchange 是唯一有界 hold 的 call，不能把等待塞进 immediate 事务：
            // 这里只把已验证的身份交出去，落盘与 hold 由 mcp-relay 自己开合事务。
            return { hold: parseMcpExchange(parsed.call.input), context: actorContext };
          case "lease_mutate": {
            const chatKind = db
              .select({ kind: chat.kind })
              .from(chat)
              .where(eq(chat.id, actorContext.chatId))
              .get()?.kind;
            if (chatKind === "crew" || chatKind === "delegation")
              throw new RemoteError("forbidden");
            const input = parsed.call.input;
            switch (input.action) {
              case "acquire":
                return acquireLease(input, actorContext);
              case "release":
                return releaseLease(input, actorContext);
              case "handoff":
                return handoffLease(input, actorContext);
              case "grant":
                return grantLease(input, actorContext);
              case "revoke_grant":
                return revokeLeaseGrant(input, actorContext);
              case "escrow":
                return escrowLease(input, actorContext);
              case "claim":
                return claimLease(input, actorContext);
              case "escrow_cancel":
                return cancelLeaseEscrow(input, actorContext);
            }
          }
        }
      })
      .immediate();
    const payload = startWait.dispatch
      ? crewMutateResponseSchema.parse({
          projectId: startWait.dispatch.projectId,
          chatId: startWait.dispatch.chatId,
          ...(startWait.dispatch.reused === undefined ? {} : { reused: startWait.dispatch.reused }),
          ...(await waitForDelegationStart(
            startWait.dispatch.delegationId,
            startWait.dispatch.blockMs,
          )),
        })
      : "approvalAwait" in data && data.approvalAwait
        ? approvalAwaitResponseSchema.parse(
            await awaitApprovalCard(
              data.approvalAwait.projectId,
              {
                cardId: data.approvalAwait.cardId,
                ...(data.approvalAwait.waitMs === undefined
                  ? {}
                  : { waitMs: data.approvalAwait.waitMs }),
              },
              data.projectContext,
              { signal: request.signal },
            ),
          )
        : "hold" in data && data.hold
          ? await mcpSessionExchange(data.hold, data.context)
          : data;
    if ("approvalAwait" in data && data.approvalAwait) {
      const awaited = approvalAwaitResponseSchema.parse(payload);
      if (
        awaited.waiting ||
        (awaited.outcome?.deliveredVia === "tool_result" && !awaited.outcome.deduplicated)
      ) {
        renewApprovalWaitGrant(data.approvalGrantId, new Date());
      }
    }
    const encoded = JSON.stringify({ ok: true, data: payload, requestId });
    if (Buffer.byteLength(encoded) > 512 * 1024) throw new RemoteError("too_many_requests");
    return new Response(encoded, { headers: { ...headers, "content-type": "application/json" } });
  } catch (error) {
    if (error instanceof CollabError)
      return Response.json(
        {
          ok: false,
          error: {
            code: error.code === "invalid" ? "validation_failed" : error.code,
            message: error.message,
            requestId,
          },
          requestId,
        },
        { status: error.code === "forbidden" ? 403 : 200, headers },
      );
    const appError = toAppError(error, requestId);
    const unauthorized =
      appError.code === "remote_grant_invalid" || appError.code === "remote_run_inactive";
    return Response.json(
      { ok: false, error: appError, requestId },
      { status: unauthorized ? 401 : appError.code === "forbidden" ? 403 : 200, headers },
    );
  }
}
