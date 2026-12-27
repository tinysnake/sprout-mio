import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { withCredentialLock } from "../lib/credential-lock";
import {
  account,
  accountRole,
  adminPasswordReset,
  diagnosticEvent,
  instanceSetup,
  session,
  user,
} from "../db/schema";
import { createDefaultProjectForHuman } from "./bootstrap";

const SETUP_ID = "singleton";
const RESET_TTL_MS = 15 * 60 * 1000;
const CREDENTIAL_PROVIDER = "credential";

export type InstanceSetupState =
  | { status: "open" }
  | { status: "closed"; adminUserId: string | null; completedAt: Date | null };

export class InstanceSetupError extends Error {
  constructor(
    public readonly code: "conflict" | "validation_failed",
    message: string,
  ) {
    super(message);
    this.name = "InstanceSetupError";
  }
}

function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function adminResetTokenDigest(token: string): string {
  return hashResetToken(token);
}

function findEligibleReset(tokenHash: string, now: Date) {
  const reset = db
    .select()
    .from(adminPasswordReset)
    .where(eq(adminPasswordReset.tokenHash, tokenHash))
    .get();
  if (!reset || reset.expiresAt.getTime() <= now.getTime()) return null;
  const setup = db
    .select({ adminUserId: instanceSetup.adminUserId })
    .from(instanceSetup)
    .where(eq(instanceSetup.id, SETUP_ID))
    .get();
  return setup && setup.adminUserId === reset.adminUserId ? reset : null;
}

export function isAdminPasswordResetTokenEligible(token: string, now: Date = new Date()): boolean {
  return findEligibleReset(hashResetToken(token), now) !== null;
}

function atSecond(now: Date): Date {
  return new Date(Math.floor(now.getTime() / 1000) * 1000);
}

export function readInstanceSetupState(): InstanceSetupState {
  const setup = sqlite
    .prepare("SELECT admin_user_id, completed_at FROM instance_setup WHERE id = ?")
    .get(SETUP_ID) as { admin_user_id: string | null; completed_at: number | null } | undefined;
  if (setup) {
    return {
      status: "closed",
      adminUserId: setup.admin_user_id,
      completedAt: setup.completed_at === null ? null : new Date(setup.completed_at),
    };
  }
  const existing = sqlite.prepare("SELECT 1 FROM user LIMIT 1").get();
  return existing ? { status: "closed", adminUserId: null, completedAt: null } : { status: "open" };
}

export type InitializeAdministratorInput = {
  name: string;
  email: string;
  password: string;
};

export type InitializeAdministratorResult = {
  userId: string;
  email: string;
};

function bootstrapDefaultProject(userId: string, requestId: string, now: Date): void {
  try {
    createDefaultProjectForHuman(userId, requestId, now);
  } catch (error) {
    console.error("[bootstrap] 默认 Project 创建失败", { requestId, error });
    try {
      db.insert(diagnosticEvent)
        .values({
          id: newId(ID_PREFIXES.diagnostic),
          at: new Date(),
          level: "error",
          event: "project.default_create_failed",
          requestId,
          message: "默认 Project 创建失败",
          data: JSON.stringify({ code: "internal" }),
        })
        .run();
    } catch {
      // 初始化已经提交，默认 Project 失败不回溯关闭流程。
    }
  }
}

export async function initializeAdministrator(
  input: InitializeAdministratorInput,
  requestId: string,
  now: Date = new Date(),
): Promise<InitializeAdministratorResult> {
  return withCredentialLock(async () => {
    if (readInstanceSetupState().status !== "open") {
      throw new InstanceSetupError("conflict", "管理员账号已初始化，请直接登录");
    }
    const passwordHash = await hashPassword(input.password);
    const createdAt = atSecond(now);
    const userId = randomUUID();
    const email = input.email.trim().toLowerCase();

    sqlite
      .transaction(() => {
        const setup = db.select({ id: instanceSetup.id }).from(instanceSetup).limit(1).get();
        const existingUser = db.select({ id: user.id }).from(user).limit(1).get();
        if (setup || existingUser) {
          throw new InstanceSetupError("conflict", "管理员账号已初始化，请直接登录");
        }
        db.insert(user)
          .values({
            id: userId,
            name: input.name,
            email,
            emailVerified: false,
            image: null,
            createdAt,
            updatedAt: createdAt,
          })
          .run();
        db.insert(account)
          .values({
            id: randomUUID(),
            accountId: userId,
            providerId: CREDENTIAL_PROVIDER,
            userId,
            password: passwordHash,
            createdAt,
            updatedAt: createdAt,
          })
          .run();
        db.insert(accountRole).values({ userId, role: "admin", createdAt }).run();
        db.insert(instanceSetup)
          .values({ id: SETUP_ID, adminUserId: userId, completedAt: createdAt })
          .run();
      })
      .immediate();

    bootstrapDefaultProject(userId, requestId, createdAt);
    return { userId, email: input.email };
  });
}

export type SelectLegacyAdministratorResult = { userId: string; email: string };

