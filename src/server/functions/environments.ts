import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import {
  environmentIdSchema,
  releaseEnvironmentInputSchema,
  type ProjectEnvironmentView,
  type ReleaseEnvironmentResult,
} from "../../contracts/environment";
import { appIdPattern, ID_PREFIXES } from "../../contracts/ids";
import { fail, ok, toAppError } from "../../contracts/result";
import type { AppResult } from "../../contracts/result";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

type Domain = typeof import("../environment-view");

const projectInput = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
});
const environmentInput = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  environmentId: environmentIdSchema,
});

async function boundary<I, O>(
  raw: unknown,
  headers: Headers,
  requestId: string,
  schema: z.ZodType<I>,
  operation: (domain: Domain, input: I, ctx: { userId: string; requestId: string }) => O,
): Promise<AppResult<O>> {
  try {
    const [{ requireSession }, domain] = await Promise.all([
      import("../session"),
      import("../environment-view"),
    ]);
    const session = await requireSession(headers, requestId);
    if (!session.ok) return session;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return fail(toAppError(parsed.error, requestId));
    const result = operation(domain, parsed.data, {
      userId: session.data.userId,
      requestId,
    });
    return ok(result, requestId);
  } catch (error) {
    const known = await toDomainAppError(error, requestId);
    if (known) return fail(known);
    console.error("environment boundary failed", error);
    return fail({ code: "internal", message: "内部错误", requestId });
  }
}

export async function listProjectEnvironmentsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<ProjectEnvironmentView[]>> {
  return boundary(raw, headers, requestId, projectInput, (domain, input, ctx) =>
    domain.listProjectEnvironments(input.projectId, ctx),
  );
}

export async function getProjectEnvironmentBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<ProjectEnvironmentView>> {
  return boundary(raw, headers, requestId, environmentInput, (domain, input, ctx) =>
    domain.getProjectEnvironment(input.projectId, input.environmentId, ctx),
  );
}

export async function releaseProjectEnvironmentBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<ReleaseEnvironmentResult>> {
  const result = await boundary(
    raw,
    headers,
    requestId,
    releaseEnvironmentInputSchema,
    (domain, input, ctx) => domain.releaseProjectEnvironment(input, ctx),
  );
  if (result.ok) {
    const [{ closeBrowserBrokerEnvironment }, { cleanupLocalBrowserHost, stopLocalBrowserHost }] =
      await Promise.all([import("../browser/service"), import("../runtime")]);
    await closeBrowserBrokerEnvironment(result.data.environmentId);
    if (result.data.policy === "remove") {
      await cleanupLocalBrowserHost(result.data.environmentId);
    } else {
      await stopLocalBrowserHost(result.data.environmentId);
    }
  }
  return result;
}

export const listProjectEnvironmentsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listProjectEnvironmentsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const getProjectEnvironmentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getProjectEnvironmentBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const releaseProjectEnvironmentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    releaseProjectEnvironmentBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
