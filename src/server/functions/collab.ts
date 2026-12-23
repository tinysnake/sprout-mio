import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import {
  collabEntriesInputSchema,
  collabSummaryInputSchema,
  systemEventListInputSchema,
} from "../../contracts/collab";
import type { CollabEntryCard, SystemEvent } from "../../contracts/collab";
import type { AppResult } from "../../contracts/result";
import { fail, ok } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function serverDeps() {
  const [session, collab] = await Promise.all([
    import("../session"),
    import("../../domain/collab"),
  ]);
  return { requireSession: session.requireSession, ...collab };
}
type ServerDeps = Awaited<ReturnType<typeof serverDeps>>;

async function collabBoundary<T>(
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
    console.error("[collab] 请求失败", { requestId, error });
    return fail({ code: "internal", message: "内部错误", requestId });
  }
}

export async function listCollabEntriesBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<CollabEntryCard[]>> {
  return collabBoundary(headers, requestId, (deps, ctx) => {
    const { projectId, chatId } = collabEntriesInputSchema.parse(raw);
    return deps.listCollabEntries(projectId, chatId, ctx);
  });
}

export async function getCollabSummaryBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<ReturnType<ServerDeps["getCollabSummary"]>>> {
  return collabBoundary(headers, requestId, (deps, ctx) => {
    const { projectId, collabChatId } = collabSummaryInputSchema.parse(raw);
    return deps.getCollabSummary(projectId, collabChatId, ctx);
  });
}

export async function listSystemEventsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<SystemEvent[]>> {
  return collabBoundary(headers, requestId, (deps, ctx) => {
    const { projectId, status, limit } = systemEventListInputSchema.parse(raw);
    return deps.listSystemEvents(
      projectId,
      ctx,
      { ...(status ? { status } : {}), ...(limit ? { limit } : {}) },
    );
  });
}

export const listCollabEntriesFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listCollabEntriesBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const getCollabSummaryFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getCollabSummaryBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const listSystemEventsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listSystemEventsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
