import { createServerFn } from "@tanstack/react-start";
import type { ZodError } from "zod";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { fieldErrorsFrom } from "../../contracts/agent";
import {
  answerProjectPiLoginPromptInput,
  fetchProjectPiModelsInput,
  listProjectPiStateInput,
  logoutProjectPiProviderInput,
  piLoginLookupInput,
  piLoginSnapshotSchema,
  piProviderValidationSchema,
  projectPiFetchedModelsSchema,
  projectPiStateSchema,
  removeProjectPiCustomProviderInput,
  saveProjectPiCustomProviderInput,
  startProjectPiLoginInput,
  validateProjectPiProviderInput,
  type PiFetchedModel,
  type PiLoginSnapshot,
  type PiProviderValidation,
  type ProjectPiResult,
  type ProjectPiState,
} from "../../contracts/project-pi";
import { fail, ok, toAppError } from "../../contracts/result";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function safeFailure(error: unknown, requestId: string): Promise<ProjectPiResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[project-pi] 请求失败", { requestId });
  return fail({ code: "internal", message: "内部错误", requestId });
}

async function requireProjectUser(
  headers: Headers,
  projectId: string,
  requestId: string,
): Promise<
  | { ok: true; owner: { userId: string; projectId: string; requestId: string } }
  | { ok: false; result: ProjectPiResult<never> }
> {
  const { requireSession } = await import("../session");
  const session = await requireSession(headers, requestId);
  if (!session.ok) return { ok: false, result: session };
  const { getProjectProfile } = await import("../../domain/project-config");
  getProjectProfile(projectId, { userId: session.data.userId, requestId });
  return {
    ok: true,
    owner: { userId: session.data.userId, projectId, requestId },
  };
}

function parseFailure(
  parsed: { success: false; error: ZodError },
  requestId: string,
): ProjectPiResult<never> {
  return {
    ...fail(toAppError(parsed.error, requestId)),
    fieldErrors: fieldErrorsFrom(parsed.error),
  };
}

export async function listProjectPiStateBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<ProjectPiState>> {
  try {
    const parsed = listProjectPiStateInput.safeParse(raw ?? {});
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { listProjectPiState } = await import("../pi-host/project-pi");
    const state = await listProjectPiState(
      { projectId: parsed.data.projectId },
      { userId: auth.owner.userId, requestId },
    );
    return ok(projectPiStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function logoutProjectPiProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<ProjectPiState>> {
  try {
    const parsed = logoutProjectPiProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { logoutProjectPiProvider } = await import("../pi-host/project-pi");
    const state = await logoutProjectPiProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(projectPiStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function validateProjectPiProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<PiProviderValidation>> {
  try {
    const parsed = validateProjectPiProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { validateProjectPiProvider } = await import("../pi-host/project-pi");
    const result = await validateProjectPiProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(piProviderValidationSchema.parse(result), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function fetchProjectPiModelsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<PiFetchedModel[]>> {
  try {
    const parsed = fetchProjectPiModelsInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { fetchProjectPiCustomProviderModels } = await import("../pi-host/project-pi");
    const models = await fetchProjectPiCustomProviderModels(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(projectPiFetchedModelsSchema.parse(models), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function saveProjectPiCustomProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<ProjectPiState>> {
  try {
    const parsed = saveProjectPiCustomProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { saveProjectPiCustomProvider } = await import("../pi-host/project-pi");
    const state = await saveProjectPiCustomProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(projectPiStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function removeProjectPiCustomProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<ProjectPiState>> {
  try {
    const parsed = removeProjectPiCustomProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { removeProjectPiCustomProvider } = await import("../pi-host/project-pi");
    const state = await removeProjectPiCustomProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(projectPiStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function startProjectPiLoginBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<PiLoginSnapshot>> {
  try {
    const parsed = startProjectPiLoginInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = await getPiLoginManager().start(
      { userId: auth.owner.userId, projectId: parsed.data.projectId },
      parsed.data.providerId,
      parsed.data.authType,
    );
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function getProjectPiLoginBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<PiLoginSnapshot>> {
  try {
    const parsed = piLoginLookupInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = getPiLoginManager().get(
      { userId: auth.owner.userId, projectId: parsed.data.projectId },
      parsed.data.loginId,
    );
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function answerProjectPiLoginPromptBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<PiLoginSnapshot>> {
  try {
    const parsed = answerProjectPiLoginPromptInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = getPiLoginManager().answer(
      { userId: auth.owner.userId, projectId: parsed.data.projectId },
      parsed.data.loginId,
      parsed.data.promptId,
      parsed.data.answer,
    );
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function cancelProjectPiLoginBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ProjectPiResult<PiLoginSnapshot>> {
  try {
    const parsed = piLoginLookupInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireProjectUser(headers, parsed.data.projectId, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = getPiLoginManager().cancel(
      { userId: auth.owner.userId, projectId: parsed.data.projectId },
      parsed.data.loginId,
    );
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export const listProjectPiStateFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listProjectPiStateBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const logoutProjectPiProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    logoutProjectPiProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const validateProjectPiProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    validateProjectPiProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const fetchProjectPiModelsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    fetchProjectPiModelsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const saveProjectPiCustomProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    saveProjectPiCustomProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const removeProjectPiCustomProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    removeProjectPiCustomProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const startProjectPiLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    startProjectPiLoginBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const getProjectPiLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getProjectPiLoginBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const answerProjectPiLoginPromptFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    answerProjectPiLoginPromptBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const cancelProjectPiLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    cancelProjectPiLoginBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
