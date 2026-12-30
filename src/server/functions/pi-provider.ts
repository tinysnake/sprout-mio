import { createServerFn } from "@tanstack/react-start";
import type { ZodError } from "zod";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { fieldErrorsFrom } from "../../contracts/agent";
import {
  answerPiProviderLoginPromptInput,
  fetchPiCustomProviderModelsInput,
  listPiProviderStateInput,
  logoutPiProviderInput,
  piLoginLookupInput,
  piLoginSnapshotSchema,
  piProviderValidationSchema,
  piFetchedModelsSchema,
  piProviderStateSchema,
  removePiCustomProviderInput,
  savePiCustomProviderInput,
  startPiProviderLoginInput,
  validatePiProviderInput,
  type PiFetchedModel,
  type PiLoginSnapshot,
  type PiProviderValidation,
  type PiProviderResult,
  type PiProviderState,
} from "../../contracts/pi-provider";
import { fail, ok, toAppError } from "../../contracts/result";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function safeFailure(error: unknown, requestId: string): Promise<PiProviderResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[pi-provider] 请求失败", { requestId });
  return fail({ code: "internal", message: "内部错误", requestId });
}

async function requireSessionUser(
  headers: Headers,
  requestId: string,
): Promise<
  | { ok: true; owner: { userId: string; requestId: string } }
  | { ok: false; result: PiProviderResult<never> }
> {
  const { requireSession } = await import("../session");
  const session = await requireSession(headers, requestId);
  if (!session.ok) return { ok: false, result: session };
  return {
    ok: true,
    owner: { userId: session.data.userId, requestId },
  };
}

function parseFailure(
  parsed: { success: false; error: ZodError },
  requestId: string,
): PiProviderResult<never> {
  return {
    ...fail(toAppError(parsed.error, requestId)),
    fieldErrors: fieldErrorsFrom(parsed.error),
  };
}

export async function listPiProviderStateBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiProviderState>> {
  try {
    const parsed = listPiProviderStateInput.safeParse(raw ?? {});
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { listPiProviderState } = await import("../pi-host/pi-provider");
    const state = await listPiProviderState({}, { userId: auth.owner.userId, requestId });
    return ok(piProviderStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function logoutPiProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiProviderState>> {
  try {
    const parsed = logoutPiProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { logoutPiProvider } = await import("../pi-host/pi-provider");
    const state = await logoutPiProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(piProviderStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function validatePiProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiProviderValidation>> {
  try {
    const parsed = validatePiProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { validatePiProvider } = await import("../pi-host/pi-provider");
    const result = await validatePiProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(piProviderValidationSchema.parse(result), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function fetchPiCustomProviderModelsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiFetchedModel[]>> {
  try {
    const parsed = fetchPiCustomProviderModelsInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { fetchPiCustomProviderModels } = await import("../pi-host/pi-provider");
    const models = await fetchPiCustomProviderModels(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(piFetchedModelsSchema.parse(models), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function savePiCustomProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiProviderState>> {
  try {
    const parsed = savePiCustomProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { savePiCustomProvider } = await import("../pi-host/pi-provider");
    const state = await savePiCustomProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(piProviderStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function removePiCustomProviderBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiProviderState>> {
  try {
    const parsed = removePiCustomProviderInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { removePiCustomProvider } = await import("../pi-host/pi-provider");
    const state = await removePiCustomProvider(parsed.data, {
      userId: auth.owner.userId,
      requestId,
    });
    return ok(piProviderStateSchema.parse(state), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function startPiProviderLoginBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiLoginSnapshot>> {
  try {
    const parsed = startPiProviderLoginInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = await getPiLoginManager().start(
      { userId: auth.owner.userId },
      parsed.data.providerId,
      parsed.data.authType,
    );
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function getPiProviderLoginBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiLoginSnapshot>> {
  try {
    const parsed = piLoginLookupInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = getPiLoginManager().get({ userId: auth.owner.userId }, parsed.data.loginId);
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function answerPiProviderLoginPromptBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiLoginSnapshot>> {
  try {
    const parsed = answerPiProviderLoginPromptInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = getPiLoginManager().answer(
      { userId: auth.owner.userId },
      parsed.data.loginId,
      parsed.data.promptId,
      parsed.data.answer,
    );
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function cancelPiProviderLoginBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<PiProviderResult<PiLoginSnapshot>> {
  try {
    const parsed = piLoginLookupInput.safeParse(raw);
    if (!parsed.success) return parseFailure(parsed, requestId);
    const auth = await requireSessionUser(headers, requestId);
    if (!auth.ok) return auth.result;
    const { getPiLoginManager } = await import("../pi-host/provider-login");
    const snapshot = getPiLoginManager().cancel({ userId: auth.owner.userId }, parsed.data.loginId);
    return ok(piLoginSnapshotSchema.parse(snapshot), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export const listPiProviderStateFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listPiProviderStateBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const logoutPiProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    logoutPiProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const validatePiProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    validatePiProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const fetchPiCustomProviderModelsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    fetchPiCustomProviderModelsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const savePiCustomProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    savePiCustomProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const removePiCustomProviderFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    removePiCustomProviderBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const startPiProviderLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    startPiProviderLoginBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const getPiProviderLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getPiProviderLoginBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const answerPiProviderLoginPromptFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    answerPiProviderLoginPromptBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const cancelPiProviderLoginFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    cancelPiProviderLoginBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
