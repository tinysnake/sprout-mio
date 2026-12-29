import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import { appIdPattern, ID_PREFIXES } from "../../contracts/ids";
import { fail, ok, toAppError } from "../../contracts/result";
import type { AppResult } from "../../contracts/result";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

const projectInput = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
});

export async function browserEnvironmentBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AppResult<{ environmentId: string }>> {
  try {
    const [{ requireSession }, { assertProjectAccess }, { currentBrowserEnvironmentId }] =
      await Promise.all([
        import("../session"),
        import("../../domain/access"),
        import("../browser/environment"),
      ]);
    const session = await requireSession(headers, requestId);
    if (!session.ok) return session;
    const parsed = projectInput.safeParse(raw);
    if (!parsed.success) return fail(toAppError(parsed.error, requestId));
    assertProjectAccess({ userId: session.data.userId, requestId }, parsed.data.projectId);
    return ok({ environmentId: currentBrowserEnvironmentId(parsed.data.projectId) }, requestId);
  } catch (error) {
    const known = await toDomainAppError(error, requestId);
    if (known) return fail(known);
    console.error("browser environment boundary failed", error);
    return fail({ code: "internal", message: "内部错误", requestId });
  }
}

export const browserEnvironmentFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    browserEnvironmentBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
