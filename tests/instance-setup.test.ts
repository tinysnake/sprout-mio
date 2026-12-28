import { beforeAll, describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

let evidence: Record<string, any>;
let migration: Record<string, any>;
let singleMigration: Record<string, any>;
let clearedMigration: Record<string, any>;

function runScript(script: string, env: Record<string, string>, timeout = 90000) {
  const output = execFileSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      env: {
        ...process.env,
        BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
        NODE_ENV: "test",
        APP_ORIGIN: "http://localhost:3000",
        ...env,
      },
      encoding: "utf8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  return JSON.parse(
    output
      .split("\n")
      .find((line) => line.startsWith("EVIDENCE "))
      ?.slice(9) ?? "{}",
  );
}

beforeAll(() => {
  mkdirSync(".verify", { recursive: true });
  const directory = mkdtempSync(resolve(".verify/instance-setup-test-"));
  const migrationDirectory = mkdtempSync(resolve(".verify/instance-migration-test-"));
  try {
    evidence = runScript(
      `
      const { migrateDatabase } = await import("./src/db/migrate.ts");
      migrateDatabase();
      const { auth } = await import("./src/lib/auth.ts");
      const { sqlite } = await import("./src/db/index.ts");
      const boundary = await import("./src/server/functions/instance-setup.ts");
      const domain = await import("./src/domain/instance-setup.ts");
      const { devLoginResponse } = await import("./src/server/dev-login.ts");
      const { withCredentialLock } = await import("./src/lib/credential-lock.ts");
      const headers = new Headers({ origin: "http://localhost:3000" });
      const untrusted = new Headers({ origin: "https://evil.example" });
      const counts = () => ({
        users: sqlite.prepare("SELECT count(*) AS count FROM user").get().count,
        setup: sqlite.prepare("SELECT count(*) AS count FROM instance_setup").get().count,
        roles: sqlite.prepare("SELECT user_id, role FROM account_role ORDER BY role").all(),
        projects: sqlite.prepare("SELECT count(*) AS count FROM project").get().count,
        sessions: sqlite.prepare("SELECT count(*) AS count FROM session").get().count,
      });
      const gateBefore = await boundary.getInstanceEntryGate();
      const untrustedInit = await boundary.initializeAdministratorBoundary({ name: "Admin", email: "admin@example.test", password: "admin-pass-12345", confirmPassword: "admin-pass-12345" }, untrusted, "req_untrusted_init");
      const mismatch = await boundary.initializeAdministratorBoundary({ name: "Admin", email: "admin@example.test", password: "admin-pass-12345", confirmPassword: "admin-pass-99999" }, headers, "req_mismatch");
      const beforeInit = counts();
      const initPayload = { name: "Admin", email: "Admin@Example.test", password: "admin-pass-12345", confirmPassword: "admin-pass-12345" };
      const [initA, initB] = await Promise.all([
        boundary.initializeAdministratorBoundary(initPayload, headers, "req_init_a"),
        boundary.initializeAdministratorBoundary(initPayload, headers, "req_init_b"),
      ]);
      const initialized = initA.ok ? initA : initB;
      const concurrentConflict = initA.ok ? initB : initA;
      const afterInit = counts();
      const adminRow = sqlite.prepare("SELECT id, email FROM user").get();
      const gateAfter = await boundary.getInstanceEntryGate();
      const second = await boundary.initializeAdministratorBoundary({ name: "Second", email: "second@example.test", password: "second-pass-12345", confirmPassword: "second-pass-12345" }, headers, "req_second");
      let directSecondCode = null;
      try {
        await domain.initializeAdministrator({ name: "Direct", email: "direct@example.test", password: "direct-pass-12345" }, "req_direct");
      } catch (error) {
        directSecondCode = error.code;
      }
      const state = domain.readInstanceSetupState();
      await auth.api.signInEmail({ body: { email: "admin@example.test", password: "admin-pass-12345" } });
      const sessionsBeforeReset = counts().sessions;
      const untrustedReset = await boundary.redeemAdminPasswordResetBoundary({ token: "x", password: "next-pass-12345", confirmPassword: "next-pass-12345" }, untrusted, "req_untrusted_reset");

      const issuedA = domain.issueAdminPasswordReset();
      const resetRowA = sqlite.prepare("SELECT token_hash, expires_at, created_at FROM admin_password_reset").get();
      const resetInvalid = await boundary.redeemAdminPasswordResetBoundary({ token: "wrong-token", password: "next-pass-12345", confirmPassword: "next-pass-12345" }, headers, "req_reset_wrong");
      const resetA = await boundary.redeemAdminPasswordResetBoundary({ token: issuedA.token, password: "next-pass-12345", confirmPassword: "next-pass-12345" }, headers, "req_reset_a");
      const afterResetA = counts();
      let oldPasswordFailed = false;
      try {
        await auth.api.signInEmail({ body: { email: "admin@example.test", password: "admin-pass-12345" } });
      } catch { oldPasswordFailed = true; }
      const signedInNew = await auth.api.signInEmail({ body: { email: "admin@example.test", password: "next-pass-12345" } });
      const afterNewSignIn = counts();
      const replayA = await boundary.redeemAdminPasswordResetBoundary({ token: issuedA.token, password: "another-pass-12345", confirmPassword: "another-pass-12345" }, headers, "req_reset_replay");
      const issuedExpired = domain.issueAdminPasswordReset(new Date("2026-01-01T00:00:00Z"), 1000);
      let expiredCode = null;
      try {
        await domain.redeemAdminPasswordReset(issuedExpired.token, "expired-pass-12345", new Date("2026-01-01T00:00:02Z"));
      } catch (error) { expiredCode = error.code; }
      const issuedB = domain.issueAdminPasswordReset();
      const issuedC = domain.issueAdminPasswordReset();
      let overwrittenCode = null;
      try {
        await domain.redeemAdminPasswordReset(issuedB.token, "overwritten-pass-12345");
      } catch (error) { overwrittenCode = error.code; }
      const resetC = await domain.redeemAdminPasswordReset(issuedC.token, "final-pass-12345");
      const afterResetC = counts();

      const invalidResults = [];
      for (let i = 0; i < 6; i += 1) {
        const result = await boundary.redeemAdminPasswordResetBoundary({ token: "wrong-" + i, password: "rate-pass-12345", confirmPassword: "rate-pass-12345" }, headers, "req_rate_" + i);
        invalidResults.push(result.ok ? "ok" : result.error.code);
      }
      const issuedAfterInvalid = domain.issueAdminPasswordReset();
      const resetAfterInvalid = await boundary.redeemAdminPasswordResetBoundary({ token: issuedAfterInvalid.token, password: "{{SECRET_after_invalid}}", confirmPassword: "{{SECRET_after_invalid}}" }, headers, "req_reset_after_invalid");
      const afterInvalidReset = counts();

      const rateMod = await import("./src/server/auth-rate-limit.ts");
      const issuedLimit = domain.issueAdminPasswordReset();
      const limitKey = domain.adminResetTokenDigest(issuedLimit.token);
      const tokenLimitResults = [];
      for (let i = 0; i < 6; i += 1) tokenLimitResults.push(rateMod.consumeAdminResetTokenAttempt(limitKey).allowed);

      const issuedRace = domain.issueAdminPasswordReset();
      const raceLogin = withCredentialLock(() =>
        auth.api.signInEmail({ body: { email: "admin@example.test", password: "{{SECRET_after_invalid}}" } }),
      ).then(() => "signed-in", (error) => error?.statusCode ?? "failed");
      const raceReset = domain.redeemAdminPasswordReset(issuedRace.token, "{{SECRET_race_new}}");
      const raceOutcomes = await Promise.allSettled([raceLogin, raceReset]);
      const raceSessions = counts().sessions;
      let oldAfterRaceFailed = false;
      try {
        await auth.api.signInEmail({ body: { email: "admin@example.test", password: "{{SECRET_after_invalid}}" } });
      } catch { oldAfterRaceFailed = true; }
      const newAfterRace = await auth.api.signInEmail({ body: { email: "admin@example.test", password: "{{SECRET_race_new}}" } });

      const lockOrder = [];
      await Promise.all([
        withCredentialLock(async () => {
          lockOrder.push("a-start");
          await new Promise((done) => setTimeout(done, 30));
          lockOrder.push("a-end");
        }),
        withCredentialLock(async () => {
          lockOrder.push("b-start");
          lockOrder.push("b-end");
        }),
      ]);

      const { Route: authRoute } = await import("./src/routes/api/auth/$.ts");
      const authPost = authRoute.options.server.handlers.POST;
      let stalledController;
      const stalledRequest = new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { origin: "http://localhost:3000", "content-type": "application/json" },
        body: new ReadableStream({
          start(controller) {
            stalledController = controller;
            controller.enqueue(new TextEncoder().encode("{"));
          },
        }),
        duplex: "half",
      });
      const stalledResponse = authPost({ request: stalledRequest });
      await new Promise((done) => setTimeout(done, 30));
      const bodyReadWithoutLock = await Promise.race([
        withCredentialLock(async () => true),
        new Promise((done) => setTimeout(() => done(false), 150)),
      ]);
      stalledController.close();
      const stalledStatus = (await stalledResponse).status;
      let releaseHeld;
      const held = withCredentialLock(() => new Promise((resolve) => { releaseHeld = resolve; }));
      await new Promise((done) => setTimeout(done, 10));
      const trailing = authPost({
        request: new Request("http://localhost:3000/api/auth/sign-in/email/", {
          method: "POST",
          headers: { origin: "http://localhost:3000", "content-type": "application/json" },
          body: JSON.stringify({ email: "admin@example.test", password: "wrong-pass-12345" }),
        }),
      });
      const trailingWaited = await Promise.race([
        trailing.then(() => false),
        new Promise((done) => setTimeout(() => done(true), 80)),
      ]);
      releaseHeld?.();
      const trailingStatus = (await trailing).status;
      await held;

      const issuedRollback = domain.issueAdminPasswordReset();
      const rollbackTokenHash = domain.adminResetTokenDigest(issuedRollback.token);
      const rollbackNow = Date.now();
      sqlite.prepare("INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)").run("sess_rollback", rollbackNow + 3600000, "tok_rollback", rollbackNow, rollbackNow, adminRow.id);
      const sessionsBeforeRollbackFailure = counts().sessions;
      sqlite.exec("CREATE TRIGGER fail_reset_session_delete BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'rollback test'); END");
      let rollbackFailed = false;
      try {
        await domain.redeemAdminPasswordReset(issuedRollback.token, "RollbackPass12345!");
      } catch { rollbackFailed = true; }
      sqlite.exec("DROP TRIGGER fail_reset_session_delete");
      const rollbackTokenPreserved = sqlite.prepare("SELECT count(*) AS count FROM admin_password_reset WHERE token_hash = ?").get(rollbackTokenHash).count === 1;
      const rollbackSessionsPreserved = counts().sessions === sessionsBeforeRollbackFailure && sqlite.prepare("SELECT count(*) AS count FROM session WHERE id = ?").get("sess_rollback").count === 1;
      const rollbackRedeemed = await domain.redeemAdminPasswordReset(issuedRollback.token, "RollbackPass67890!");
      const afterRollbackRedeem = counts();

      const devResponse = await devLoginResponse(new Request("http://localhost:3000/dev-login?to=/projects"), "req_dev_login");
      const devCredential = sqlite.prepare("SELECT password FROM account WHERE provider_id = 'credential' AND user_id = ?").get(adminRow.id);
      let devLoginSignIn = false;
      try {
        await auth.api.signInEmail({ body: { email: "admin@example.test", password: "DevLoginPass2026!" } });
        devLoginSignIn = true;
      } catch {}
      const afterDevLogin = counts();

      sqlite.pragma("foreign_keys = OFF");
      sqlite.prepare("DELETE FROM user WHERE id = ?").run(adminRow.id);
      sqlite.pragma("foreign_keys = ON");
      const afterAdminDeleteState = domain.readInstanceSetupState();
      const afterAdminDeleteUsers = counts().users;
      const afterAdminDeleteInit = await boundary.initializeAdministratorBoundary({ name: "Reopen", email: "reopen@example.test", password: "ReopenPass12345!", confirmPassword: "ReopenPass12345!" }, headers, "req_reopen_after_delete");
      console.log("EVIDENCE " + JSON.stringify({
        gateBefore, untrustedInit, mismatch, beforeInit, initialized, afterInit, adminRow,
        gateAfter, second, directSecondCode, state: { status: state.status, adminUserId: state.adminUserId === adminRow.id }, untrustedReset,
        resetRowA: { hashLength: resetRowA.token_hash.length, hashIsToken: resetRowA.token_hash === issuedA.token, ttlMs: resetRowA.expires_at - resetRowA.created_at },
        resetInvalid, resetA, sessionsBeforeReset, afterResetA, oldPasswordFailed, signedInNew: signedInNew.user.email, afterNewSignIn, replayA, expiredCode, overwrittenCode, resetC, afterResetC,
        finalGate: await boundary.getInstanceEntryGate(),
        invalidResults, resetAfterInvalid, afterInvalidReset, tokenLimitResults,
        raceOutcomes: raceOutcomes.map((item) => item.status), raceSessions, oldAfterRaceFailed, newAfterRace: newAfterRace.user.email,
        lockOrder, concurrentConflict, bodyReadWithoutLock, stalledStatus, trailingWaited, trailingStatus,
        rollbackFailed, rollbackTokenPreserved, rollbackSessionsPreserved, rollbackRedeemed, afterRollbackRedeem,
        afterAdminDeleteState: { status: afterAdminDeleteState.status, adminUserId: afterAdminDeleteState.adminUserId === adminRow.id, completedAt: afterAdminDeleteState.completedAt instanceof Date ? afterAdminDeleteState.completedAt.toISOString() : null }, afterAdminDeleteUsers, afterAdminDeleteInit,
        devResponse: { status: devResponse.status, location: devResponse.headers.get("location") },
        devCredential: {
          isPlaintext: devCredential.password === "DevLoginPass2026!",
          length: devCredential.password?.length ?? 0,
        },
        devLoginSignIn, afterDevLogin,
      }));
      sqlite.close();
      `,
      {
        DATABASE_URL: join(directory, "setup.sqlite"),
        DEV_LOGIN_ENABLED: "true",
        DEV_LOGIN_EMAIL: "admin@example.test",
        DEV_LOGIN_NAME: "Dev Admin",
        DEV_LOGIN_PASSWORD: "DevLoginPass2026!",
      },
    );

    const oldMigrations = join(migrationDirectory, "migrations");
    cpSync(resolve("drizzle"), oldMigrations, { recursive: true });
    const journalPath = join(oldMigrations, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    for (const entry of journal.entries.filter((entry: any) => entry.idx >= 90))
      rmSync(join(oldMigrations, `${entry.tag}.sql`), { force: true });
    journal.entries = journal.entries.filter((entry: any) => entry.idx < 90);
    writeFileSync(journalPath, JSON.stringify(journal));
    const migrationDb = join(migrationDirectory, "legacy.sqlite");
    migration = runScript(
      `
      const { migrateDatabase } = await import("./src/db/migrate.ts");
      migrateDatabase(process.env.MIGRATION_DB, process.env.OLD_MIGRATIONS);
      const { openDatabase } = await import("./src/db/connection.ts");
      const legacy = openDatabase(process.env.MIGRATION_DB);
      legacy.sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run("user_old", "Old", "old@example.test", 1000, 1000);
      legacy.sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run("user_new", "New", "new@example.test", 2000, 2000);
      legacy.sqlite.prepare("INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)").run("acc_new", "user_new", "user_new", "legacy-hash", 2000, 2000);
      legacy.sqlite.prepare("INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)").run("sess_old", 9999999999999, "tok_old", 1000, 1000, "user_old");
      legacy.sqlite.close();
      migrateDatabase(process.env.MIGRATION_DB, "drizzle");
      const { sqlite } = await import("./src/db/index.ts");
      const roles = sqlite.prepare("SELECT user_id, role FROM account_role ORDER BY user_id").all();
      const setup = sqlite.prepare("SELECT id, admin_user_id, completed_at FROM instance_setup").all();
      const credentials = sqlite.prepare("SELECT user_id, password IS NULL AS cleared FROM account ORDER BY user_id").all();
      const sessions = sqlite.prepare("SELECT count(*) AS count FROM session").get().count;
      const { readInstanceSetupState, selectLegacyAdministrator, issueAdminPasswordReset, redeemAdminPasswordReset } = await import("./src/domain/instance-setup.ts");
      const state = readInstanceSetupState();
      const selected = selectLegacyAdministrator("old@example.test");
      const rolesAfterSelect = sqlite.prepare("SELECT user_id, role FROM account_role ORDER BY user_id").all();
      const setupAfterSelect = sqlite.prepare("SELECT id, admin_user_id FROM instance_setup").all();
      const sessionsAfterSelect = sqlite.prepare("SELECT count(*) AS count FROM session").get().count;
      const issued = issueAdminPasswordReset();
      const redeemed = await redeemAdminPasswordReset(issued.token, "LegacyNewPass2026!");
      const legacyCredential = sqlite.prepare("SELECT length(password) AS length FROM account WHERE provider_id = 'credential' AND user_id = 'user_old'").get();
      const { auth } = await import("./src/lib/auth.ts");
      const signedIn = await auth.api.signInEmail({ body: { email: "old@example.test", password: "LegacyNewPass2026!" } });
      console.log("EVIDENCE " + JSON.stringify({
        roles, setup, credentials, sessions,
        state: { status: state.status, adminUserId: state.adminUserId, completedAt: state.completedAt instanceof Date ? state.completedAt.toISOString() : null },
        selected, rolesAfterSelect, setupAfterSelect, sessionsAfterSelect, redeemed,
        legacyCredentialLength: legacyCredential.length, signedIn: signedIn.user.email,
      }));
      sqlite.close();
      `,
      { DATABASE_URL: migrationDb, MIGRATION_DB: migrationDb, OLD_MIGRATIONS: oldMigrations },
    );

    const singleMigrationDb = join(migrationDirectory, "legacy-single.sqlite");
    singleMigration = runScript(
      `
      const { migrateDatabase } = await import("./src/db/migrate.ts");
      migrateDatabase(process.env.MIGRATION_DB, process.env.OLD_MIGRATIONS);
      const { openDatabase } = await import("./src/db/connection.ts");
      const legacy = openDatabase(process.env.MIGRATION_DB);
      legacy.sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run("user_only", "Only", "only@example.test", 1000, 1000);
      legacy.sqlite.prepare("INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)").run("acc_only", "user_only", "user_only", "legacy-hash", 1000, 1000);
      legacy.sqlite.close();
      migrateDatabase(process.env.MIGRATION_DB, "drizzle");
      const { sqlite } = await import("./src/db/index.ts");
      const roles = sqlite.prepare("SELECT user_id, role FROM account_role ORDER BY user_id").all();
      const setup = sqlite.prepare("SELECT id, admin_user_id, completed_at FROM instance_setup").all();
      const credentialCleared = sqlite.prepare("SELECT password IS NULL AS cleared FROM account WHERE user_id = 'user_only'").get().cleared;
      const { readInstanceSetupState } = await import("./src/domain/instance-setup.ts");
      const state = readInstanceSetupState();
      console.log("EVIDENCE " + JSON.stringify({
        roles, setup, credentialCleared,
        state: { status: state.status, adminUserId: state.adminUserId, completedAt: state.completedAt instanceof Date ? state.completedAt.toISOString() : null },
      }));
      sqlite.close();
      `,
      {
        DATABASE_URL: singleMigrationDb,
        MIGRATION_DB: singleMigrationDb,
        OLD_MIGRATIONS: oldMigrations,
      },
    );
    const clearedMigrationDb = join(migrationDirectory, "legacy-cleared.sqlite");
    clearedMigration = runScript(
      `
      const { migrateDatabase } = await import("./src/db/migrate.ts");
      migrateDatabase(process.env.MIGRATION_DB, process.env.OLD_MIGRATIONS);
      const { openDatabase } = await import("./src/db/connection.ts");
      const legacy = openDatabase(process.env.MIGRATION_DB);
      legacy.sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run("user_a", "A", "a@example.test", 1000, 1000);
      legacy.sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run("user_b", "B", "b@example.test", 2000, 2000);
      legacy.sqlite.close();
      migrateDatabase(process.env.MIGRATION_DB, "drizzle");
      const { sqlite } = await import("./src/db/index.ts");
      sqlite.pragma("foreign_keys = OFF");
      sqlite.prepare("DELETE FROM account").run();
      sqlite.prepare("DELETE FROM user").run();
      sqlite.pragma("foreign_keys = ON");
      const { readInstanceSetupState, initializeAdministrator } = await import("./src/domain/instance-setup.ts");
      const state = readInstanceSetupState();
      const setup = sqlite.prepare("SELECT id, admin_user_id, completed_at FROM instance_setup").all();
      const users = sqlite.prepare("SELECT count(*) AS count FROM user").get().count;
      let initCode = null;
      try {
        await initializeAdministrator({ name: "Reopen", email: "reopen@example.test", password: "ReopenPass12345!" }, "req_reopen");
      } catch (error) { initCode = error.code; }
      console.log("EVIDENCE " + JSON.stringify({
        setup, users,
        state: { status: state.status, adminUserId: state.adminUserId, completedAt: state.completedAt instanceof Date ? state.completedAt.toISOString() : null },
        initCode,
      }));
      sqlite.close();
      `,
      {
        DATABASE_URL: clearedMigrationDb,
        MIGRATION_DB: clearedMigrationDb,
        OLD_MIGRATIONS: oldMigrations,
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(migrationDirectory, { recursive: true, force: true });
  }
});

describe("管理员初始化与一次性重置", () => {
  it("空实例处于开放状态且来源与字段错误不会落库", () => {
    expect(evidence.gateBefore).toEqual({ setup: "open" });
    expect(evidence.untrustedInit).toMatchObject({
      ok: false,
      error: { code: "forbidden", requestId: "req_untrusted_init" },
    });
    expect(evidence.mismatch).toMatchObject({
      ok: false,
      error: { code: "validation_failed" },
    });
    expect(evidence.mismatch.fieldErrors).toHaveProperty("confirmPassword");
    expect(evidence.beforeInit).toMatchObject({ users: 0, setup: 0, projects: 0 });
  });

  it("第一次初始化创建唯一管理员、默认 Project，并立即关闭入口", () => {
    expect(evidence.initialized).toMatchObject({ ok: true, data: { signedIn: true } });
    expect(evidence.adminRow.email).toBe("admin@example.test");
    expect(evidence.afterInit).toMatchObject({
      users: 1,
      setup: 1,
      projects: 1,
      roles: [{ user_id: evidence.adminRow.id, role: "admin" }],
    });
    expect(evidence.gateAfter).toEqual({ setup: "closed" });
    expect(evidence.state).toEqual({ status: "closed", adminUserId: true });
  });

  it("第二次初始化在边界和领域层都被拒绝，用户数不变", () => {
    expect(evidence.concurrentConflict).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    });
    expect(evidence.second).toMatchObject({
      ok: false,
      error: { code: "conflict", requestId: "req_second" },
    });
    expect(evidence.directSecondCode).toBe("conflict");
    expect(evidence.finalGate).toEqual({ setup: "closed" });
  });

  it("重置链接只存摘要，15 分钟有效，一次性使用且旧链接立即失效", () => {
    expect(evidence.untrustedReset).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(evidence.resetRowA).toEqual({ hashLength: 64, hashIsToken: false, ttlMs: 900000 });
    expect(evidence.resetInvalid).toMatchObject({
      ok: false,
      error: { code: "validation_failed", message: "链接无效或已过期" },
    });
    expect(evidence.resetA).toMatchObject({ ok: true, data: { reset: true } });
    expect(evidence.replayA).toMatchObject({
      ok: false,
      error: { code: "validation_failed", message: "链接无效或已过期" },
    });
    expect(evidence.expiredCode).toBe("validation_failed");
    expect(evidence.overwrittenCode).toBe("validation_failed");
    expect(evidence.resetC).toEqual({ adminUserId: evidence.adminRow.id });
  });

  it("重置更新密码并退出全部会话，初始化入口保持关闭", () => {
    expect(evidence.oldPasswordFailed).toBe(true);
    expect(evidence.signedInNew).toBe("admin@example.test");
    expect(evidence.sessionsBeforeReset).toBe(2);
    expect(evidence.afterResetA).toMatchObject({ users: 1, sessions: 0 });
    expect(evidence.afterNewSignIn.sessions).toBe(1);
    expect(evidence.afterResetC).toMatchObject({ users: 1, sessions: 0 });
    expect(evidence.afterResetC.roles).toEqual([{ user_id: evidence.adminRow.id, role: "admin" }]);
  });

  it("无效重置请求耗尽自己的预算后，仍不阻塞合法重置链接", () => {
    expect(evidence.invalidResults).toContain("validation_failed");
    expect(evidence.invalidResults.at(-1)).toBe("too_many_requests");
    expect(evidence.resetAfterInvalid).toMatchObject({ ok: true, data: { reset: true } });
    expect(evidence.afterInvalidReset.sessions).toBe(0);
    expect(evidence.tokenLimitResults).toEqual([true, true, true, true, true, false]);
  });

  it("并发登录与重置不会留下旧密码会话，凭据操作串行执行", () => {
    expect(evidence.raceSessions).toBe(0);
    expect(evidence.oldAfterRaceFailed).toBe(true);
    expect(evidence.newAfterRace).toBe("admin@example.test");
    expect(evidence.lockOrder).toEqual(["a-start", "a-end", "b-start", "b-end"]);
  });

  it("并发初始化只留下唯一管理员", () => {
    expect(evidence.concurrentConflict).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(evidence.afterInit).toMatchObject({ users: 1, setup: 1 });
  });

  it("凭据路由的尾斜杠与流式请求体不会绕过或占住锁", () => {
    expect(evidence.bodyReadWithoutLock).toBe(true);
    expect(evidence.stalledStatus).toBeGreaterThanOrEqual(400);
    expect(evidence.trailingWaited).toBe(true);
    expect(evidence.trailingStatus).toBeGreaterThanOrEqual(400);
    expect(evidence.trailingStatus).toBeLessThan(500);
  });

  it("重置事务失败时保留令牌和会话，数据库层拒绝重新初始化", () => {
    expect(evidence.rollbackFailed).toBe(true);
    expect(evidence.rollbackTokenPreserved).toBe(true);
    expect(evidence.rollbackSessionsPreserved).toBe(true);
    expect(evidence.rollbackRedeemed).toEqual({ adminUserId: evidence.adminRow.id });
    expect(evidence.afterRollbackRedeem.sessions).toBe(0);
    expect(evidence.afterAdminDeleteState).toMatchObject({
      status: "closed",
      adminUserId: true,
      completedAt: expect.any(String),
    });
    expect(evidence.afterAdminDeleteUsers).toBe(0);
    expect(evidence.afterAdminDeleteInit).toMatchObject({
      ok: false,
      error: { code: "conflict", requestId: "req_reopen_after_delete" },
    });
  });

  it("开发登录不会把明文密码写进凭据表，并且仍可登录", () => {
    expect(evidence.devResponse).toEqual({ status: 303, location: "/projects" });
    expect(evidence.devCredential).toMatchObject({ isPlaintext: false });
    expect(evidence.devCredential.length).toBeGreaterThan(20);
    expect(evidence.devLoginSignIn).toBe(true);
    expect(evidence.afterDevLogin.sessions).toBeGreaterThan(0);
  });
});

describe("旧实例迁移回填", () => {
  it("多账号旧库不自动猜测管理员，清空旧密码并撤销旧会话", () => {
    expect(migration.roles).toEqual([
      { user_id: "user_new", role: "member" },
      { user_id: "user_old", role: "member" },
    ]);
    expect(migration.setup).toEqual([{ id: "singleton", admin_user_id: null, completed_at: null }]);
    expect(migration.credentials).toEqual([{ user_id: "user_new", cleared: 1 }]);
    expect(migration.sessions).toBe(0);
    expect(migration.state).toEqual({
      status: "closed",
      adminUserId: null,
      completedAt: null,
    });
  });

  it("运维显式选择管理员后可重建凭据并登录", () => {
    expect(migration.selected).toEqual({ userId: "user_old", email: "old@example.test" });
    expect(migration.rolesAfterSelect).toEqual([
      { user_id: "user_new", role: "member" },
      { user_id: "user_old", role: "admin" },
    ]);
    expect(migration.setupAfterSelect).toEqual([{ id: "singleton", admin_user_id: "user_old" }]);
    expect(migration.sessionsAfterSelect).toBe(0);
    expect(migration.redeemed).toEqual({ adminUserId: "user_old" });
    expect(migration.legacyCredentialLength).toBeGreaterThan(20);
    expect(migration.signedIn).toBe("old@example.test");
  });

  it("多账号迁移后即使账号被清空，初始化入口仍保持关闭", () => {
    expect(clearedMigration.setup).toEqual([
      { id: "singleton", admin_user_id: null, completed_at: null },
    ]);
    expect(clearedMigration.users).toBe(0);
    expect(clearedMigration.state).toEqual({
      status: "closed",
      adminUserId: null,
      completedAt: null,
    });
    expect(clearedMigration.initCode).toBe("conflict");
  });

  it("只有一个旧账号时可以直接成为管理员，并保留原有凭据与会话", () => {
    expect(singleMigration.roles).toEqual([{ user_id: "user_only", role: "admin" }]);
    expect(singleMigration.setup).toEqual([
      { id: "singleton", admin_user_id: "user_only", completed_at: 1000 },
    ]);
    expect(singleMigration.credentialCleared).toBe(0);
    expect(singleMigration.state).toEqual({
      status: "closed",
      adminUserId: "user_only",
      completedAt: "1970-01-01T00:00:01.000Z",
    });
  });
});
