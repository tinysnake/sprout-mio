import { randomUUID } from "node:crypto";

type CreateTestAccountOptions = {
  name?: string;
  email?: string;
  password?: string;
  bootstrapDefaultProject?: boolean;
};

const DEFAULT_PASSWORD = "test-password-123456";

export async function createTestAccount(tag: string, options: CreateTestAccountOptions = {}) {
  const { hashPassword } = await import("better-auth/crypto");
  const { auth } = await import("../../src/lib/auth");
  const { db, sqlite } = await import("../../src/db/index");
  const { account, accountRole, instanceSetup, user } = await import("../../src/db/schema");
  const { ID_PREFIXES, newId } = await import("../../src/contracts/ids");
  const { createDefaultProjectForHuman } = await import("../../src/domain/bootstrap");

  const email = options.email ?? `${tag}-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const name = options.name ?? tag;
  const password = options.password ?? DEFAULT_PASSWORD;
  const hashed = await hashPassword(password);
  const userId = randomUUID();
  const createdAt = new Date();

  sqlite
    .transaction(() => {
      db.insert(user)
        .values({
          id: userId,
          name,
          email: email.toLowerCase(),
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
          providerId: "credential",
          userId,
          password: hashed,
          createdAt,
          updatedAt: createdAt,
        })
        .run();
      const first = !db.select({ id: instanceSetup.id }).from(instanceSetup).limit(1).get();
      db.insert(accountRole)
        .values({ userId, role: first ? "admin" : "member", createdAt })
        .run();
      if (first) {
        db.insert(instanceSetup)
          .values({ id: "singleton", adminUserId: userId, completedAt: createdAt })
          .run();
      }
    })
    .immediate();

  if (options.bootstrapDefaultProject !== false) {
    createDefaultProjectForHuman(userId, newId(ID_PREFIXES.request), createdAt);
  }

  const signedIn = await auth.api.signInEmail({
    body: { email, password: password },
    returnHeaders: true,
  });
  const cookie = signedIn.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("测试账号登录未返回会话 cookie");
  return {
    headers: new Headers({ cookie }),
    userId: signedIn.response.user.id,
  };
}
