import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import { leaseKeySchema } from "../../contracts/lease";
import { machineIdSchema } from "../../contracts/machine";
import {
  executionCancelRequestSchema,
  executionLogReadInputSchema,
  executionReadInputSchema,
} from "../../contracts/remote";
import { fail, ok, toAppError } from "../../contracts/result";
import type { AppResult } from "../../contracts/result";
import type { MachineContext } from "../../domain/machine";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";
import { fromMachineTarget } from "./machine-target";
import { environmentTargetForMachine } from "../environment-target";

type Domain = typeof import("../remote");
const listInput = z.preprocess(
  (raw) => {
    if (raw === null || typeof raw !== "object" || !("machineId" in raw)) return raw;
    const value = raw as { projectId?: unknown; machineId?: unknown };
    if (typeof value.projectId !== "string" || typeof value.machineId !== "string") return raw;
    const target = environmentTargetForMachine(value.projectId, value.machineId);
    if (!target) return raw;
    const { machineId: _machineId, ...rest } = raw as Record<string, unknown>;
    return { ...rest, environmentId: target.environmentId };
  },
  z.strictObject({
    projectId: leaseKeySchema.shape.projectId,
    environmentId: leaseKeySchema.shape.environmentId.optional(),
    machineId: machineIdSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
);
async function boundary<I, O>(
  raw: unknown,
  headers: Headers,
  requestId: string,
  schema: z.ZodType<I>,
  operation: (domain: Domain, input: I, ctx: MachineContext) => O,
): Promise<AppResult<O>> {
  try {
    const [{ requireSession }, domain, { machineRuntimeContext }] = await Promise.all([
      import("../session"),
      import("../remote"),
      import("../runtime"),
    ]);
    const session = await requireSession(headers, requestId);
    if (!session.ok) return session;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return fail(toAppError(parsed.error, requestId));
    return ok(
      operation(domain, parsed.data, {
        userId: session.data.userId,
        requestId,
        ...(await machineRuntimeContext()),
      }),
      requestId,
    );
  } catch (error) {
    return fail(
      (await toDomainAppError(error, requestId)) ?? {
        code: "internal",
        message: "内部错误",
        requestId,
      },
    );
  }
}
export const getExecutionBoundary = (raw: unknown, headers: Headers, requestId: string) =>
  boundary(raw, headers, requestId, fromMachineTarget(executionReadInputSchema), (d, i, c) =>
    d.getExecution(i, c),
  );
export const listProjectExecutionsBoundary = (raw: unknown, headers: Headers, requestId: string) =>
  boundary(raw, headers, requestId, listInput, (d, i, c) => d.listProjectExecutions(i, c));
export const readExecutionLogBoundary = (raw: unknown, headers: Headers, requestId: string) =>
  boundary(raw, headers, requestId, fromMachineTarget(executionLogReadInputSchema), (d, i, c) =>
    d.readExecutionLog(i, c),
  );
// 幂等键取自 body：客户端重试复用同一个 requestId，请求头只做日志关联。
export const cancelExecutionBoundary = (raw: unknown, headers: Headers, requestId: string) =>
  boundary(raw, headers, requestId, executionCancelRequestSchema, (d, i, c) =>
    d.cancelExecution(i, c),
  );
export const getExecutionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getExecutionBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
export const listProjectExecutionsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listProjectExecutionsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
export const readExecutionLogFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    readExecutionLogBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
export const cancelExecutionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    cancelExecutionBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
