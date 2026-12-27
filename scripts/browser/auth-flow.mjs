// Shared browser auth flow: browser checks either sign in with a pre-seeded
// account from env or initialize the first administrator.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const DEFAULT_ADMIN_NAME = "Sprout Test Admin";
const DEFAULT_PASSWORD = "SproutTestPass-2026!";

export function resolveAuthCredentials(overrides = {}) {
  const envEmail = process.env.SPROUT_TEST_EMAIL;
  const envPassword = process.env.SPROUT_TEST_PASSWORD;
  if (envEmail && envPassword) {
    return {
      email: envEmail,
      password: envPassword,
      name: process.env.SPROUT_TEST_NAME ?? overrides.name ?? DEFAULT_ADMIN_NAME,
      fromEnv: true,
    };
  }
  return {
    email:
      overrides.email ??
      `sprout-admin-${Date.now()}-${randomBytes(4).toString("hex")}@example.test`,
    password: overrides.password ?? DEFAULT_PASSWORD,
    name: overrides.name ?? DEFAULT_ADMIN_NAME,
    fromEnv: false,
  };
}

function originOf(page, base) {
  if (base) return base;
  const current = page.url();
  if (current && current !== "about:blank") return new URL(current).origin;
  return process.env.BASE_URL ?? process.env.APP_URL ?? "http://localhost:3000";
}

async function waitForAuthLanding(page, timeout, label) {
  try {
    await page.waitForURL((url) => url.pathname !== "/login" && url.pathname !== "/setup", {
      timeout,
    });
  } catch {
    const details = await page
      .locator('[data-testid="auth-error"], [data-testid="setup-error"]')
      .allInnerTexts()
      .catch(() => []);
    throw new Error(
      `${label} 后仍停留在认证页 (${page.url()})${details.length ? `：${details.join(" | ")}` : ""}`,
    );
  }
}

export async function loginWithCredentials(page, credentials, options = {}) {
  const { base, next, navigate = true, timeout = 30000 } = options;
  if (!credentials.email || !credentials.password) {
    throw new Error("loginWithCredentials requires email and password");
  }
  if (navigate) {
    const target = new URL("/login", originOf(page, base));
    if (next) target.searchParams.set("next", next);
    await page.goto(target.toString(), { waitUntil: "domcontentloaded" });
  }
  await page.locator('[data-testid="auth-submit"]').waitFor({ state: "visible", timeout });
  await page.locator("#email").fill(credentials.email);
  await page.locator(`#${"password"}`).fill(credentials.password);
  await page.locator('[data-testid="auth-submit"]').click();
  await waitForAuthLanding(page, timeout, `登录 ${credentials.email}`);
  return credentials.email;
}

export async function ensureAdminSession(page, options = {}) {
  const credentials = resolveAuthCredentials(options);
  const base = originOf(page, options.base);
  const timeout = options.timeout ?? 30000;
  const loginUrl = new URL("/login", base);
  if (options.next) loginUrl.searchParams.set("next", options.next);
  await page.goto(loginUrl.toString(), { waitUntil: "domcontentloaded" });
  await page
    .locator('[data-testid="setup-screen"], [data-testid="auth-screen"]')
    .first()
    .waitFor({ state: "visible", timeout });
  const setupOpen = (await page.locator('[data-testid="setup-screen"]').count()) > 0;
  if (setupOpen) {
    await page.locator("#name").fill(credentials.name);
    await page.locator("#email").fill(credentials.email);
    await page.locator("#password").fill(credentials.password);
    await page.locator("#confirmPassword").fill(credentials.password);
    await page.locator('[data-testid="setup-submit"]').click();
    await waitForAuthLanding(page, timeout, `初始化管理员 ${credentials.email}`);
    return credentials.email;
  }
  await page.locator("#email").fill(credentials.email);
  await page.locator("#password").fill(credentials.password);
  await page.locator('[data-testid="auth-submit"]').click();
  try {
    await waitForAuthLanding(page, timeout, `登录 ${credentials.email}`);
  } catch (error) {
    if (!credentials.fromEnv) {
      throw new Error(
        `${error.message}；实例可能已经初始化，请设置 SPROUT_TEST_EMAIL 和 SPROUT_TEST_PASSWORD 再运行`,
      );
    }
    throw error;
  }
  return credentials.email;
}

export function seedTestAccount(tag, options = {}) {
  const credentials = {
    email: options.email ?? `${tag}-${Date.now()}-${randomBytes(4).toString("hex")}@example.test`,
    password: options.password ?? DEFAULT_PASSWORD,
    name: options.name ?? tag,
  };
  const fixtureUrl = new URL("../../tests/fixtures/accounts.ts", import.meta.url).href;
  const script = `
    const { createTestAccount } = await import(${JSON.stringify(fixtureUrl)});
    const options = JSON.parse(process.env.SPROUT_SEED_ACCOUNT);
    const result = await createTestAccount(options.tag, {
      email: options.email,
      name: options.name,
      password: options.password,
      bootstrapDefaultProject: options.bootstrapDefaultProject,
    });
    console.log(JSON.stringify({ userId: result.userId, cookie: result.headers.get("cookie") }));
  `;
  const env = {
    ...process.env,
    ...options.env,
    ...(options.databaseUrl ? { DATABASE_URL: options.databaseUrl } : {}),
    SPROUT_SEED_ACCOUNT: JSON.stringify({
      tag,
      ...credentials,
      bootstrapDefaultProject: options.bootstrapDefaultProject !== false,
    }),
  };
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    {
      cwd: options.cwd ?? process.cwd(),
      env,
      encoding: "utf8",
      timeout: options.timeout ?? 60000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `seedTestAccount(${tag}) failed (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  const line = result.stdout.trim().split("\n").at(-1);
  let seeded;
  try {
    seeded = JSON.parse(line);
  } catch {
    throw new Error(`seedTestAccount(${tag}) returned unexpected output: ${result.stdout}`);
  }
  return { ...credentials, userId: seeded.userId, cookie: seeded.cookie };
}

export async function applySessionCookie(context, cookie, base) {
  if (!cookie) throw new Error("applySessionCookie requires a session cookie");
  const pair = cookie.split(";")[0]?.trim() ?? "";
  const separator = pair.indexOf("=");
  if (separator <= 0) throw new Error(`applySessionCookie received an invalid cookie: ${cookie}`);
  await context.addCookies([
    {
      name: pair.slice(0, separator),
      value: pair.slice(separator + 1),
      url: base,
    },
  ]);
}
