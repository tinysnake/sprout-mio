import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  BROWSER_AUTOMATION_ERROR_TAGS,
  BROWSER_RECORDING_STOP_TIMEOUT_MS,
  browserAutomationActInputSchemas,
  browserAutomationErrorSchema,
  browserAutomationErrorMessage,
  browserAutomationNavigateInputSchema,
  browserAutomationOpenInputSchema,
  browserAutomationRequestSchema,
  type BrowserAutomationControlInterruptedError,
  type BrowserAutomationOperation,
  type BrowserAutomationRequest,
  type BrowserAutomationTabNotFoundError,
} from "../../contracts/browser-automation";
import {
  BROWSER_TOOL_RECORDING_MAX_SIZE_BYTES,
  browserToolInputSchemas,
  browserToolResultSchemas,
  browserToolTimeoutMs,
  type BrowserToolCallInput,
} from "../../contracts/browser-tools";
import { db } from "../../db";
import { projectEnvironment, projectProfile } from "../../db/schema";
import { localEnvironmentId } from "../../domain/environment";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import type { AgentRemoteContext } from "../lease";
import {
  BrowserHostRemoteError,
  BrowserHostSetupRequiredError,
  BrowserHostUnavailableError,
} from "../browser-host-supervisor";
import type { BrowserBroker } from "./broker";
import { BrowserBrokerError } from "./broker";
import { RemoteError } from "../remote-errors";

const BROKER_DEFAULT_TIMEOUT_MS = 15_000;

function parseInput<T extends z.ZodType>(schema: T, input: unknown, operation: string): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new RemoteError(
    "validation_failed",
    `Invalid input for ${operation}: ${issue?.message ?? parsed.error.message}`,
  );
}

function currentEnvironmentId(projectId: string): string {
  type BindingSummary = { environmentId: string; kind: string; activeKind: string | null };
  const bindings: BindingSummary[] = db
    .select({
      environmentId: projectEnvironment.environmentId,
      kind: projectEnvironment.kind,
      activeKind: projectEnvironment.activeKind,
    })
    .from(projectEnvironment)
    .where(and(eq(projectEnvironment.projectId, projectId), isNull(projectEnvironment.retiredAt)))
    .all();
  const preferred =
    db
      .select({ environmentKind: projectProfile.environmentKind })
      .from(projectProfile)
      .where(eq(projectProfile.projectId, projectId))
      .get()?.environmentKind ?? "remote_machine";
  const binding =
    bindings.find((candidate) => candidate.activeKind === preferred) ??
    bindings.find((candidate) => candidate.kind === preferred) ??
    bindings[0];
  return binding?.environmentId ?? localEnvironmentId(projectId);
}

function brokerErrorRemoteError(error: BrowserBrokerError): RemoteError {
  if (error._tag === "BrowserAutomationTabNotFoundError") {
    const view: BrowserAutomationTabNotFoundError = {
      _tag: "BrowserAutomationTabNotFoundError",
      operation: error.operation,
      environmentId: error.environmentId,
      chatId: error.chatId,
      agentSessionId: error.agentSessionId,
      generation: error.generation,
      serverEpoch: error.serverEpoch,
      clientId: error.clientId,
      connectionId: error.connectionId,
      requestId: error.requestId,
      ...(error.tabId === undefined ? {} : { tabId: error.tabId }),
      timeoutMs: error.timeoutMs,
      remoteTag: error.remoteTag,
      remoteMessageLength: error.remoteMessageLength,
      remoteDetailKind: error.remoteDetailKind,
      cause: error.cause,
    };
    return new RemoteError("not_found", browserAutomationErrorMessage(view));
  }
  const view: BrowserAutomationControlInterruptedError = {
    _tag: "BrowserAutomationControlInterruptedError",
    operation: error.operation,
    environmentId: error.environmentId,
    chatId: error.chatId,
    agentSessionId: error.agentSessionId,
    generation: error.generation,
    serverEpoch: error.serverEpoch,
    clientId: error.clientId,
    connectionId: error.connectionId,
    requestId: error.requestId,
    ...(error.tabId === undefined ? {} : { tabId: error.tabId }),
    timeoutMs: error.timeoutMs,
    remoteTag: error.remoteTag,
    remoteMessageLength: error.remoteMessageLength,
    remoteDetailKind: error.remoteDetailKind,
    ...(error.reason === undefined ? {} : { reason: error.reason }),
    cause: error.cause,
  };
  const code =
    error.reason === "humanControl" ||
    error.reason === "agentMismatch" ||
    error.reason === "unclaimedTab"
      ? "forbidden"
      : "conflict";
  return new RemoteError(code, browserAutomationErrorMessage(view));
}

