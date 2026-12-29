import { z } from "zod";
import {
  browserAutomationOpenInputSchema,
  browserAutomationOperationSchema,
  type BrowserAutomationOperation,
} from "../../contracts/browser-automation";
import {
  browserChatIdSchema,
  browserTabIdSchema,
  type BrowserListResult,
} from "../../contracts/browser";
import { environmentIdSchema } from "../../contracts/environment";
import { fail, ok, toAppError } from "../../contracts/result";
import type { AppResult } from "../../contracts/result";
import { initializeRequestContext, REQUEST_ID_HEADER } from "../request-context";
import {
  BrowserBrokerError,
  type BrowserBroker,
  type BrowserChannelScope,
  type BrowserFrame,
} from "./broker";
import { BrowserControlInterrupted } from "./session-control";

export const BROWSER_CHANNEL_DEFAULT_FRAME_INTERVAL_MS = 250;
export const BROWSER_CHANNEL_DEFAULT_HEARTBEAT_MS = 15_000;
export const BROWSER_CHANNEL_MAX_QUEUED_FRAMES = 64;

const scopeShape = {
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
};

export const browserChannelQuerySchema = z.strictObject({
  ...scopeShape,
  tabId: browserTabIdSchema.optional(),
});
export type BrowserChannelQuery = z.infer<typeof browserChannelQuerySchema>;

export const browserChannelCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...scopeShape,
    tabId: browserTabIdSchema,
    action: z.literal("take"),
  }),
  z.strictObject({
    ...scopeShape,
    tabId: browserTabIdSchema,
    action: z.literal("release"),
  }),
  z.strictObject({
    ...scopeShape,
    tabId: browserTabIdSchema,
    action: z.literal("status"),
  }),
  z.strictObject({
    ...scopeShape,
    action: z.literal("open"),
    input: browserAutomationOpenInputSchema.optional(),
  }),
  z.strictObject({
    ...scopeShape,
    tabId: browserTabIdSchema,
    action: z.literal("input"),
    operation: browserAutomationOperationSchema,
    input: z.unknown(),
    timeoutMs: z.number().int().min(1).max(60_000).optional(),
  }),
]);
export type BrowserChannelCommand = z.infer<typeof browserChannelCommandSchema>;

export interface BrowserChannelAuthorizeInput {
  readonly request: Request;
  readonly scope: BrowserChannelScope;
  readonly requestId: string;
}

export type BrowserChannelAuthorizeResult =
  | { readonly ok: true; readonly viewerId: string }
  | { readonly ok: false; readonly status: number; readonly result: AppResult<never> };

export type BrowserChannelAuthorizer = (
  input: BrowserChannelAuthorizeInput,
) => Promise<BrowserChannelAuthorizeResult>;

export interface BrowserTransportOptions {
  readonly broker?: BrowserBroker;
  readonly authorize?: BrowserChannelAuthorizer;
  readonly frameIntervalMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly requireTrustedOrigin?: boolean;
}

const STATUS_BY_CODE: Record<string, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  validation_failed: 400,
  conflict: 409,
};

function requestIdOf(request: Request): string {
  return request.headers.get(REQUEST_ID_HEADER) ?? initializeRequestContext(request).requestId;
}

function responseHeaders(requestId: string, extra: Record<string, string> = {}): Headers {
  return new Headers({
    [REQUEST_ID_HEADER]: requestId,
    "cache-control": "private, no-store",
    ...extra,
  });
}

function failureResponse(requestId: string, result: AppResult<never>, status?: number): Response {
  const code = result.ok === false ? result.error.code : "internal";
  return Response.json(result, {
    status: status ?? STATUS_BY_CODE[code] ?? 500,
    headers: responseHeaders(requestId),
  });
}

