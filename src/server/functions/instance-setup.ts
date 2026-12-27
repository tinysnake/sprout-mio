import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import {
  fieldErrorsFrom,
  initializeAdministratorInput,
  redeemAdminPasswordResetInput,
} from "../../contracts/instance-setup";
import type { InstanceSetupResult } from "../../contracts/instance-setup";
import { fail, ok, toAppError } from "../../contracts/result";
import { withCredentialLock } from "../../lib/credential-lock";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

export type InstanceEntryGate = { setup: "open" | "closed" };

export async function getInstanceEntryGate(): Promise<InstanceEntryGate> {
  const { readInstanceSetupState } = await import("../../domain/instance-setup");
  return { setup: readInstanceSetupState().status === "open" ? "open" : "closed" };
}

async function trustedOrigin(headers: Headers): Promise<boolean> {
  const { config } = await import("../../lib/config");
  const { isTrustedOrigin } = await import("../../lib/origin");
  return isTrustedOrigin(headers.get("origin"), config.APP_ORIGIN, config.APP_TRUSTED_ORIGINS);
}

async function failure<T>(error: unknown, requestId: string): Promise<InstanceSetupResult<T>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[instance-setup] 请求失败", { requestId, error });
  return fail({ code: "internal", message: "内部错误", requestId });
}

export async function initializeAdministratorBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<InstanceSetupResult<{ userId: string; signedIn: boolean }>> {
  try {
    if (!(await trustedOrigin(headers))) {
      return fail({ code: "forbidden", message: "请求来源不受信任", requestId });
    }
    const { initializeAdministrator, readInstanceSetupState } =
      await import("../../domain/instance-setup");
    if (readInstanceSetupState().status !== "open") {
      return fail({ code: "conflict", message: "管理员账号已初始化，请直接登录", requestId });
    }
    const parsed = initializeAdministratorInput.safeParse(raw);
    if (!parsed.success) {
      return {
        ...fail(toAppError(parsed.error, requestId)),
        fieldErrors: fieldErrorsFrom(parsed.error),
      };
    }
    const { consumeAdminSetupAttempt } = await import("../auth-rate-limit");
    if (!consumeAdminSetupAttempt().allowed) {
      return fail({ code: "too_many_requests", message: "尝试过于频繁，请稍后再试", requestId });
    }
    const result = await initializeAdministrator(parsed.data, requestId);
    let signedIn = false;
    try {
      const { auth } = await import("../../lib/auth");
      await withCredentialLock(() =>
        auth.api.signInEmail({
          body: { email: result.email, password: parsed.data.password },
          headers,
        }),
      );
      signedIn = true;
    } catch (error) {
      console.warn("[instance-setup] 管理员已创建，自动登录失败", { requestId, error });
    }
    return ok({ userId: result.userId, signedIn }, requestId);
  } catch (error) {
    return failure(error, requestId);
  }
}

export async function redeemAdminPasswordResetBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<InstanceSetupResult<{ reset: true }>> {
  try {
    if (!(await trustedOrigin(headers))) {
      return fail({ code: "forbidden", message: "请求来源不受信任", requestId });
    }
    const parsed = redeemAdminPasswordResetInput.safeParse(raw);
    if (!parsed.success) {
      return {
        ...fail(toAppError(parsed.error, requestId)),
        fieldErrors: fieldErrorsFrom(parsed.error),
      };
    }
    const { adminResetTokenDigest, isAdminPasswordResetTokenEligible, redeemAdminPasswordReset } =
      await import("../../domain/instance-setup");
    if (!isAdminPasswordResetTokenEligible(parsed.data.token)) {
      const { consumeAdminResetInvalidAttempt } = await import("../auth-rate-limit");
      if (!consumeAdminResetInvalidAttempt().allowed) {
        return fail({ code: "too_many_requests", message: "尝试过于频繁，请稍后再试", requestId });
      }
      return fail({ code: "validation_failed", message: "链接无效或已过期", requestId });
    }
    const { consumeAdminResetTokenAttempt } = await import("../auth-rate-limit");
    if (!consumeAdminResetTokenAttempt(adminResetTokenDigest(parsed.data.token)).allowed) {
      return fail({ code: "too_many_requests", message: "尝试过于频繁，请稍后再试", requestId });
    }
    await redeemAdminPasswordReset(parsed.data.token, parsed.data.password);
    return ok({ reset: true }, requestId);
  } catch (error) {
    return failure(error, requestId);
  }
}

export const getInstanceEntryGateFn = createServerFn({ method: "GET" }).handler(() =>
  getInstanceEntryGate(),
);

export const initializeAdministratorFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(({ data }) =>
    initializeAdministratorBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const redeemAdminPasswordResetFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(({ data }) =>
    redeemAdminPasswordResetBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
