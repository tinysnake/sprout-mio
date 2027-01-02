import {
  clampDelegationStartBlockMs,
  crewMutateResponseSchema,
  delegationMutateResponseSchema,
  delegationStartOutcomeSchema,
} from "../contracts/delegation";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { z } from "zod";
import {
  leaseEscrowResultSchema,
  leaseDestroyResultSchema,
  leaseListResultSchema,
  leaseMutationViewSchema,
  leaseViewSchema,
} from "../contracts/lease";
import { infoHubViewSchema } from "../contracts/info-hub-query";
import {
  crewResourceRequestViewSchema,
  type CrewResourceRequestView,
} from "../contracts/crew-resource";
import { retrospectResponseSchema, type RetrospectResponse } from "../contracts/retrospect";
import {
  approvalAwaitResponseSchema,
  approvalCancelResponseSchema,
  approvalCreateResponseSchema,
  approvalGetResponseSchema,
} from "../contracts/approval-card";
import { appErrorSchema } from "../contracts/result";
import {
  loadSkillResponseSchema,
  observeResponseSchema,
  watchResponseSchema,
  type ObserveResponse,
  type WatchResponse,
  type LoadSkillResponse,
} from "../contracts/assistant-response";
import type { AppError, AppResult } from "../contracts/result";
import {
  mcpCatalogViewSchema,
  mcpSessionCloseOutputSchema,
  mcpSessionExchangeOutputSchema,
  mcpSessionOpenOutputSchema,
} from "../contracts/mcp";
import {
  executionCancellationViewSchema,
  executionLogReadViewSchema,
  executionViewSchema,
  holderExecutionListViewSchema,
  remoteAgentRequestSchema,
  remoteToolGrantSchema,
  assistantDispatchResponseSchema,
  taskGetResponseSchema,
  taskListResponseSchema,
  taskMutateResponseSchema,
  chatGetResponseSchema,
  chatSendResponseSchema,
  readChatResponseSchema,
  threadCreateResponseSchema,
  threadSendBackResponseSchema,
} from "../contracts/remote";
import {
  browserToolResultSchemas,
  browserToolTimeoutMs,
  type BrowserToolResult,
} from "../contracts/browser-tools";
import type { RemoteAgentRequest, RemoteToolGrant } from "../contracts/remote";

const envelopeSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: z.unknown(), requestId: z.string() }),
  z.strictObject({
    ok: z.literal(false),
    error: appErrorSchema,
    requestId: z.string(),
  }),
]);
const leaseReadSchema = z.strictObject({
  lease: leaseViewSchema,
  mutation: leaseMutationViewSchema.nullable(),
});
type RemoteData =
  | ObserveResponse
  | WatchResponse
  | LoadSkillResponse
  | z.infer<typeof assistantDispatchResponseSchema>
  | z.infer<typeof infoHubViewSchema>
  | RetrospectResponse
  | z.infer<typeof approvalCreateResponseSchema>
  | z.infer<typeof approvalAwaitResponseSchema>
  | z.infer<typeof approvalGetResponseSchema>
  | z.infer<typeof approvalCancelResponseSchema>
  | z.infer<typeof taskGetResponseSchema>
  | z.infer<typeof taskListResponseSchema>
  | z.infer<typeof taskMutateResponseSchema>
  | z.infer<typeof crewMutateResponseSchema>
  | z.infer<typeof delegationMutateResponseSchema>
  | z.infer<typeof chatGetResponseSchema>
  | z.infer<typeof chatSendResponseSchema>
  | z.infer<typeof executionViewSchema>
  | z.infer<typeof holderExecutionListViewSchema>
  | z.infer<typeof executionCancellationViewSchema>
  | z.infer<typeof executionLogReadViewSchema>
  | z.infer<typeof leaseMutationViewSchema>
  | z.infer<typeof leaseDestroyResultSchema>
  | z.infer<typeof leaseEscrowResultSchema>
  | z.infer<typeof leaseReadSchema>
  | z.infer<typeof leaseListResultSchema>
  | CrewResourceRequestView
  | z.infer<typeof mcpCatalogViewSchema>
  | z.infer<typeof mcpSessionOpenOutputSchema>
  | z.infer<typeof mcpSessionExchangeOutputSchema>
  | BrowserToolResult;
export type RemoteToolResponse =
  | { outcome: "response"; result: AppResult<RemoteData> }
  | { outcome: "rejected"; status: number; error: AppError; requestId: string }
  | {
      outcome: "unknown";
      reason: "transport_timeout" | "cancelled" | "transport_error" | "invalid_response";
    };
