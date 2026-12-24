import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { assistantActionSchema } from "../../contracts/assistant-action";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";

export const assistantActionFn = createServerFn({ method: "POST" })
  .validator((x: unknown) => assistantActionSchema.parse(x))
  .handler(async ({ data }) => {
    const requestId = getRequestContext().requestId;
    try {
      const { requireSession } = await import("../session");
      const session = await requireSession(getRequestHeaders(), requestId);
      if (!session.ok) return session;
      const ctx: ProjectContext = { userId: session.data.userId, requestId };
      const { runAssistantAction } = await import("../../domain/assistant-actions");
      return runAssistantAction(data, ctx);
    } catch (error) {
      const { fail, toAppError } = await import("../../contracts/result");
      return fail(toAppError(error, requestId));
    }
  });