async function defaultAuthorize(
  input: BrowserChannelAuthorizeInput,
): Promise<BrowserChannelAuthorizeResult> {
  const [runtime, { requireSession }, { getChat }] = await Promise.all([
    import("../runtime"),
    import("../session"),
    import("../../domain/chat"),
  ]);
  await runtime.runtimeReady;
  const session = await requireSession(input.request.headers, input.requestId);
  if (!session.ok) return { ok: false, status: 401, result: session };
  const ctx = { userId: session.data.userId, requestId: input.requestId };
  try {
    const chat = getChat(input.scope.chatId, ctx);
    const [{ getProjectEnvironment }, { localEnvironmentId }] = await Promise.all([
      import("../environment-view"),
      import("../../domain/environment"),
    ]);
    try {
      getProjectEnvironment(chat.projectId, input.scope.environmentId, ctx);
    } catch (error) {
      // Projects without a persisted environment binding use the implicit local environment.
      if (input.scope.environmentId !== localEnvironmentId(chat.projectId)) throw error;
    }
    return { ok: true, viewerId: session.data.userId };
  } catch (error) {
    const { toDomainAppError } = await import("../functions/domain-errors");
    const mapped = await toDomainAppError(error, input.requestId);
    if (mapped) {
      return {
        ok: false,
        status: STATUS_BY_CODE[mapped.code] ?? 400,
        result: fail(mapped),
      };
    }
    console.error("[browser] authorize failed", { requestId: input.requestId, error });
    const result = fail({
      code: "internal" as const,
      message: "内部错误",
      requestId: input.requestId,
    });
    return { ok: false, status: 500, result };
  }
}

async function resolveBroker(options: BrowserTransportOptions): Promise<BrowserBroker> {
  if (options.broker) return options.broker;
  const runtime = await import("../runtime");
  await runtime.runtimeReady;
  const service = await import("./service");
  return service.browserBroker();
}