export interface RemoteToolClient {
  readonly projectId: string;
  readonly runId?: string;
  /**
   * 本 worker 的实例身份，由宿主（Pi host runner 的 `open` 配置）注入。
   * 只用于本地判定「这台 Machine 是不是已经握在自己手里」；绝不进请求体，
   * 所以不能由工具参数冒充。
   */
  readonly instanceId?: string;
  request(request: RemoteAgentRequest, signal?: AbortSignal): Promise<RemoteToolResponse>;
}

function readBrowserResponse(
  envelope: Extract<z.infer<typeof envelopeSchema>, { ok: true }>,
  request: RemoteAgentRequest,
): RemoteToolResponse {
  if (request.call.type !== "browser") return { outcome: "unknown", reason: "invalid_response" };
  const parsed = browserToolResultSchemas[request.call.input.tool].safeParse(envelope.data);
  if (!parsed.success) return { outcome: "unknown", reason: "invalid_response" };
  return {
    outcome: "response",
    result: {
      ok: true,
      data: parsed.data as RemoteData,
      requestId: envelope.requestId,
    },
  };
}

function readResponse(
  value: unknown,
  request: RemoteAgentRequest,
  status: number,
): RemoteToolResponse {
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) return { outcome: "unknown", reason: "invalid_response" };
  if (!envelope.data.ok)
    return {
      outcome: "rejected",
      status,
      error: envelope.data.error,
      requestId: envelope.data.requestId,
    };
  if (status !== 200) return { outcome: "unknown", reason: "invalid_response" };
  const { call } = request;
  if (call.type === "browser") return readBrowserResponse(envelope.data, request);
  if (call.type === "delegation_mutate") {
    const parsed = delegationMutateResponseSchema.safeParse(envelope.data.data);
    return parsed.success &&
      parsed.data.projectId === call.input.projectId &&
      parsed.data.delegationId === call.input.delegationId
      ? {
          outcome: "response",
          result: { ok: true, data: parsed.data, requestId: envelope.data.requestId },
        }
      : { outcome: "unknown", reason: "invalid_response" };
  }
  if (call.type === "crew_resource") {
    const { projectId, command } = call.input;
    const bad: RemoteToolResponse = { outcome: "unknown", reason: "invalid_response" };
    const ok = (data: RemoteData): RemoteToolResponse => ({
      outcome: "response",
      result: { ok: true, data, requestId: envelope.data.requestId },
    });
    if (command.op === "list") {
      const parsed = leaseListResultSchema.safeParse(envelope.data.data);
      if (
        !parsed.success ||
        parsed.data.projectId !== projectId ||
        parsed.data.workspaces.some((view) => view.projectId !== projectId)
      )
        return bad;
      return ok(parsed.data);
    }
    const parsed = crewResourceRequestViewSchema.safeParse(envelope.data.data);
    if (!parsed.success || parsed.data.projectId !== projectId) return bad;
    const row = parsed.data;
    if (command.op === "request") {
      const input = command.input;
      if (
        row.crewChatId !== input.crewChatId ||
        row.crewEpoch !== input.crewEpoch ||
        row.runId !== input.runId ||
        row.clientRequestId !== input.clientRequestId ||
        (input.environmentId !== undefined && row.environmentId !== input.environmentId)
      )
        return bad;
    } else if (command.op === "approve" || command.op === "revoke") {
      if (row.id !== command.input.resourceRequestId || row.crewEpoch !== command.input.crewEpoch)
        return bad;
    } else if (command.op === "release") {
      if (row.id !== command.input.resourceRequestId) return bad;
    } else if (command.op === "takeover") {
      // takeover 可能返回新目标的新行（id 不同），也可能返回 source 或去重命中行；
      // 因此只能确认服务端确实落到了目标 run 上。
      if (row.runId !== command.input.target.runId) return bad;
    }
    return ok(row);
  }
  if (call.type === "info_hub_get")
    return (
      readInfoHubResponse(envelope.data, request) ?? {
        outcome: "unknown",
        reason: "invalid_response",
      }
    );
  if (call.type === "retrospect") {
    const parsed = retrospectResponseSchema.safeParse(envelope.data.data);
    return parsed.success && parsed.data.sessionId === call.input.sessionId
      ? {
          outcome: "response",
          result: { ok: true, data: parsed.data, requestId: envelope.data.requestId },
        }
      : { outcome: "unknown", reason: "invalid_response" };
  }
  const taskResponse = readTaskChatResponse(envelope.data, request);
  if (taskResponse) return taskResponse;
  if (
    call.type === "task_get" ||
    call.type === "task_list" ||
    call.type === "task_mutate" ||
    call.type === "chat_get" ||
    call.type === "chat_send" ||
    call.type === "read_chat" ||
    call.type === "thread_create" ||
    call.type === "thread_send_back"
  )
    return { outcome: "unknown", reason: "invalid_response" };
  if (call.type === "dispatch") {
    const parsed = assistantDispatchResponseSchema.safeParse(envelope.data.data);
    return parsed.success
      ? {
          outcome: "response",
          result: { ok: true, data: parsed.data, requestId: envelope.data.requestId },
        }
      : { outcome: "unknown", reason: "invalid_response" };
  }
  if (call.type === "load_skill") {
    const parsed = loadSkillResponseSchema.safeParse(envelope.data.data);
    return parsed.success && parsed.data.name === call.input.name
      ? {
          outcome: "response",
          result: { ok: true, data: parsed.data, requestId: envelope.data.requestId },
        }
      : { outcome: "unknown", reason: "invalid_response" };
  }
  if (call.type === "observe" || call.type === "watch") {
    if (call.type === "observe") {
      const parsed = observeResponseSchema.safeParse(envelope.data.data);
      if (!parsed.success) return { outcome: "unknown", reason: "invalid_response" };
      const value = parsed.data;
      if (value.view !== call.input.view) return { outcome: "unknown", reason: "invalid_response" };
      if (call.input.view === "chat") {
        if (!value.chat || value.chat.chatId !== call.input.chatId)
          return { outcome: "unknown", reason: "invalid_response" };
        if (call.input.runId && value.run?.runId !== call.input.runId)
          return { outcome: "unknown", reason: "invalid_response" };
      }
      if (
        call.input.view === "task" &&
        call.input.taskId &&
        value.task?.taskId !== call.input.taskId
      )
        return { outcome: "unknown", reason: "invalid_response" };
      return {
        outcome: "response",
        result: { ok: true, data: value, requestId: envelope.data.requestId },
      };
    }
    const parsed = watchResponseSchema.safeParse(envelope.data.data);
    if (!parsed.success) return { outcome: "unknown", reason: "invalid_response" };
    const value = parsed.data;
    if (
      value.target.chatId !== call.input.chatId ||
      value.active !== (call.input.active !== false) ||
      (value.action === "stopped" && call.input.active !== false) ||
      (call.input.active === false && value.action !== "stopped") ||
      (call.input.intervalSeconds !== undefined &&
        value.intervalSeconds !== call.input.intervalSeconds)
    )
      return { outcome: "unknown", reason: "invalid_response" };
    return {
      outcome: "response",
      result: { ok: true, data: value, requestId: envelope.data.requestId },
    };
  }
  if (call.type.startsWith("mcp_")) return readMcpResponse(envelope.data, request);
  const input = call.input;
  const sameBinding = (data: { projectId: string; environmentId: string }) =>
    data.projectId === input.projectId &&
    "environmentId" in input &&
    data.environmentId === input.environmentId;
  const ok = (data: RemoteData): RemoteToolResponse => ({
    outcome: "response",
    result: { ok: true, data, requestId: envelope.data.requestId },
  });
  const bad: RemoteToolResponse = { outcome: "unknown", reason: "invalid_response" };
  const raw = envelope.data.data;
  if (call.type === "approval_mutate") {
    const input = call.input;
    if (input.action === "create") {
      const parsed = approvalCreateResponseSchema.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.projectId !== input.projectId ||
        parsed.data.kind !== input.kind
      )
        return bad;
      return ok(parsed.data);
    }
    if (input.action === "await") {
      const parsed = approvalAwaitResponseSchema.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.projectId !== input.projectId ||
        parsed.data.cardId !== input.cardId
      )
        return bad;
      return ok(parsed.data);
    }
    if (input.action === "get") {
      const parsed = approvalGetResponseSchema.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.projectId !== input.projectId ||
        parsed.data.cardId !== input.cardId
      )
        return bad;
      return ok(parsed.data);
    }
    const parsed = approvalCancelResponseSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.projectId !== input.projectId ||
      parsed.data.cardId !== input.cardId
    )
      return bad;
    return ok(parsed.data);
  }
  if (call.type === "lease_get") {
    const parsed = leaseReadSchema.safeParse(raw);
    if (!parsed.success) return bad;
    const { lease, mutation } = parsed.data;
    if (!sameBinding(lease) || (mutation !== null && !sameBinding(mutation))) return bad;
    return ok(parsed.data);
  }
  if (call.type === "lease_mutate") {
    if (call.input.action === "destroy") {
      const parsed = leaseDestroyResultSchema.safeParse(raw);
      if (!parsed.success || !sameBinding(parsed.data)) return bad;
      return ok(parsed.data);
    }
    // 挂靠 / 领取 / 撤销挂靠回的是「动作之后的新事实」，不是 mutation 收据。
    if (["escrow", "claim", "escrow_cancel"].includes(call.input.action)) {
      const parsed = leaseEscrowResultSchema.safeParse(raw);
      if (!parsed.success) return bad;
      const { lease, escrow } = parsed.data;
      if (!sameBinding(lease) || !sameBinding(escrow)) return bad;
      return ok(parsed.data);
    }
    const parsed = leaseMutationViewSchema.safeParse(raw);
    if (!parsed.success) return bad;
    // acquire 可省略 environmentId（新建工作空间），此时只校验 Project 绑定；
    // 其余动作与其余情况都必须与请求的 environmentId 一致。
    const acquireWithoutTarget =
      call.input.action === "acquire" && call.input.environmentId === undefined;
    if (acquireWithoutTarget) {
      if (parsed.data.projectId !== input.projectId) return bad;
    } else if (!sameBinding(parsed.data)) {
      return bad;
    }
    return ok(parsed.data);
  }
  if (call.type === "lease_list") {
    const parsed = leaseListResultSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.projectId !== input.projectId ||
      parsed.data.workspaces.some((view) => view.projectId !== input.projectId)
    )
      return bad;
    return ok(parsed.data);
  }
  if (call.type === "execution_list") {
    const parsed = holderExecutionListViewSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.executions.some((view) => !sameBinding(view) || view.authority === "history")
    )
      return bad;
    return ok(parsed.data);
  }
  if (call.type === "execution_cancel") {
    const parsed = executionCancellationViewSchema.safeParse(raw);
    if (!parsed.success || !sameBinding(parsed.data)) return bad;
    // 取消响应只接受本次请求的 execution；其余一律不可信。
    if (parsed.data.executionId !== call.input.executionId) return bad;
    return ok(parsed.data);
  }
  if (call.type === "execution_log_read") {
    const parsed = executionLogReadViewSchema.safeParse(raw);
    if (!parsed.success || !sameBinding(parsed.data)) return bad;
    if (parsed.data.executionId !== call.input.executionId) return bad;
    return ok(parsed.data);
  }
  const parsed = executionViewSchema.safeParse(raw);
  if (!parsed.success || !sameBinding(parsed.data)) return bad;
  if (
    (call.type === "execution_get" && parsed.data.executionId !== call.input.executionId) ||
    (call.type === "execution_submit" &&
      (parsed.data.requestId !== call.input.requestId ||
        parsed.data.authorizationGeneration !== call.input.authorizationGeneration ||
        parsed.data.operation.kind !== call.input.operation.kind))
  )
    return bad;
  return ok(parsed.data);
}

