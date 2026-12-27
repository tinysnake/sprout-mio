import { createHash } from "node:crypto";
import { config } from "../lib/config";
import { createSlidingWindowLimiter } from "./rate-limit";

function createAuthLimiter() {
  const windowMs = config.AUTH_RATE_LIMIT_WINDOW_SECONDS * 1000;
  const account = createSlidingWindowLimiter({ max: config.AUTH_RATE_LIMIT_MAX, windowMs });
  const total = createSlidingWindowLimiter({
    max: config.AUTH_RATE_LIMIT_GLOBAL_MAX,
    windowMs,
    maxKeys: 1,
  });
  return (email: string) => {
    const globalDecision = total("authenticate");
    if (!globalDecision.allowed) return globalDecision;
    // Better Auth 的邮箱查找同样使用 toLowerCase；不将可伪造代理头纳入身份。
    const key = createHash("sha256").update(email.toLowerCase()).digest("hex");
    return account(key);
  };
}

function createAdminResetInvalidLimiter() {
  const windowMs = config.AUTH_RATE_LIMIT_WINDOW_SECONDS * 1000;
  const total = createSlidingWindowLimiter({
    max: config.AUTH_RATE_LIMIT_MAX,
    windowMs,
    maxKeys: 1,
  });
  return () => total("admin-reset-invalid");
}

function createAdminResetTokenLimiter() {
  const windowMs = config.AUTH_RATE_LIMIT_WINDOW_SECONDS * 1000;
  return createSlidingWindowLimiter({ max: config.AUTH_RATE_LIMIT_MAX, windowMs });
}

function createAdminSetupLimiter() {
  const windowMs = config.AUTH_RATE_LIMIT_WINDOW_SECONDS * 1000;
  const total = createSlidingWindowLimiter({
    max: config.AUTH_RATE_LIMIT_MAX,
    windowMs,
    maxKeys: 1,
  });
  return () => total("admin-setup");
}

const processCache = globalThis as typeof globalThis & {
  sproutAuthLimiter?: ReturnType<typeof createAuthLimiter>;
  sproutAdminResetInvalidLimiter?: ReturnType<typeof createAdminResetInvalidLimiter>;
  sproutAdminResetTokenLimiter?: ReturnType<typeof createAdminResetTokenLimiter>;
  sproutAdminSetupLimiter?: ReturnType<typeof createAdminSetupLimiter>;
};

/** login 共享账号预算；HMR 模块求值不会重置进程预算。 */
export const consumeAuthAttempt = (processCache.sproutAuthLimiter ??= createAuthLimiter());

/** 无效令牌只消耗无效请求预算，不能挤占合法重置链接的额度。 */
export const consumeAdminResetInvalidAttempt = (processCache.sproutAdminResetInvalidLimiter ??=
  createAdminResetInvalidLimiter());

/** 有效令牌按摘要各自限流。 */
export const consumeAdminResetTokenAttempt = (processCache.sproutAdminResetTokenLimiter ??=
  createAdminResetTokenLimiter());

/** 首次管理员初始化尝试预算。 */
export const consumeAdminSetupAttempt = (processCache.sproutAdminSetupLimiter ??=
  createAdminSetupLimiter());
