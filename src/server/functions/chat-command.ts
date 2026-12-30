import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { chatCommandInput, chatCommandStateInput } from "../../contracts/chat-command";
import type { ChatCommandResult, ChatCommandState } from "../../contracts/chat-command";
import { fail, ok, toAppError } from "../../contracts/result";
import type { ChatResult } from "../../contracts/chat";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function loadDeps() {
  const [session, command] = await Promise.all([
    import("../session"),
    import("../../domain/chat-command"),
  ]);
  return { requireSession: session.requireSession, ...command };
}

type CommandDeps = Awaited<ReturnType<typeof loadDeps>>;

async function boundary<T>(
  headers: Headers,
  requestId: string,
  operation: (deps: CommandDeps, ctx: { userId: string; requestId: string }) => T | Promise<T>,
): Promise<ChatResult<T>> {
  let recordDiagnostic: ((input: import("../diagnostics").DiagnosticInput) => boolean) | undefined;
  try {
    ({ recordDiagnostic } = await import("../diagnostics"));
    const d = await loadDeps();
    const session = await d.requireSession(headers, requestId);
    if (!session.ok) return session;
    return ok(await operation(d, { userId: session.data.userId, requestId }), requestId);
  } catch (error) {
    const mapped = await toDomainAppError(error, requestId);
    if (mapped) return fail(mapped);
    console.error("[chat-command] 请求失败", { requestId, error });
    recordDiagnostic?.({
      level: "error",
      event: "chat-command.request_failed",
      requestId,
      message: "Chat 命令请求失败",
      data: { code: "internal" },
    });
    return fail({ ...toAppError(error, requestId), code: "internal", message: "内部错误" });
  }
}

export async function getChatCommandStateBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatCommandState>> {
  return boundary(headers, requestId, (d, ctx) => {
    const input = chatCommandStateInput.parse(raw);
    return d.getChatCommandState(input.chatId, ctx, new Date().getTime());
  });
}

export async function runChatCommandBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatCommandResult>> {
  return boundary(headers, requestId, (d, ctx) => {
    const input = chatCommandInput.parse(raw);
    return d.startChatCommand({ ...input, ctx, now: new Date().getTime() });
  });
}

export const getChatCommandStateFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getChatCommandStateBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const runChatCommandFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    runChatCommandBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