export function readInfoHubResponse(
  envelope: Extract<z.infer<typeof envelopeSchema>, { ok: true }>,
  { call }: RemoteAgentRequest,
): RemoteToolResponse | undefined {
  if (call.type !== "info_hub_get") return;
  const parsed = infoHubViewSchema.safeParse(envelope.data);
  const bad: RemoteToolResponse = { outcome: "unknown", reason: "invalid_response" };
  if (!parsed.success) return bad;
  const view = parsed.data;
  const input = call.input;
  if (
    view.projectId !== input.projectId ||
    view.view !== input.view ||
    ("section" in input && (!("section" in view) || view.section !== input.section)) ||
    ("chatId" in input && (!("chatId" in view) || view.chatId !== input.chatId)) ||
    ("agentProfileId" in input &&
      (!("agentProfileId" in view) || view.agentProfileId !== input.agentProfileId)) ||
    ("machineId" in input && (!("machineId" in view) || view.machineId !== input.machineId)) ||
    ("page" in view && view.data.length > ("limit" in input ? input.limit : 25))
  )
    return bad;
  return { outcome: "response", result: { ok: true, data: view, requestId: envelope.requestId } };
}

export function readTaskChatResponse(
  envelope: Extract<z.infer<typeof envelopeSchema>, { ok: true }>,
  { call }: RemoteAgentRequest,
): RemoteToolResponse | undefined {
  const bad: RemoteToolResponse = { outcome: "unknown", reason: "invalid_response" };
  const ok = (data: RemoteData): RemoteToolResponse => ({
    outcome: "response",
    result: { ok: true, data, requestId: envelope.requestId },
  });
  switch (call.type) {
    case "crew_mutate": {
      const parsed = crewMutateResponseSchema.safeParse(envelope.data);
      if (!parsed.success || parsed.data.projectId !== call.input.projectId) return bad;
      if (call.input.action === "dispatch") {
        const { projectId: _projectId, chatId: _chatId, ...start } = parsed.data;
        if (!delegationStartOutcomeSchema.safeParse(start).success) return bad;
      }
      return ok(parsed.data);
    }
    case "task_get": {
      const parsed = taskGetResponseSchema.safeParse(envelope.data);
      return parsed.success &&
        parsed.data.task.projectId === call.input.projectId &&
        parsed.data.task.id === call.input.taskId
        ? ok(parsed.data)
        : bad;
    }
    case "task_mutate": {
      const parsed = taskMutateResponseSchema.safeParse(envelope.data);
      return parsed.success &&
        parsed.data.detail.task.projectId === call.input.projectId &&
        parsed.data.detail.task.id === call.input.taskId &&
        !parsed.data.startDelivery
        ? ok(parsed.data)
        : bad;
    }
    case "task_list": {
      const parsed = taskListResponseSchema.safeParse(envelope.data);
      return parsed.success && parsed.data.projectId === call.input.projectId
        ? ok(parsed.data)
        : bad;
    }
    case "chat_get": {
      const parsed = chatGetResponseSchema.safeParse(envelope.data);
      return parsed.success && parsed.data.projectId === call.input.projectId
        ? ok(parsed.data)
        : bad;
    }
    case "chat_send": {
      const parsed = chatSendResponseSchema.safeParse(envelope.data);
      return parsed.success &&
        parsed.data.projectId === call.input.projectId &&
        parsed.data.message.senderKind === "agent" &&
        parsed.data.message.body === call.input.body
        ? ok(parsed.data)
        : bad;
    }
    case "read_chat": {
      const parsed = readChatResponseSchema.safeParse(envelope.data);
      return parsed.success &&
        parsed.data.projectId === call.input.projectId &&
        parsed.data.chatId === call.input.chatId
        ? ok(parsed.data)
        : bad;
    }
    case "thread_create": {
      const parsed = threadCreateResponseSchema.safeParse(envelope.data);
      return parsed.success && parsed.data.projectId === call.input.projectId
        ? ok(parsed.data)
        : bad;
    }
    case "thread_send_back": {
      const parsed = threadSendBackResponseSchema.safeParse(envelope.data);
      return parsed.success && parsed.data.projectId === call.input.projectId
        ? ok(parsed.data)
        : bad;
    }
    default:
      return undefined;
  }
}

