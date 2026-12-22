import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { childSessionsInput, type ChildSessionsRail } from "../../contracts/child-sessions";
import { fail, ok, type AppResult } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { enrichLiveActivity } from "./delegation";
import { toDomainAppError } from "./domain-errors";

async function deps() {
  const [auth, childSessions, runActivity] = await Promise.all([
    import("../session"),
    import("../../domain/child-sessions"),
    import("../pi-host/run-activity"),
  ]);
  return {
    requireSession: auth.requireSession,
    ...childSessions,
    readRunActivity: runActivity.readRunActivity,
  };
}

async function boundary<T>(
  headers: Headers,
  requestId: string,
  operation: (d: Awaited<ReturnType<typeof deps>>, ctx: ProjectContext) => AppResult<T>,
): Promise<AppResult<T>> {
  try {
    const d = await deps();
    const auth = await d.requireSession(headers, requestId);
    if (!auth.ok) return auth;
    return operation(d, { userId: auth.data.userId, requestId });
  } catch (error) {
    const mapped = await toDomainAppError(error, requestId);
    if (mapped) return fail(mapped);
    console.error("[child-sessions] 请求失败", { requestId, error });
    return fail({ code: "internal", message: "内部错误", requestId });
  }
}

export const listChildSessionsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) => {
    const requestId = getRequestContext().requestId;
    return boundary<ChildSessionsRail>(getRequestHeaders(), requestId, (d, ctx) => {
      const parsed = childSessionsInput.safeParse(data);
      if (!parsed.success)
        return fail({ code: "validation_failed", message: "Chat 参数无效", requestId });
      const rail = d.listChildSessions(parsed.data, ctx);
      return ok(
        {
          ...rail,
          delegations: enrichLiveActivity(rail.delegations, d.readRunActivity),
        },
        requestId,
      );
    });
  });