/** 旧库含多个账号时由运维明确选择管理员；不按注册时间猜测归属。 */
export function selectLegacyAdministrator(
  emailInput: string,
  now: Date = new Date(),
): SelectLegacyAdministratorResult {
  const email = emailInput.trim().toLowerCase();
  const createdAt = atSecond(now);
  return sqlite
    .transaction(() => {
      const existingSetup = db
        .select({ id: instanceSetup.id, adminUserId: instanceSetup.adminUserId })
        .from(instanceSetup)
        .where(eq(instanceSetup.id, SETUP_ID))
        .get();
      if (existingSetup?.adminUserId) {
        throw new InstanceSetupError("conflict", "实例已有管理员，不能重复选择");
      }
      const target = db
        .select({ id: user.id, email: user.email })
        .from(user)
        .where(eq(user.email, email))
        .get();
      if (!target) {
        throw new InstanceSetupError("validation_failed", "账号不存在");
      }
      db.update(accountRole).set({ role: "member" }).run();
      db.insert(accountRole)
        .values({ userId: target.id, role: "admin", createdAt })
        .onConflictDoUpdate({ target: accountRole.userId, set: { role: "admin" } })
        .run();
      if (existingSetup) {
        db.update(instanceSetup)
          .set({ adminUserId: target.id, completedAt: createdAt })
          .where(eq(instanceSetup.id, SETUP_ID))
          .run();
      } else {
        db.insert(instanceSetup)
          .values({ id: SETUP_ID, adminUserId: target.id, completedAt: createdAt })
          .run();
      }
      db.delete(session).run();
      db.delete(adminPasswordReset).run();
      return { userId: target.id, email: target.email };
    })
    .immediate();
}

export type IssuedAdminPasswordReset = {
  token: string;
  expiresAt: Date;
};

export function issueAdminPasswordReset(
  now: Date = new Date(),
  ttlMs: number = RESET_TTL_MS,
): IssuedAdminPasswordReset {
  const createdAt = atSecond(now);
  const expiresAt = new Date(createdAt.getTime() + ttlMs);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashResetToken(token);
  sqlite
    .transaction(() => {
      const setup = db
        .select({ adminUserId: instanceSetup.adminUserId })
        .from(instanceSetup)
        .where(eq(instanceSetup.id, SETUP_ID))
        .get();
      if (!setup) {
        throw new InstanceSetupError("conflict", "实例尚未初始化管理员账号");
      }
      if (!setup.adminUserId) {
        throw new InstanceSetupError("conflict", "实例尚未选择管理员账号，请先运行运维脚本");
      }
      const admin = db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, setup.adminUserId))
        .get();
      if (!admin) {
        throw new InstanceSetupError("conflict", "管理员账号不存在，请从备份恢复");
      }
      db.delete(adminPasswordReset).run();
      db.insert(adminPasswordReset)
        .values({ adminUserId: admin.id, tokenHash, expiresAt, createdAt })
        .run();
    })
    .immediate();
  return { token, expiresAt };
}

export async function redeemAdminPasswordReset(
  token: string,
  newPassword: string,
  now?: Date,
): Promise<{ adminUserId: string }> {
  return withCredentialLock(async () => {
    const tokenHash = hashResetToken(token);
    if (!findEligibleReset(tokenHash, now ?? new Date())) {
      throw new InstanceSetupError("validation_failed", "链接无效或已过期");
    }
    const passwordHash = await hashPassword(newPassword);
    const commitAt = now ?? new Date();
    const updatedAt = atSecond(commitAt);
    return sqlite
      .transaction(() => {
        const reset = findEligibleReset(tokenHash, commitAt);
        if (!reset) {
          throw new InstanceSetupError("validation_failed", "链接无效或已过期");
        }
        const setup = db
          .select({ adminUserId: instanceSetup.adminUserId })
          .from(instanceSetup)
          .where(eq(instanceSetup.id, SETUP_ID))
          .get();
        if (!setup || setup.adminUserId !== reset.adminUserId) {
          throw new InstanceSetupError("validation_failed", "链接无效或已过期");
        }
        const credential = db
          .select({ id: account.id })
          .from(account)
          .where(
            and(eq(account.userId, setup.adminUserId), eq(account.providerId, CREDENTIAL_PROVIDER)),
          )
          .get();
        if (credential) {
          db.update(account)
            .set({ password: passwordHash, updatedAt })
            .where(eq(account.id, credential.id))
            .run();
        } else {
          db.insert(account)
            .values({
              id: randomUUID(),
              accountId: setup.adminUserId,
              providerId: CREDENTIAL_PROVIDER,
              userId: setup.adminUserId,
              password: passwordHash,
              createdAt: updatedAt,
              updatedAt,
            })
            .run();
        }
        db.update(user).set({ updatedAt }).where(eq(user.id, setup.adminUserId)).run();
        db.delete(adminPasswordReset)
          .where(eq(adminPasswordReset.adminUserId, setup.adminUserId))
          .run();
        db.delete(session).where(eq(session.userId, setup.adminUserId)).run();
        return { adminUserId: setup.adminUserId };
      })
      .immediate();
  });
}