function hashText(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function frameSignature(frame: BrowserFrame): string {
  return [
    frame.tabId,
    frame.generation,
    frame.serverEpoch,
    frame.updatedAt,
    frame.url,
    frame.title,
    frame.loading,
    frame.screenshot.width,
    frame.screenshot.height,
    hashText(frame.screenshot.data),
  ].join("\u0000");
}

function brokerFailure(requestId: string, error: unknown): Response {
  if (error instanceof BrowserBrokerError) {
    const code =
      error._tag === "BrowserAutomationTabNotFoundError"
        ? ("not_found" as const)
        : error.reason === "humanControl" ||
            error.reason === "agentMismatch" ||
            error.reason === "unclaimedTab"
          ? ("forbidden" as const)
          : ("conflict" as const);
    return failureResponse(requestId, fail({ code, message: error.message, requestId }));
  }
  if (error instanceof BrowserControlInterrupted) {
    const code =
      error.reason === "agentMismatch" ||
      error.reason === "humanControl" ||
      error.reason === "unclaimedTab"
        ? ("forbidden" as const)
        : ("conflict" as const);
    return failureResponse(requestId, fail({ code, message: error.message, requestId }));
  }
  console.error("[browser] command failed", { requestId, error });
  return failureResponse(
    requestId,
    fail({ code: "internal" as const, message: "内部错误", requestId }),
    500,
  );
}

export async function browserEventsResponse(
  request: Request,
  options: BrowserTransportOptions = {},
): Promise<Response> {
  const requestId = requestIdOf(request);
  const url = new URL(request.url);
  const parsed = browserChannelQuerySchema.safeParse({
    environmentId: url.searchParams.get("environmentId") ?? "",
    chatId: url.searchParams.get("chatId") ?? "",
    ...(url.searchParams.get("tabId") ? { tabId: url.searchParams.get("tabId") } : {}),
  });
  if (!parsed.success) {
    return failureResponse(requestId, fail(toAppError(parsed.error, requestId)));
  }
  const query = parsed.data;
  const scope: BrowserChannelScope = {
    environmentId: query.environmentId,
    chatId: query.chatId,
  };
  const broker = await resolveBroker(options);
  const authorize = options.authorize ?? defaultAuthorize;
  const authorized = await authorize({ request, scope, requestId });
  if (!authorized.ok) return failureResponse(requestId, authorized.result, authorized.status);

  const frameIntervalMs = options.frameIntervalMs ?? BROWSER_CHANNEL_DEFAULT_FRAME_INTERVAL_MS;
  const heartbeatMs = options.heartbeatMs ?? BROWSER_CHANNEL_DEFAULT_HEARTBEAT_MS;
  const now = options.now ?? Date.now;
  const viewerId = authorized.viewerId;
  const encoder = new TextEncoder();
  let close = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let writable = true;
      let released = false;
      let unsubscribe = () => {};
      let frameTimer: ReturnType<typeof setInterval> | undefined;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let frameInFlight = false;
      const known = new Map<string, { generation: number; serverEpoch: string }>();
      const lastFrames = new Map<string, string>();
      let lastEpoch: string;

      const release = () => {
        if (released) return;
        released = true;
        writable = false;
        if (frameTimer) clearInterval(frameTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        frameTimer = undefined;
        heartbeatTimer = undefined;
        unsubscribe();
        request.signal.removeEventListener("abort", release);
        try {
          controller.close();
        } catch {}
        void broker.disconnectViewer(viewerId, scope).catch(() => undefined);
      };
      close = release;

      const write = (event: string, data: unknown) => {
        if (!writable) return;
        const backlog = controller.desiredSize;
        if (backlog !== null && backlog < -BROWSER_CHANNEL_MAX_QUEUED_FRAMES) {
          release();
          return;
        }
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          release();
        }
      };

      let initial: BrowserListResult;
      try {
        initial = broker.list(scope);
      } catch (error) {
        console.error("[browser] list failed", { requestId, error });
        release();
        return;
      }
      lastEpoch = initial.serverEpoch;
      for (const session of initial.sessions) {
        known.set(session.tabId, {
          generation: session.generation,
          serverEpoch: session.serverEpoch,
        });
      }
      write("ready", initial);

      unsubscribe = broker.subscribe(scope, (event) => {
        if (!writable) return;
        const previous = known.get(event.tabId);
        if (event.serverEpoch !== lastEpoch) {
          lastEpoch = event.serverEpoch;
          known.clear();
          lastFrames.clear();
          write("invalidate", {
            reason: "serverEpoch",
            serverEpoch: event.serverEpoch,
            tabId: event.tabId,
            generation: event.generation,
          });
        } else if (
          previous &&
          (previous.generation !== event.generation || previous.serverEpoch !== event.serverEpoch)
        ) {
          lastFrames.delete(event.tabId);
          write("invalidate", {
            reason: "generation",
            serverEpoch: event.serverEpoch,
            tabId: event.tabId,
            generation: event.generation,
          });
        }
        if (event.type === "closed") {
          known.delete(event.tabId);
          lastFrames.delete(event.tabId);
        } else {
          known.set(event.tabId, {
            generation: event.generation,
            serverEpoch: event.serverEpoch,
          });
        }
        write("browser", event);
      });

      const tick = async () => {
        if (!writable || frameInFlight) return;
        frameInFlight = true;
        try {
          let epoch: string;
          try {
            epoch = broker.serverEpoch();
          } catch {
            return;
          }
          if (epoch !== lastEpoch) {
            lastEpoch = epoch;
            known.clear();
            lastFrames.clear();
            write("invalidate", { reason: "serverEpoch", serverEpoch: epoch });
            try {
              write("ready", broker.list(scope));
            } catch {
              release();
              return;
            }
            return;
          }
          const frame = await broker.captureFrame({
            environmentId: query.environmentId,
            chatId: query.chatId,
            viewerId,
            ...(query.tabId === undefined ? {} : { tabId: query.tabId }),
          });
          if (!frame || !writable) return;
          const previous = known.get(frame.tabId);
          if (
            previous &&
            (previous.generation !== frame.generation || previous.serverEpoch !== frame.serverEpoch)
          ) {
            lastFrames.delete(frame.tabId);
            write("invalidate", {
              reason: previous.serverEpoch !== frame.serverEpoch ? "serverEpoch" : "generation",
              serverEpoch: frame.serverEpoch,
              tabId: frame.tabId,
              generation: frame.generation,
            });
          }
          known.set(frame.tabId, {
            generation: frame.generation,
            serverEpoch: frame.serverEpoch,
          });
          const signature = frameSignature(frame);
          if (lastFrames.get(frame.tabId) === signature) return;
          lastFrames.set(frame.tabId, signature);
          write("frame", frame);
        } catch {
        } finally {
          frameInFlight = false;
        }
      };

      void tick();
      frameTimer = setInterval(() => {
        void tick();
      }, frameIntervalMs);
      heartbeatTimer = setInterval(() => {
        write("ping", { at: now() });
      }, heartbeatMs);
      frameTimer.unref?.();
      heartbeatTimer.unref?.();
      request.signal.addEventListener("abort", release, { once: true });
      if (request.signal.aborted) release();
    },
    cancel: () => close(),
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      [REQUEST_ID_HEADER]: requestId,
    },
  });
}