function detailObject(detail: unknown): Record<string, unknown> | undefined {
  return typeof detail === "object" && detail !== null && !Array.isArray(detail)
    ? (detail as Record<string, unknown>)
    : undefined;
}

function detailKind(
  detail: unknown,
): "null" | "array" | "object" | "string" | "number" | "boolean" | undefined {
  if (detail === null) return "null";
  if (Array.isArray(detail)) return "array";
  if (typeof detail === "object") return "object";
  if (typeof detail === "string") return "string";
  if (typeof detail === "number") return "number";
  if (typeof detail === "boolean") return "boolean";
  return undefined;
}

function hostRemoteError(
  error: BrowserHostRemoteError,
  request: BrowserAutomationRequest,
): RemoteError {
  const detail = detailObject(error.detail);
  if (error._tag === "BrowserAutomationUnavailableError") {
    const parsed = browserAutomationErrorSchema.safeParse({
      _tag: "BrowserAutomationUnavailableError",
      capability: "browser",
      environmentId: request.environmentId,
      chatId: request.chatId,
    });
    return new RemoteError(
      "conflict",
      parsed.success ? browserAutomationErrorMessage(parsed.data) : error.message,
    );
  }
  if (
    error._tag === "BrowserAutomationRecordingTransferError" ||
    error._tag === "BrowserAutomationRecordingTooLargeError" ||
    error._tag === "BrowserAutomationRecordingDeadlineExpiredError" ||
    !(BROWSER_AUTOMATION_ERROR_TAGS as readonly string[]).includes(error._tag)
  ) {
    return new RemoteError("conflict", error.message);
  }
  const timeoutMs = typeof detail?.timeoutMs === "number" ? detail.timeoutMs : request.timeoutMs;
  const reason = typeof detail?.reason === "string" ? detail.reason : undefined;
  const pendingStages = Array.isArray(detail?.pendingStages) ? detail.pendingStages : undefined;
  const parsed = browserAutomationErrorSchema.safeParse({
    _tag: error._tag,
    operation: request.operation,
    environmentId: request.environmentId,
    chatId: request.chatId,
    agentSessionId: request.agentSessionId,
    generation: request.generation,
    serverEpoch: request.serverEpoch,
    clientId: "browser-host",
    connectionId: "stdio",
    requestId: request.requestId,
    ...(request.tabId === undefined ? {} : { tabId: request.tabId }),
    timeoutMs,
    remoteTag: error._tag,
    remoteMessageLength: error.message.length,
    remoteDetailKind: detailKind(error.detail),
    cause: error.detail ?? error.message,
    ...(reason === undefined ? {} : { reason }),
    ...(pendingStages === undefined ? {} : { pendingStages }),
    ...(typeof detail?.selectorKind === "string" ? { selectorKind: detail.selectorKind } : {}),
    ...(typeof detail?.selectorLength === "number"
      ? { selectorLength: detail.selectorLength }
      : {}),
    ...(typeof detail?.staleRef === "boolean" ? { staleRef: detail.staleRef } : {}),
    ...(typeof detail?.maximumBytes === "number" ? { maximumBytes: detail.maximumBytes } : {}),
  });
  const code =
    error._tag === "BrowserAutomationControlInterruptedError" &&
    (reason === "humanControl" || reason === "agentMismatch" || reason === "unclaimedTab")
      ? "forbidden"
      : "conflict";
  return new RemoteError(
    code,
    parsed.success ? browserAutomationErrorMessage(parsed.data) : error.message,
  );
}

