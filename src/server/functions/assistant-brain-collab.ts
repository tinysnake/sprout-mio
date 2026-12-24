import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import {
  assistantBrainCollabInputSchema,
  cancelAssistantBrainCollabTaskInputSchema,
  type AssistantBrainCollabView,
} from "../../contracts/assistant-brain-collab";
import type { AppResult } from "../../contracts/result";
import { fail, ok } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function serverDeps() {
  const [session, domain] = await Promise.all([
    import("../session"),
    import("../../domain/assistant-brain-collab"),
  ]);
  return { requireSession: session.requireSession, ...domain };
}
type ServerDeps = Awaited<ReturnType<typeof serverDeps>>;

async function boundary<T>(
  headers: Headers,
  requestId: string,
  operation: (deps: ServerDeps, context: ProjectContext) => T,
): Promise<AppResult<T>> {
  try {
    const deps = await serverDeps();
    const session = await deps.requireSession(headers, requestId);
    if (!session.ok) return session;
    return ok(operation(deps, { userId: session.data.userId, requestId }), requestId);
  } catch (error) {
    const mapped = await toDomainAppError(error, requestId);
    if (mapped) return fail(mapped);
    console.error("[assistant-brain-collab] 请求失败", { requestId, error });
    return fail({ code: "internal", message: "内部错误", requestId });
  }
}

export async function getAssistantBrainCollabBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<AssistantBrainCollabView>> {
  return boundary(headers, requestId, (deps, ctx) => {
    const input = assistantBrainCollabInputSchema.parse(raw);
    return deps.getAssistantBrainCollabView(input, ctx);
  });
}

export async function cancelAssistantBrainCollabTaskBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<AssistantBrainCollabView>> {
  return boundary(headers, requestId, (deps, ctx) => {
    const input = cancelAssistantBrainCollabTaskInputSchema.parse(raw);
    return deps.cancelAssistantBrainCollabTask(input, ctx);
  });
}

export const getAssistantBrainCollabFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getAssistantBrainCollabBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const cancelAssistantBrainCollabTaskFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    cancelAssistantBrainCollabTaskBoundary(
      data,
      getRequestHeaders(),
      getRequestContext().requestId,
    ),
  );
