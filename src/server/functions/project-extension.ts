import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import type { z } from "zod";
import {
  addProjectExtensionInput,
  listProjectExtensionsInput,
  removeProjectExtensionInput,
} from "../../contracts/project-extension";
import type { ProjectExtension, ProjectExtensionList } from "../../contracts/project-extension";
import type { ProjectResult } from "../../contracts/project";
import { fieldErrorsFrom } from "../../contracts/field-errors";
import { fail, ok, toAppError } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function serverDeps() {
  const [session, extension] = await Promise.all([
    import("../session"),
    import("../../domain/project-extension"),
  ]);
  return { requireSession: session.requireSession, ...extension };
}
type ServerDeps = Awaited<ReturnType<typeof serverDeps>>;

async function failure(error: unknown, requestId: string): Promise<ProjectResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[project-extension] 请求失败", { requestId, error });
  return fail({ code: "internal", message: "内部错误", requestId });
}

async function projectExtensionBoundary<T>(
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

export async function listProjectExtensionsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectExtensionList>> {
  return projectExtensionBoundary<ProjectExtensionList>(headers, requestId, (deps, context) => {
    const parsed = listProjectExtensionsInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.listProjectExtensions(parsed.data, context), requestId);
  });
}

export async function addProjectExtensionBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectExtension>> {
  return projectExtensionBoundary<ProjectExtension>(headers, requestId, async (deps, context) => {
    const parsed = addProjectExtensionInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(await deps.addProjectExtension(parsed.data, context), requestId);
  });
}

export async function removeProjectExtensionBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectExtension>> {
  return projectExtensionBoundary<ProjectExtension>(headers, requestId, async (deps, context) => {
    const parsed = removeProjectExtensionInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(await deps.removeProjectExtension(parsed.data, context), requestId);
  });
}

export const listProjectExtensionsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listProjectExtensionsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const addProjectExtensionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    addProjectExtensionBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const removeProjectExtensionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    removeProjectExtensionBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
