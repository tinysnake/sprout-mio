import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import type { z } from "zod";
import {
  listProjectMcpServersInput,
  removeProjectMcpServerInput,
  saveProjectMcpServersInput,
  setProjectMcpServerEnabledInput,
  type ProjectMcpServerList,
} from "../../contracts/project-mcp";
import type { ProjectResult } from "../../contracts/project";
import { fieldErrorsFrom } from "../../contracts/field-errors";
import { fail, ok, toAppError } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function serverDeps() {
  const [session, projectMcp] = await Promise.all([
    import("../session"),
    import("../../domain/project-mcp"),
  ]);
  return { requireSession: session.requireSession, ...projectMcp };
}
type ServerDeps = Awaited<ReturnType<typeof serverDeps>>;

async function failure(error: unknown, requestId: string): Promise<ProjectResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[project-mcp] 请求失败", { requestId, error });
  return fail({ code: "internal", message: "内部错误", requestId });
}

async function projectMcpBoundary<T>(
  headers: Headers,
  requestId: string,
  operation: (
    deps: ServerDeps,
    context: ProjectContext,
  ) => ProjectResult<T> | Promise<ProjectResult<T>>,
): Promise<ProjectResult<T>> {
  try {
    const deps = await serverDeps();
    const session = await deps.requireSession(headers, requestId);
    if (!session.ok) return session;
    return operation(deps, { userId: session.data.userId, requestId });
  } catch (error) {
    return failure(error, requestId);
  }
}

function invalidInput(error: z.ZodError, requestId: string): ProjectResult<never> {
  return { ...fail(toAppError(error, requestId)), fieldErrors: fieldErrorsFrom(error) };
}

export async function listProjectMcpServersBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectMcpServerList>> {
  return projectMcpBoundary<ProjectMcpServerList>(headers, requestId, (deps, context) => {
    const parsed = listProjectMcpServersInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.listProjectMcpServers(parsed.data, context), requestId);
  });
}

export async function saveProjectMcpServersBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectMcpServerList>> {
  return projectMcpBoundary<ProjectMcpServerList>(headers, requestId, (deps, context) => {
    const parsed = saveProjectMcpServersInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.saveProjectMcpServers(parsed.data, context), requestId);
  });
}

export async function setProjectMcpServerEnabledBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectMcpServerList>> {
  return projectMcpBoundary<ProjectMcpServerList>(headers, requestId, (deps, context) => {
    const parsed = setProjectMcpServerEnabledInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.setProjectMcpServerEnabled(parsed.data, context), requestId);
  });
}

export async function removeProjectMcpServerBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectMcpServerList>> {
  return projectMcpBoundary<ProjectMcpServerList>(headers, requestId, (deps, context) => {
    const parsed = removeProjectMcpServerInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.removeProjectMcpServer(parsed.data, context), requestId);
  });
}

export const listProjectMcpServersFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listProjectMcpServersBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const saveProjectMcpServersFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    saveProjectMcpServersBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const setProjectMcpServerEnabledFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    setProjectMcpServerEnabledBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const removeProjectMcpServerFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    removeProjectMcpServerBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
