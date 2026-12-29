import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import type { z } from "zod";
import {
  inspectProjectSkillsZipInput,
  installProjectSkillsNpxInput,
  installProjectSkillsZipInput,
  listProjectSkillsInput,
  setProjectGlobalSkillsInput,
  type ProjectSkillArchiveInspection,
  type ProjectSkillInstallResult,
  type ProjectSkillsList,
} from "../../contracts/project-skills";
import type { ProjectResult } from "../../contracts/project";
import { fieldErrorsFrom } from "../../contracts/field-errors";
import { fail, ok, toAppError } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function serverDeps() {
  const [session, projectSkills, skills] = await Promise.all([
    import("../session"),
    import("../../domain/project-skills"),
    import("../pi-host/skills"),
  ]);
  return {
    requireSession: session.requireSession,
    ...projectSkills,
    listProjectSkills: skills.listProjectSkills,
  };
}
type ServerDeps = Awaited<ReturnType<typeof serverDeps>>;

async function failure(error: unknown, requestId: string): Promise<ProjectResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[project-skills] 请求失败", { requestId, error });
  return fail({ code: "internal", message: "内部错误", requestId });
}

async function projectSkillsBoundary<T>(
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
    return await operation(deps, { userId: session.data.userId, requestId });
  } catch (error) {
    return failure(error, requestId);
  }
}

function invalidInput(error: z.ZodError, requestId: string): ProjectResult<never> {
  return { ...fail(toAppError(error, requestId)), fieldErrors: fieldErrorsFrom(error) };
}

export async function listProjectSkillsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectSkillsList>> {
  return projectSkillsBoundary<ProjectSkillsList>(headers, requestId, async (deps, context) => {
    const parsed = listProjectSkillsInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    try {
      return ok(
        await deps.listProjectSkills(
          parsed.data.projectId,
          context,
          parsed.data.refresh !== undefined ? { refresh: parsed.data.refresh } : {},
        ),
        requestId,
      );
    } catch (error) {
      if (error instanceof Error && error.message === "skill_catalog_unavailable") {
        return fail({
          code: "validation_failed",
          message: "技能列表暂不可用，请确认宿主已安装托管 Pi。",
          requestId,
        });
      }
      throw error;
    }
  });
}

export async function setProjectGlobalSkillsEnabledBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectSkillsList>> {
  return projectSkillsBoundary<ProjectSkillsList>(headers, requestId, async (deps, context) => {
    const parsed = setProjectGlobalSkillsInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    deps.setProjectGlobalSkillsEnabled(parsed.data, context);
    return ok(
      await deps.listProjectSkills(parsed.data.projectId, context, { refresh: true }),
      requestId,
    );
  });
}

export async function inspectProjectSkillsZipBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectSkillArchiveInspection>> {
  return projectSkillsBoundary<ProjectSkillArchiveInspection>(
    headers,
    requestId,
    async (deps, context) => {
      const parsed = inspectProjectSkillsZipInput.safeParse(raw);
      if (!parsed.success) return invalidInput(parsed.error, requestId);
      return ok(deps.inspectProjectSkillsZip(parsed.data, context), requestId);
    },
  );
}

export async function installProjectSkillsZipBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectSkillInstallResult>> {
  return projectSkillsBoundary<ProjectSkillInstallResult>(
    headers,
    requestId,
    async (deps, context) => {
      const parsed = installProjectSkillsZipInput.safeParse(raw);
      if (!parsed.success) return invalidInput(parsed.error, requestId);
      const installed = await deps.installProjectSkillsZip(parsed.data, context);
      const list = await deps.listProjectSkills(parsed.data.projectId, context, { refresh: true });
      return ok({ installed, list }, requestId);
    },
  );
}

export async function installProjectSkillsNpxBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectResult<ProjectSkillInstallResult>> {
  return projectSkillsBoundary<ProjectSkillInstallResult>(
    headers,
    requestId,
    async (deps, context) => {
      const parsed = installProjectSkillsNpxInput.safeParse(raw);
      if (!parsed.success) return invalidInput(parsed.error, requestId);
      const installed = await deps.installProjectSkillsFromNpx(parsed.data, context);
      const list = await deps.listProjectSkills(parsed.data.projectId, context, { refresh: true });
      return ok({ installed, list }, requestId);
    },
  );
}

export const listProjectSkillsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listProjectSkillsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const setProjectGlobalSkillsEnabledFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    setProjectGlobalSkillsEnabledBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const inspectProjectSkillsZipFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    inspectProjectSkillsZipBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const installProjectSkillsZipFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    installProjectSkillsZipBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const installProjectSkillsNpxFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    installProjectSkillsNpxBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
