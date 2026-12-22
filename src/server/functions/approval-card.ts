import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import type {
  ApprovalCardDetail,
  ApprovalCapsule,
  ApprovalDashboard,
  ApprovalHistory,
  ApprovalSourceWindow,
  ApprovalSubmitInput,
} from "../../contracts/approval-card";
import {
  approvalCardDetailInputSchema,
  approvalDashboardInputSchema,
  approvalEditActionInputSchema,
  approvalHistoryInputSchema,
  approvalHumanCancelInputSchema,
  approvalMarkReadInputSchema,
  approvalSourceWindowInputSchema,
  approvalStartEditInputSchema,
  approvalSubmitInputSchema,
} from "../../contracts/approval-card";
import { fieldErrorsFrom } from "../../contracts/project";
import { fail, ok, toAppError } from "../../contracts/result";
import type { AppResult } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

async function serverDeps() {
  const [session, domain] = await Promise.all([
    import("../session"),
    import("../../domain/approval-card"),
  ]);
  return { requireSession: session.requireSession, ...domain };
}
type Deps = Awaited<ReturnType<typeof serverDeps>>;

type ApprovalResult<T> = AppResult<T> & { fieldErrors?: Record<string, string> };

async function approvalBoundary<T>(
  headers: Headers,
  requestId: string,
  operation: (deps: Deps, ctx: ProjectContext) => T,
): Promise<ApprovalResult<T>> {
  try {
    const deps = await serverDeps();
    const session = await deps.requireSession(headers, requestId);
    if (!session.ok) return session;
    return ok(operation(deps, { userId: session.data.userId, requestId }), requestId);
  } catch (error) {
    if (error instanceof z.ZodError)
      return { ...fail(toAppError(error, requestId)), fieldErrors: fieldErrorsFrom(error) };
    const mapped = await toDomainAppError(error, requestId);
    if (mapped) return fail(mapped);
    console.error("[approval-card] 请求失败", { requestId, error });
    return fail({ code: "internal", message: "内部错误", requestId });
  }
}

export function getApprovalDashboardBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalDashboard>(headers, requestId, (deps, ctx) =>
    deps.getApprovalDashboard(approvalDashboardInputSchema.parse(raw), ctx),
  );
}

export function getApprovalCapsuleBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCapsule>(headers, requestId, (deps, ctx) =>
    deps.getApprovalCapsule(approvalDashboardInputSchema.parse(raw), ctx),
  );
}

export function getApprovalHistoryBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalHistory>(headers, requestId, (deps, ctx) =>
    deps.listApprovalHistory(approvalHistoryInputSchema.parse(raw), ctx),
  );
}

export function getApprovalCardDetailBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.getApprovalCardDetail(approvalCardDetailInputSchema.parse(raw), ctx),
  );
}

export function readApprovalSourceWindowBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
) {
  return approvalBoundary<ApprovalSourceWindow>(headers, requestId, (deps, ctx) =>
    deps.readApprovalSourceWindow(approvalSourceWindowInputSchema.parse(raw), ctx),
  );
}

export function submitApprovalAnswerBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.submitApprovalAnswer(approvalSubmitInputSchema.parse(raw), ctx),
  );
}

export function startApprovalEditBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.startApprovalEdit(approvalStartEditInputSchema.parse(raw), ctx),
  );
}

export function touchApprovalEditBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.touchApprovalEdit(approvalEditActionInputSchema.parse(raw), ctx),
  );
}

export function exitApprovalEditBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.exitApprovalEdit(approvalEditActionInputSchema.parse(raw), ctx),
  );
}

export function cancelApprovalCardBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.cancelApprovalCardByHuman(approvalHumanCancelInputSchema.parse(raw), ctx),
  );
}

export function markApprovalCardReadBoundary(raw: unknown, headers: Headers, requestId: string) {
  return approvalBoundary<ApprovalCardDetail>(headers, requestId, (deps, ctx) =>
    deps.markApprovalCardRead(approvalMarkReadInputSchema.parse(raw), ctx),
  );
}

export type { ApprovalSubmitInput };

export const getApprovalDashboardFn = createServerFn({ method: "GET" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    const request = getRequestContext();
    return getApprovalDashboardBoundary(data, getRequestHeaders(), request.requestId);
  });

export const getApprovalCapsuleFn = createServerFn({ method: "GET" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    const request = getRequestContext();
    return getApprovalCapsuleBoundary(data, getRequestHeaders(), request.requestId);
  });

export const getApprovalHistoryFn = createServerFn({ method: "GET" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    const request = getRequestContext();
    return getApprovalHistoryBoundary(data, getRequestHeaders(), request.requestId);
  });

export const getApprovalCardDetailFn = createServerFn({ method: "GET" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    const request = getRequestContext();
    return getApprovalCardDetailBoundary(data, getRequestHeaders(), request.requestId);
  });

export const readApprovalSourceWindowFn = createServerFn({ method: "GET" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    const request = getRequestContext();
    return readApprovalSourceWindowBoundary(data, getRequestHeaders(), request.requestId);
  });

export const submitApprovalAnswerFn = createServerFn({ method: "POST" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    return submitApprovalAnswerBoundary(data, getRequestHeaders(), getRequestContext().requestId);
  });

export const startApprovalEditFn = createServerFn({ method: "POST" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    return startApprovalEditBoundary(data, getRequestHeaders(), getRequestContext().requestId);
  });

export const touchApprovalEditFn = createServerFn({ method: "POST" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    return touchApprovalEditBoundary(data, getRequestHeaders(), getRequestContext().requestId);
  });

export const exitApprovalEditFn = createServerFn({ method: "POST" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    return exitApprovalEditBoundary(data, getRequestHeaders(), getRequestContext().requestId);
  });

export const cancelApprovalCardFn = createServerFn({ method: "POST" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    return cancelApprovalCardBoundary(data, getRequestHeaders(), getRequestContext().requestId);
  });

export const markApprovalCardReadFn = createServerFn({ method: "POST" })
  .validator((raw: unknown) => raw)
  .handler(async ({ data }) => {
    return markApprovalCardReadBoundary(data, getRequestHeaders(), getRequestContext().requestId);
  });
