/**
 * Helpers for verification scripts that need authenticated accounts. Accounts
 * are created through the shared test fixture, which also marks the first
 * account as the instance administrator and runs the normal default-project
 * bootstrap.
 */
import { writeFileSync } from "node:fs";

export function applyEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = String(value);
  }
}

export async function seedTestAccount(env, tag, options = {}) {
  applyEnv(env);
  const { createTestAccount } = await import("../../../tests/fixtures/accounts.ts");
  const account = await createTestAccount(tag, options);
  const cookie = account.headers.get("cookie");
  if (!cookie) throw new Error(`fixture account ${tag} returned no session cookie`);
  return { cookie, userId: account.userId, headers: account.headers };
}

export function splitCookiePairs(cookie) {
  return cookie
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf("=");
      if (index <= 0) throw new Error(`invalid cookie pair: ${part}`);
      return { name: part.slice(0, index), value: part.slice(index + 1) };
    });
}

/** Write a Netscape cookie jar accepted by curl's -b/-c options. */
export function writeCurlCookieJar(file, cookie, host = "localhost") {
  const lines = ["# Netscape HTTP Cookie File"];
  for (const { name, value } of splitCookiePairs(cookie)) {
    lines.push(`${host}\tFALSE\t/\tFALSE\t0\t${name}\t${value}`);
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}