/**
 * MCP 中继四个 call 的响应校验：只信 envelope 与身份字段，不解释 MCP 内容。
 * 每一层都把返回行的 Project/Machine/代次/目标与请求逐项对齐，任一不等即视为不可信响应。
 */
function readMcpResponse(
  envelope: Extract<z.infer<typeof envelopeSchema>, { ok: true }>,
  request: RemoteAgentRequest,
): RemoteToolResponse {
  const { call } = request;
  const ok = (data: RemoteData): RemoteToolResponse => ({
    outcome: "response",
    result: { ok: true, data, requestId: envelope.requestId },
  });
  const bad: RemoteToolResponse = { outcome: "unknown", reason: "invalid_response" };
  if (call.type === "mcp_catalog_get") {
    const parsed = mcpCatalogViewSchema.safeParse(envelope.data);
    if (!parsed.success) return bad;
    if (
      parsed.data.registrations.some(
        (registration) =>
          registration.projectId !== call.input.projectId ||
          registration.environmentId !== call.input.environmentId,
      )
    )
      return bad;
    return ok(parsed.data);
  }
  if (call.type === "mcp_session_open") {
    const parsed = mcpSessionOpenOutputSchema.safeParse(envelope.data);
    if (!parsed.success) return bad;
    const session = parsed.data.session;
    if (
      session.projectId !== call.input.projectId ||
      session.environmentId !== call.input.environmentId ||
      session.authorizationGeneration !== call.input.authorizationGeneration ||
      session.processId !== call.input.processId ||
      session.registrationId !== call.input.registrationId ||
      session.registrationRevision !== call.input.registrationRevision ||
      session.workerIncarnationId !== call.input.expectedWorkerIncarnationId ||
      session.openRequestId !== call.input.requestId
    )
      return bad;
    return ok(parsed.data);
  }
  if (call.type === "mcp_session_close") {
    const parsed = mcpSessionCloseOutputSchema.safeParse(envelope.data);
    if (!parsed.success) return bad;
    const session = parsed.data.session;
    if (
      session.id !== call.input.sessionId ||
      session.projectId !== call.input.projectId ||
      session.environmentId !== call.input.environmentId ||
      session.authorizationGeneration !== call.input.authorizationGeneration
    )
      return bad;
    return ok(parsed.data);
  }
  if (call.type !== "mcp_session_exchange") return bad;
  const parsed = mcpSessionExchangeOutputSchema.safeParse(envelope.data);
  if (!parsed.success) return bad;
  const session = parsed.data.session;
  if (
    session.id !== call.input.sessionId ||
    session.projectId !== call.input.projectId ||
    session.environmentId !== call.input.environmentId ||
    session.authorizationGeneration !== call.input.authorizationGeneration ||
    parsed.data.acceptedClientSeq > session.clientHighWater
  )
    return bad;
  let previous = 0;
  for (const frame of parsed.data.frames) {
    // 服务端帧序号必须严格递增且不超出 session 水位。
    if (frame.seq <= previous || frame.seq > session.serverHighWater) return bad;
    previous = frame.seq;
  }
  return ok(parsed.data);
}

