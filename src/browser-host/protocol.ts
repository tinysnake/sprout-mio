import { z } from "zod";
import {
  browserAutomationRequestSchema,
  browserAutomationResponseSchema,
  type BrowserAutomationRequest,
  type BrowserAutomationResponse,
  type BrowserAutomationErrorTag,
} from "../contracts/browser-automation.ts";
import {
  browserHostHelloSchema,
  browserHostSetupSchema,
  type BrowserHostHello,
  type BrowserHostSetup,
} from "../contracts/browser-host.ts";
import { BROWSER_HOST_CLIENT_ID, BROWSER_HOST_CONNECTION_ID } from "./limits.ts";
import { isBrowserHostOperationError, toHostOperationError } from "./errors.ts";

export const browserHostHelloMessageSchema = z.strictObject({
  type: z.literal("hello"),
  hello: browserHostHelloSchema,
});
export type BrowserHostHelloMessage = z.infer<typeof browserHostHelloMessageSchema>;

export const browserHostSetupMessageSchema = z.strictObject({
  type: z.literal("setup"),
  setup: browserHostSetupSchema,
});
export type BrowserHostSetupMessage = z.infer<typeof browserHostSetupMessageSchema>;

export const browserHostResponseMessageSchema = z.strictObject({
  type: z.literal("response"),
  response: browserAutomationResponseSchema,
});
export type BrowserHostResponseMessage = z.infer<typeof browserHostResponseMessageSchema>;

export const browserHostHostMessageSchema = z.discriminatedUnion("type", [
  browserHostHelloMessageSchema,
  browserHostSetupMessageSchema,
  browserHostResponseMessageSchema,
]);
export type BrowserHostHostMessage = z.infer<typeof browserHostHostMessageSchema>;

export const browserHostRequestMessageSchema = z.strictObject({
  type: z.literal("request"),
  request: browserAutomationRequestSchema,
});
export type BrowserHostRequestMessage = z.infer<typeof browserHostRequestMessageSchema>;

export const browserHostShutdownMessageSchema = z.strictObject({
  type: z.literal("shutdown"),
});
export const browserHostClientMessageSchema = z.discriminatedUnion("type", [
  browserHostRequestMessageSchema,
  browserHostShutdownMessageSchema,
]);
export type BrowserHostClientMessage = z.infer<typeof browserHostClientMessageSchema>;

export function parseBrowserHostClientMessage(line: string): BrowserHostClientMessage {
  return browserHostClientMessageSchema.parse(JSON.parse(line));
}

export function parseBrowserHostHostMessage(line: string): BrowserHostHostMessage {
  return browserHostHostMessageSchema.parse(JSON.parse(line));
}

export function serializeBrowserHostHostMessage(message: BrowserHostHostMessage): string {
  return JSON.stringify(browserHostHostMessageSchema.parse(message));
}

export function helloMessage(hello: BrowserHostHello): BrowserHostHelloMessage {
  return { type: "hello", hello: browserHostHelloSchema.parse(hello) };
}

export function setupMessage(setup: BrowserHostSetup): BrowserHostSetupMessage {
  return { type: "setup", setup: browserHostSetupSchema.parse(setup) };
}

export function successResponse(requestId: string, result: unknown): BrowserAutomationResponse {
  return browserAutomationResponseSchema.parse({
    clientId: BROWSER_HOST_CLIENT_ID,
    connectionId: BROWSER_HOST_CONNECTION_ID,
    requestId,
    ok: true,
    result: result === undefined ? null : result,
  });
}

export function errorResponse(
  requestId: string,
  error: { readonly _tag: string; readonly message: string; readonly detail?: unknown },
): BrowserAutomationResponse {
  return browserAutomationResponseSchema.parse({
    clientId: BROWSER_HOST_CLIENT_ID,
    connectionId: BROWSER_HOST_CONNECTION_ID,
    requestId,
    ok: false,
    error: {
      _tag: error._tag,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    },
  });
}

export function responseForFailure(
  request: BrowserAutomationRequest,
  cause: unknown,
): BrowserAutomationResponse {
  const mapped = toHostOperationError(cause, {
    operation: request.operation,
    timeoutMs: request.timeoutMs,
  });
  return errorResponse(request.requestId, {
    _tag: mapped.tag,
    message: mapped.message,
    detail: mapped.detail,
  });
}

export interface ResponseDispatcher {
  handle(request: BrowserAutomationRequest): Promise<unknown>;
}

export async function dispatchHostRequest(
  dispatcher: ResponseDispatcher,
  request: BrowserAutomationRequest,
): Promise<BrowserAutomationResponse> {
  try {
    const result = await dispatcher.handle(browserAutomationRequestSchema.parse(request));
    return successResponse(request.requestId, result);
  } catch (cause) {
    if (isBrowserHostOperationError(cause)) {
      return errorResponse(request.requestId, {
        _tag: cause.tag,
        message: cause.message,
        ...(cause.detail === undefined ? {} : { detail: cause.detail }),
      });
    }
    return responseForFailure(request, cause);
  }
}

export type { BrowserAutomationErrorTag };