function toRemoteError(error: unknown, request: BrowserAutomationRequest): RemoteError {
  if (error instanceof RemoteError) return error;
  if (error instanceof BrowserBrokerError) return brokerErrorRemoteError(error);
  if (error instanceof BrowserHostRemoteError) return hostRemoteError(error, request);
  if (error instanceof BrowserHostUnavailableError)
    return new RemoteError("conflict", error.message);
  if (error instanceof BrowserHostSetupRequiredError)
    return new RemoteError("conflict", error.message);
  if (error instanceof z.ZodError)
    return new RemoteError("validation_failed", error.issues[0]?.message ?? error.message);
  return new RemoteError("internal");
}

async function sendBrowserRequest(
  broker: BrowserBroker,
  request: BrowserAutomationRequest,
): Promise<unknown> {
  try {
    return await broker.request(request);
  } catch (error) {
    if (error instanceof BrowserBrokerError || error instanceof BrowserHostRemoteError)
      throw toRemoteError(error, request);
    if (
      error instanceof BrowserHostUnavailableError ||
      error instanceof BrowserHostSetupRequiredError
    )
      throw toRemoteError(error, request);
    throw error;
  }
}

function toolGeneration(
  broker: BrowserBroker,
  scope: { environmentId: string; chatId: string },
  agentSessionId: string,
  tabId: string | undefined,
  reuse: boolean,
): number {
  if (!reuse) return 0;
  const listed = broker.list(scope);
  if (tabId !== undefined) {
    return listed.sessions.find((session) => session.tabId === tabId)?.generation ?? 0;
  }
  const owned = listed.sessions.filter((session) => session.agentSessionId === agentSessionId);
  return owned[owned.length - 1]?.generation ?? 0;
}