/** Direct HTTP deliberately bypasses environment/global fetch proxies and never follows redirects. */
export function createRemoteClient(
  config: RemoteToolGrant,
  {
    timeoutMs = 15000,
    instanceId,
    runId,
  }: { timeoutMs?: number; instanceId?: string; runId?: string } = {},
): RemoteToolClient {
  const { endpoint, secret, projectId } = remoteToolGrantSchema.parse(config);
  const url = new URL(endpoint);
  return {
    projectId,
    instanceId,
    runId,
    async request(input, signal) {
      const parsed = remoteAgentRequestSchema.safeParse(input);
      if (!parsed.success) return { outcome: "unknown", reason: "invalid_response" };
      const body = JSON.stringify(parsed.data);
      const call = parsed.data.call;
      const requestTimeoutMs =
        call.type === "browser"
          ? timeoutMs + browserToolTimeoutMs(call.input.tool, call.input.input)
          : call.type === "crew_mutate" && call.input.action === "dispatch"
            ? timeoutMs + clampDelegationStartBlockMs(call.input.blockMs)
            : call.type === "approval_mutate" && call.input.action === "await"
              ? timeoutMs + (call.input.waitMs ?? 30_000)
              : timeoutMs;
      return new Promise<RemoteToolResponse>((resolve) => {
        let finished = false;
        const finish = (result: RemoteToolResponse) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          resolve(result);
        };
        const controller = new AbortController();
        const abort = () => {
          finish({ outcome: "unknown", reason: "cancelled" });
          controller.abort();
        };
        const timer = setTimeout(() => {
          finish({ outcome: "unknown", reason: "transport_timeout" });
          controller.abort();
        }, requestTimeoutMs);
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        const send = url.protocol === "https:" ? httpsRequest : httpRequest;
        const req = send(
          url,
          {
            method: "POST",
            signal: controller.signal,
            headers: {
              authorization: `Bearer ${secret}`,
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const maximumBytes = call.type === "browser" ? 16 * 1024 * 1024 : 512 * 1024;
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > maximumBytes) {
                finish({ outcome: "unknown", reason: "invalid_response" });
                response.destroy();
              } else chunks.push(chunk);
            });
            response.on("error", () => finish({ outcome: "unknown", reason: "transport_error" }));
            response.on("end", () => {
              try {
                finish(
                  readResponse(
                    JSON.parse(Buffer.concat(chunks).toString("utf8")),
                    parsed.data,
                    response.statusCode ?? 0,
                  ),
                );
              } catch {
                finish({ outcome: "unknown", reason: "invalid_response" });
              }
            });
          },
        );
        req.on("error", () => finish({ outcome: "unknown", reason: "transport_error" }));
        req.end(body);
      });
    },
  };
}
