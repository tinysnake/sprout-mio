import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import type { AgentResult } from "../../contracts/agent";
import { fieldErrorsFrom } from "../../contracts/agent";
import {
  agentModelCatalogInput,
  agentModelCatalogStateSchema,
  agentModelTestOutcomeSchema,
  testAgentModelInput,
} from "../../contracts/agent-model";
import type { AgentModelCatalogState, AgentModelTestOutcome } from "../../contracts/agent-model";
import { fail, ok, toAppError } from "../../contracts/result";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

export async function listAgentModelsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AgentResult<AgentModelCatalogState>> {
  try {
    const { requireSession } = await import("../session");
    const session = await requireSession(headers, requestId);
    if (!session.ok) return session;
    const parsed = agentModelCatalogInput.safeParse(raw ?? {});
    if (!parsed.success) {
      return {
        ...fail(toAppError(parsed.error, requestId)),
        fieldErrors: fieldErrorsFrom(parsed.error),
      };
    }
    if (!parsed.data.projectId)
      return ok(agentModelCatalogStateSchema.parse({ state: "unavailable" }), requestId);
    const { assertProjectAccess } = await import("../../domain/access");
    assertProjectAccess({ userId: session.data.userId, requestId }, parsed.data.projectId);
    try {
      const { readAgentModelCatalog } = await import("../pi-host/models");
      const { projectPiProfileDirectory } = await import("../../lib/pi-instance-path");
      const models = await readAgentModelCatalog({
        profileDir: projectPiProfileDirectory(parsed.data.projectId),
      });
      return ok(agentModelCatalogStateSchema.parse({ state: "ready", models }), requestId);
    } catch {
      return ok(agentModelCatalogStateSchema.parse({ state: "unavailable" }), requestId);
    }
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

export async function testAgentModelBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<AgentResult<AgentModelTestOutcome>> {
  try {
    const { requireSession } = await import("../session");
    const session = await requireSession(headers, requestId);
    if (!session.ok) return session;
    const parsed = testAgentModelInput.safeParse(raw);
    if (!parsed.success) {
      return {
        ...fail(toAppError(parsed.error, requestId)),
        fieldErrors: fieldErrorsFrom(parsed.error),
      };
    }
    if (!parsed.data.projectId)
      return ok(agentModelTestOutcomeSchema.parse({ available: false }), requestId);
    const { assertProjectAccess } = await import("../../domain/access");
    assertProjectAccess({ userId: session.data.userId, requestId }, parsed.data.projectId);
    const { testAgentModel } = await import("../pi-host/models");
    const { projectPiProfileDirectory } = await import("../../lib/pi-instance-path");
    const outcome = await testAgentModel(
      parsed.data.model,
      projectPiProfileDirectory(parsed.data.projectId),
    );
    return ok(agentModelTestOutcomeSchema.parse(outcome), requestId);
  } catch (error) {
    return safeFailure(error, requestId);
  }
}

async function safeFailure(error: unknown, requestId: string): Promise<AgentResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[agent-model] 请求失败", { requestId });
  return fail({ code: "internal", message: "内部错误", requestId });
}

export const listAgentModelsFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listAgentModelsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const testAgentModelFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    testAgentModelBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