export async function executeBrowserToolCall(
  call: BrowserToolCallInput,
  context: AgentRemoteContext,
  options: { broker?: BrowserBroker } = {},
): Promise<unknown> {
  if (call.projectId !== context.projectId) throw new RemoteError("forbidden");
  const broker = options.broker ?? (await import("./service")).browserBroker();
  const environmentId = currentEnvironmentId(context.projectId);
  const chatId = context.chatId;
  const scope = { environmentId, chatId };
  const serverEpoch = broker.serverEpoch();

  const request = (
    operation: BrowserAutomationOperation,
    input: unknown,
    settings: {
      tabId?: string;
      generation: number;
      timeoutMs: number;
    },
  ): BrowserAutomationRequest =>
    browserAutomationRequestSchema.parse({
      requestId: newId(ID_PREFIXES.request),
      environmentId,
      chatId,
      ...(settings.tabId === undefined ? {} : { tabId: settings.tabId, tabIdExplicit: true }),
      agentSessionId: context.instanceId,
      generation: settings.generation,
      serverEpoch,
      operation,
      input,
      timeoutMs: settings.timeoutMs,
    });

  const tool = call.tool;
  if (tool === "browser_list") {
    const input = parseInput(browserToolInputSchemas.browser_list, call.input, "browser_list");
    const listed = broker.list(scope);
    const cursor = input.cursor ?? 0;
    const limit = Math.min(input.limit ?? 20, 50);
    const sessions = listed.sessions.slice(cursor, cursor + limit);
    const nextCursor = cursor + limit < listed.sessions.length ? cursor + limit : null;
    return browserToolResultSchemas.browser_list.parse({ ...listed, sessions, nextCursor });
  }

  if (tool === "browser_open") {
    const input = parseInput(browserToolInputSchemas.browser_open, call.input, "browser_open");
    const { target, url, tabId, ...rest } = input;
    const openInput = browserAutomationOpenInputSchema.parse({
      ...rest,
      ...(target === undefined && url !== undefined ? { url } : {}),
      ...(input.open === undefined && input.show !== undefined ? { open: input.show } : {}),
      ...(input.open !== undefined || input.show !== undefined
        ? { open: input.open ?? input.show, show: input.open ?? input.show }
        : {}),
      reuseExistingTab: input.reuseExistingTab ?? true,
    });
    const generation = toolGeneration(
      broker,
      scope,
      context.instanceId,
      tabId,
      openInput.reuseExistingTab !== false,
    );
    const openRequest = request("open", openInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation,
      timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
    });
    const opened = browserToolResultSchemas.browser_open.parse(
      await sendBrowserRequest(broker, openRequest),
    );
    if (target !== undefined && opened.tabId !== null) {
      const navigateInput = parseInput(
        browserAutomationNavigateInputSchema,
        { tabId: opened.tabId, target },
        "browser_navigate",
      );
      const { tabId: _tabId, ...operationInput } = navigateInput;
      const current = broker.list(scope).sessions.find((session) => session.tabId === opened.tabId);
      const navigateRequest = request("navigate", operationInput, {
        tabId: opened.tabId,
        generation: opened.control?.generation ?? current?.generation ?? 0,
        timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
      });
      return browserToolResultSchemas.browser_navigate.parse(
        await sendBrowserRequest(broker, navigateRequest),
      );
    }
    return opened;
  }

  if (tool === "browser_status") {
    const input = parseInput(browserToolInputSchemas.browser_status, call.input, "browser_status");
    const { tabId } = input;
    const generation =
      tabId === undefined ? 0 : toolGeneration(broker, scope, context.instanceId, tabId, true);
    const statusRequest = request(
      "status",
      {},
      {
        ...(tabId === undefined ? {} : { tabId }),
        generation,
        timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
      },
    );
    return browserToolResultSchemas.browser_status.parse(
      await sendBrowserRequest(broker, statusRequest),
    );
  }

  if (tool === "browser_dialog") {
    const input = parseInput(browserToolInputSchemas.browser_dialog, call.input, "browser_dialog");
    const { tabId, ...operationInput } = input;
    const dialogRequest = request("dialog", operationInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
    });
    return browserToolResultSchemas.browser_dialog.parse(
      await sendBrowserRequest(broker, dialogRequest),
    );
  }

  if (tool === "browser_navigate") {
    const input = parseInput(
      browserToolInputSchemas.browser_navigate,
      call.input,
      "browser_navigate",
    );
    const { tabId, ...operationInput } = input;
    const navigateRequest = request("navigate", operationInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: browserToolTimeoutMs(tool, input),
    });
    return browserToolResultSchemas.browser_navigate.parse(
      await sendBrowserRequest(broker, navigateRequest),
    );
  }

  if (tool === "browser_resize") {
    const input = parseInput(browserToolInputSchemas.browser_resize, call.input, "browser_resize");
    const { tabId, ...operationInput } = input;
    const resizeRequest = request("resize", operationInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: browserToolTimeoutMs(tool, input),
    });
    return browserToolResultSchemas.browser_resize.parse(
      await sendBrowserRequest(broker, resizeRequest),
    );
  }

  if (tool === "browser_set_appearance") {
    const input = parseInput(
      browserToolInputSchemas.browser_set_appearance,
      call.input,
      "browser_set_appearance",
    );
    const { tabId, ...operationInput } = input;
    const appearanceRequest = request("setColorScheme", operationInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
    });
    return browserToolResultSchemas.browser_set_appearance.parse(
      await sendBrowserRequest(broker, appearanceRequest),
    );
  }

  if (tool === "browser_snapshot") {
    const input = parseInput(
      browserToolInputSchemas.browser_snapshot,
      call.input,
      "browser_snapshot",
    );
    const { tabId, includeImage, save } = input;
    const snapshotInput = {
      ...(save === true ? { fullScreenshot: true } : {}),
      ...(includeImage !== true && save !== true ? { pixelsRequired: false } : {}),
    };
    const snapshotRequest = request("snapshot", snapshotInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
    });
    return browserToolResultSchemas.browser_snapshot.parse(
      await sendBrowserRequest(broker, snapshotRequest),
    );
  }

  if (tool === "browser_act") {
    const input = parseInput(browserToolInputSchemas.browser_act, call.input, "browser_act");
    const { action, tabId, timeoutMs, ...rest } = input;
    if (rest.modifiers !== undefined && action !== "press")
      throw new RemoteError(
        "validation_failed",
        `${action} does not take modifiers; only press does.`,
      );
    const actionSchema = browserAutomationActInputSchemas[action];
    const supportsTimeout = "timeoutMs" in actionSchema.shape;
    const decoded = parseInput(
      actionSchema,
      supportsTimeout && timeoutMs !== undefined ? { ...rest, timeoutMs } : rest,
      action,
    ) as { timeoutMs?: number | undefined; [key: string]: unknown };
    const decodedTimeoutMs =
      supportsTimeout && typeof decoded.timeoutMs === "number" ? decoded.timeoutMs : undefined;
    const actRequest = request(action, decoded, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: decodedTimeoutMs ?? BROKER_DEFAULT_TIMEOUT_MS,
    });
    const result = await sendBrowserRequest(broker, actRequest);
    return browserToolResultSchemas.browser_act.parse(
      action === "select" && typeof result === "object" && result !== null ? result : {},
    );
  }

  if (tool === "browser_evaluate") {
    const input = parseInput(
      browserToolInputSchemas.browser_evaluate,
      call.input,
      "browser_evaluate",
    );
    const { tabId, ...operationInput } = input;
    const evaluateRequest = request("evaluate", operationInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
    });
    const value = await sendBrowserRequest(broker, evaluateRequest);
    return browserToolResultSchemas.browser_evaluate.parse({ value: value ?? null });
  }

  if (tool === "browser_wait_for") {
    const input = parseInput(
      browserToolInputSchemas.browser_wait_for,
      call.input,
      "browser_wait_for",
    );
    const { tabId, ...operationInput } = input;
    const waitRequest = request("waitFor", operationInput, {
      ...(tabId === undefined ? {} : { tabId }),
      generation: toolGeneration(broker, scope, context.instanceId, tabId, true),
      timeoutMs: browserToolTimeoutMs(tool, input),
    });
    await sendBrowserRequest(broker, waitRequest);
    return browserToolResultSchemas.browser_wait_for.parse({});
  }

  if (tool === "browser_recording_start") {
    const input = parseInput(
      browserToolInputSchemas.browser_recording_start,
      call.input,
      "browser_recording_start",
    );
    const recordingRequest = request(
      "recordingStart",
      {},
      {
        ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
        generation: toolGeneration(broker, scope, context.instanceId, input.tabId, true),
        timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
      },
    );
    const status = await sendBrowserRequest(broker, recordingRequest);
    return browserToolResultSchemas.browser_recording_start.parse({
      ...(typeof status === "object" && status !== null ? status : {}),
      maxSizeBytes: BROWSER_TOOL_RECORDING_MAX_SIZE_BYTES,
    });
  }

  if (tool === "browser_recording_stop") {
    const input = parseInput(
      browserToolInputSchemas.browser_recording_stop,
      call.input,
      "browser_recording_stop",
    );
    const recordingRequest = request(
      "recordingStop",
      {},
      {
        ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
        generation: toolGeneration(broker, scope, context.instanceId, input.tabId, true),
        timeoutMs: BROWSER_RECORDING_STOP_TIMEOUT_MS,
      },
    );
    return browserToolResultSchemas.browser_recording_stop.parse(
      await sendBrowserRequest(broker, recordingRequest),
    );
  }

  if (tool === "browser_close") {
    const input = parseInput(browserToolInputSchemas.browser_close, call.input, "browser_close");
    const closeRequest = request(
      "close",
      {},
      {
        tabId: input.tabId,
        generation: toolGeneration(broker, scope, context.instanceId, input.tabId, true),
        timeoutMs: BROKER_DEFAULT_TIMEOUT_MS,
      },
    );
    await sendBrowserRequest(broker, closeRequest);
    return browserToolResultSchemas.browser_close.parse({});
  }

  throw new RemoteError("validation_failed", `Unknown browser tool: ${String(tool)}`);
}

export function browserToolsEnabledForProject(projectId: string): boolean {
  const row = db
    .select({ browserEnabled: projectProfile.browserEnabled })
    .from(projectProfile)
    .where(eq(projectProfile.projectId, projectId))
    .get();
  return row?.browserEnabled ?? true;
}