export async function browserCommandResponse(
  request: Request,
  options: BrowserTransportOptions = {},
): Promise<Response> {
  const requestId = requestIdOf(request);
  if (options.requireTrustedOrigin ?? options.authorize === undefined) {
    const [{ config }, { isTrustedOrigin }] = await Promise.all([
      import("../../lib/config"),
      import("../../lib/origin"),
    ]);
    if (
      !isTrustedOrigin(request.headers.get("origin"), config.APP_ORIGIN, config.APP_TRUSTED_ORIGINS)
    ) {
      return failureResponse(
        requestId,
        fail({ code: "forbidden", message: "来源未通过校验", requestId }),
        403,
      );
    }
  }
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return failureResponse(
      requestId,
      fail({ code: "validation_failed", message: "请求体无效", requestId }),
      400,
    );
  }
  const parsed = browserChannelCommandSchema.safeParse(raw);
  if (!parsed.success) {
    return failureResponse(requestId, fail(toAppError(parsed.error, requestId)), 400);
  }
  const command = parsed.data;
  const scope: BrowserChannelScope = {
    environmentId: command.environmentId,
    chatId: command.chatId,
  };
  const broker = await resolveBroker(options);
  const authorize = options.authorize ?? defaultAuthorize;
  const authorized = await authorize({ request, scope, requestId });
  if (!authorized.ok) return failureResponse(requestId, authorized.result, authorized.status);
  const viewerId = authorized.viewerId;
  try {
    if (command.action === "take") {
      const snapshot = await broker.take({
        environmentId: command.environmentId,
        chatId: command.chatId,
        tabId: command.tabId,
        viewerId,
      });
      return Response.json(ok(snapshot, requestId), { headers: responseHeaders(requestId) });
    }
    if (command.action === "release") {
      const snapshot = await broker.release({
        environmentId: command.environmentId,
        chatId: command.chatId,
        tabId: command.tabId,
        viewerId,
      });
      return Response.json(ok(snapshot, requestId), { headers: responseHeaders(requestId) });
    }
    if (command.action === "status") {
      const result = await broker.viewerStatus({
        environmentId: command.environmentId,
        chatId: command.chatId,
        tabId: command.tabId,
        viewerId,
      });
      return Response.json(ok(result, requestId), { headers: responseHeaders(requestId) });
    }
    if (command.action === "open") {
      const result = await broker.viewerOpen({
        environmentId: command.environmentId,
        chatId: command.chatId,
        viewerId,
        ...(command.input === undefined ? {} : { input: command.input }),
      });
      return Response.json(ok(result, requestId), { headers: responseHeaders(requestId) });
    }
    const result = await broker.humanAction({
      environmentId: command.environmentId,
      chatId: command.chatId,
      tabId: command.tabId,
      viewerId,
      requestId,
      operation: command.operation as BrowserAutomationOperation,
      input: command.input,
      ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
    });
    return Response.json(ok(result, requestId), { headers: responseHeaders(requestId) });
  } catch (error) {
    return brokerFailure(requestId, error);
  }
}
