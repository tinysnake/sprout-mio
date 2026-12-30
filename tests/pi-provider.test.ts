import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import type { PiRuntime } from "../src/server/pi-host/provider-runtime";

const { sdkRoot } = await import(new URL("../scripts/pi-host-skills.mjs", import.meta.url).href);

const directory = mkdtempSync(join(tmpdir(), "pi-provider-"));
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const hostDir = join(directory, "host-agent");
const dataDir = join(directory, "pi-data");
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_DATA_DIR = dataDir;
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.PI_CODING_AGENT_DIR = hostDir;
process.env.SPROUT_PI_ENABLED = "false";

mkdirSync(join(hostDir, "bin"), { recursive: true });
mkdirSync(join(hostDir, "extensions"), { recursive: true });
symlinkSync(join(sdkRoot(sourceAgentDir), "dist", "cli.js"), join(hostDir, "bin", "pi"));

function fixtureModel(id: string) {
  return {
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64000,
    maxTokens: 4096,
  };
}

const hostModelsText = `${JSON.stringify(
  {
    providers: {
      "host-leak": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [fixtureModel("host-only")],
      },
    },
  },
  null,
  2,
)}\n`;
const hostAuthText = `${JSON.stringify({ "host-leak": { type: "api_key", key: "host-only-secret" } }, null, 2)}\n`;
writeFileSync(join(hostDir, "models.json"), hostModelsText);
writeFileSync(join(hostDir, "auth.json"), hostAuthText);
writeFileSync(
  join(hostDir, "settings.json"),
  JSON.stringify({
    defaultProvider: "host-leak",
    defaultModel: "host-only",
    defaultThinkingLevel: "off",
  }),
);

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const {
  PiProviderError,
  buildCustomProviderEntry,
  listStoredCustomProviders,
  readPiProviderModelsConfig,
} = await import("../src/domain/pi-provider");
const { projectPiProfileDirectory, userPiProviderDirectory } =
  await import("../src/lib/pi-instance-path");
const { fuzzySubsequenceMatch } = await import("../src/lib/fuzzy-match");
const { fetchPiCustomProviderModelsInput, savePiCustomProviderInput, piProviderStateSchema } =
  await import("../src/contracts/pi-provider");
const { PiLoginManager, handlePiAuthCallback, PI_AUTH_CALLBACK_PATH } =
  await import("../src/server/pi-host/provider-login");
const { createPiProviderRuntime } = await import("../src/server/pi-host/provider-runtime");
const {
  fetchPiCustomProviderModels,
  listPiProviderState,
  logoutPiProvider,
  removePiCustomProvider,
  savePiCustomProvider,
  validatePiProvider,
} = await import("../src/server/pi-host/pi-provider");
const { readAgentModelCatalog } = await import("../src/server/pi-host/models");
const { createPiModelBaseRuntime, createPiModelRuntime } = await import(
  new URL("../scripts/pi-model-runtime.mjs", import.meta.url).href
);
const { toDomainAppError } = await import("../src/server/functions/domain-errors");

const ctx = { userId: "pi-human", requestId: "req_pi_test" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "pi-human", "pi-human@test.example");
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run("pi-outsider", "pi-outsider", "pi-outsider@test.example");

const project = createProject({ name: "Pi 模型测试 Project" }, ctx);
const outsiderCtx = { userId: "pi-outsider", requestId: "req_pi_outsider" };
const providerDir = userPiProviderDirectory(ctx.userId);
const projectProfileDir = projectPiProfileDirectory(project.id);
mkdirSync(providerDir, { recursive: true, mode: 0o700 });
writeFileSync(
  join(providerDir, "models.json"),
  JSON.stringify({
    providers: {
      "fixture-api": {
        name: "Fixture API",
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [fixtureModel("plain")],
      },
    },
  }),
);
// 旧 Project profile 的 models/auth 必须被忽略（老版本残留文件）。
mkdirSync(projectProfileDir, { recursive: true });
writeFileSync(
  join(projectProfileDir, "models.json"),
  JSON.stringify({
    providers: {
      "project-legacy": {
        name: "Legacy Project Provider",
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [fixtureModel("legacy")],
      },
    },
  }),
);
writeFileSync(
  join(projectProfileDir, "auth.json"),
  JSON.stringify({ "project-legacy": { type: "api_key", key: "legacy-project-secret" } }),
);

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

async function waitFor<T>(read: () => T | undefined, timeout = 3000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

type LoginInteraction = {
  signal: AbortSignal;
  prompt(raw: unknown): Promise<string>;
  notify(event: unknown): void;
  catchRedirect?(request: unknown): Promise<unknown>;
};

function createFakeRuntime(
  login: (
    interaction: LoginInteraction,
    type: "api_key" | "oauth",
  ) => Promise<Record<string, unknown>>,
) {
  let disposed = 0;
  let settled = 0;
  const providers = [
    {
      id: "fake-oauth",
      name: "Fake OAuth",
      auth: {
        apiKey: { name: "API Key", login: async () => undefined },
        oauth: { name: "OAuth", loginLabel: "Fake 账号登录", login: async () => undefined },
      },
      getModels: () => [{ id: "fake-model", provider: "fake-oauth" }],
    },
  ];
  const runtime = {
    getProviders: () => providers,
    getProvider: (id: string) => providers.find((provider) => provider.id === id),
    getModels: () => [{ id: "fake-model", provider: "fake-oauth" }],
    getProviderAuthStatus: () => ({ configured: false }),
    getError: () => undefined,
    listCredentials: async () => [],
    login: async (providerId: string, type: "api_key" | "oauth", interaction: LoginInteraction) => {
      if (providerId !== "fake-oauth") throw new Error("missing provider");
      return login(interaction, type);
    },
    logout: async () => undefined,
    refresh: async () => undefined,
    settleCredentialWrites: async () => {
      settled += 1;
    },
    dispose: async () => {
      disposed += 1;
    },
  };
  return {
    runtime,
    get disposed() {
      return disposed;
    },
    get settled() {
      return settled;
    },
  };
}

function createManager(fake: ReturnType<typeof createFakeRuntime>) {
  return new PiLoginManager({
    createRuntime: async () => fake.runtime,
    appOrigin: "http://localhost:3000",
  });
}

describe("Pi 登录交互桥", () => {
  it("API Key 登录通过 secret prompt 完成，状态只暴露掩码", async () => {
    const promptSeen = deferred<unknown>();
    const fake = createFakeRuntime(async (interaction, type) => {
      expect(type).toBe("api_key");
      const prompt = {
        type: "secret",
        message: "Enter API key",
        placeholder: "sk-...",
      };
      const answerPromise = interaction.prompt(prompt);
      promptSeen.resolve(prompt);
      const answer = await answerPromise;
      expect(answer).toBe("sk-key-12345678");
      return { type: "api_key", key: answer };
    });
    const manager = createManager(fake);
    const owner = { userId: "pi-human" };
    const started = await manager.start(owner, "fake-oauth", "api_key");
    await promptSeen.promise;
    const pending = await waitFor(() => {
      const snapshot = manager.get(owner, started.loginId);
      return snapshot.prompt?.type === "secret" ? snapshot : undefined;
    });
    expect(pending.prompt).toMatchObject({ type: "secret", message: "Enter API key" });
    const afterAnswer = manager.answer(
      owner,
      started.loginId,
      pending.prompt!.id,
      "sk-key-12345678",
    );
    expect(afterAnswer.prompt).toBeNull();
    const completed = await waitFor(() => {
      const snapshot = manager.get(owner, started.loginId);
      return snapshot.status === "completed" ? snapshot : undefined;
    });
    expect(completed.credential).toEqual({ type: "api_key", masked: "••••••••5678" });
    expect(JSON.stringify(completed)).not.toContain("sk-key-12345678");
    expect(fake.disposed).toBeGreaterThanOrEqual(1);
  });

  it("OAuth 事件桥接支持 auth_url、device_code、progress、select 与 manual_code", async () => {
    const fake = createFakeRuntime(async (interaction) => {
      interaction.notify({
        type: "info",
        message: "正在准备登录",
        links: [{ url: "https://provider.example/help", label: "帮助" }],
      });
      interaction.notify({
        type: "auth_url",
        url: "https://provider.example/oauth/authorize?state=abc",
        instructions: "在浏览器中完成授权",
      });
      interaction.notify({
        type: "device_code",
        userCode: "ABCD-1234",
        verificationUri: "https://provider.example/device",
        intervalSeconds: 5,
        expiresInSeconds: 300,
      });
      interaction.notify({ type: "progress", message: "等待浏览器授权…" });
      const choice = await interaction.prompt({
        type: "select",
        message: "选择登录方式",
        options: [
          { id: "browser", label: "浏览器" },
          { id: "device", label: "设备码" },
        ],
        default: "browser",
      });
      expect(choice).toBe("device");
      const code = await interaction.prompt({
        type: "manual_code",
        message: "粘贴授权码",
        placeholder: "授权码或完整回调地址",
      });
      expect(code).toBe("auth-code-manual");
      return {
        type: "oauth",
        access: "access-secret-value",
        refresh: "refresh-secret-value",
        email: "person@example.com",
        expires: 1900000000000,
      };
    });
    const manager = createManager(fake);
    const owner = { userId: "pi-human" };
    const started = await manager.start(owner, "fake-oauth", "oauth");
    const selectSnapshot = await waitFor(() => {
      const snapshot = manager.get(owner, started.loginId);
      return snapshot.prompt?.type === "select" ? snapshot : undefined;
    });
    expect(selectSnapshot.events.map((event) => event.type)).toEqual([
      "info",
      "auth_url",
      "device_code",
      "progress",
    ]);
    expect(selectSnapshot.events[1]).toMatchObject({
      type: "auth_url",
      url: "https://provider.example/oauth/authorize?state=abc",
    });
    expect(selectSnapshot.events[2]).toMatchObject({
      type: "device_code",
      userCode: "ABCD-1234",
      verificationUri: "https://provider.example/device",
    });
    manager.answer(owner, started.loginId, selectSnapshot.prompt!.id, "device");
    const manualSnapshot = await waitFor(() => {
      const snapshot = manager.get(owner, started.loginId);
      return snapshot.prompt?.type === "manual_code" ? snapshot : undefined;
    });
    manager.answer(owner, started.loginId, manualSnapshot.prompt!.id, "auth-code-manual");
    const completed = await waitFor(() => {
      const snapshot = manager.get(owner, started.loginId);
      return snapshot.status === "completed" ? snapshot : undefined;
    });
    expect(completed.credential).toEqual({
      type: "oauth",
      masked: "••••••••",
      account: "person@example.com",
      expiresAt: 1900000000000,
    });
    expect(JSON.stringify(completed)).not.toContain("access-secret-value");
    expect(JSON.stringify(completed)).not.toContain("refresh-secret-value");
  });

  it("OAuth catchRedirect 捕获浏览器回调、校验 state，并拒绝篡改回调", async () => {
    const redirected = deferred<string>();
    const callbackReceived = deferred<string>();
    const fake = createFakeRuntime(async (interaction) => {
      const redirect = await interaction.catchRedirect?.({
        accepts: { type: "loopback", path: PI_AUTH_CALLBACK_PATH },
        state: "state-good",
        signal: new AbortController().signal,
      });
      if (!redirect) throw new Error("expected redirect bridge");
      const uri = (redirect as { uri: string }).uri;
      redirected.resolve(uri);
      const received = await (redirect as { wait(): Promise<string> }).wait();
      callbackReceived.resolve(received);
      return { type: "oauth", access: "redirect-access-secret" };
    });
    const manager = createManager(fake);
    const owner = { userId: "pi-human" };
    const started = await manager.start(owner, "fake-oauth", "oauth");
    const redirectUri = await redirected.promise;
    expect(redirectUri).toBe(
      `http://localhost:3000${PI_AUTH_CALLBACK_PATH}?login=${started.loginId}`,
    );
    const snapshot = manager.get(owner, started.loginId);
    expect(snapshot.redirectUri).toBe(redirectUri);
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", "callback-code-123");
    callback.searchParams.set("state", "wrong-state");
    expect(manager.completeRedirect(started.loginId, callback.toString())).toMatchObject({
      kind: "state_mismatch",
      status: 400,
    });
    callback.searchParams.set("state", "state-good");
    expect(manager.completeRedirect(started.loginId, callback.toString())).toMatchObject({
      kind: "success",
      status: 200,
    });
    expect(await callbackReceived.promise).toContain("code=callback-code-123");
    const completed = await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.status === "completed" ? current : undefined;
    });
    expect(completed.credential).toMatchObject({ type: "oauth", masked: "••••••••" });
    expect(JSON.stringify(completed)).not.toContain("redirect-access-secret");
  });

  it("exact 回调不接管时回落到 manual_code prompt", async () => {
    const fake = createFakeRuntime(async (interaction) => {
      const redirect = await interaction.catchRedirect?.({
        accepts: { type: "exact", scheme: "fake-provider" },
        state: "state-exact",
        signal: new AbortController().signal,
      });
      expect(redirect).toBeUndefined();
      const code = await interaction.prompt({
        type: "manual_code",
        message: "粘贴授权码",
      });
      expect(code).toBe("exact-manual-code");
      return { type: "oauth", access: "exact-access-secret" };
    });
    const manager = createManager(fake);
    const owner = { userId: "pi-human" };
    const started = await manager.start(owner, "fake-oauth", "oauth");
    const snapshot = await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.prompt?.type === "manual_code" ? current : undefined;
    });
    manager.answer(owner, started.loginId, snapshot.prompt!.id, "exact-manual-code");
    await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.status === "completed" ? current : undefined;
    });
  });

  it("取消登录会中止、清理运行时，失去 owner 的会话不可读取或操作", async () => {
    const promptReady = deferred<void>();
    const fake = createFakeRuntime(async (interaction) => {
      const answer = await interaction.prompt({ type: "secret", message: "Enter API key" });
      return { type: "api_key", key: answer };
    });
    const manager = createManager(fake);
    const owner = { userId: "pi-human" };
    const started = await manager.start(owner, "fake-oauth", "api_key");
    const snapshot = await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.prompt ? current : undefined;
    });
    promptReady.resolve();
    await promptReady.promise;
    expect(() => manager.get({ userId: "pi-outlier" }, started.loginId)).toThrow(PiProviderError);
    expect(() => manager.cancel({ userId: "pi-outlier" }, started.loginId)).toThrow(
      PiProviderError,
    );
    const cancelled = manager.cancel(owner, started.loginId);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.prompt).toBeNull();
    await waitFor(() => (fake.disposed >= 1 ? true : undefined));
    expect(cancelled.error).toBeUndefined();
    expect(() =>
      manager.answer(owner, started.loginId, snapshot.prompt!.id, "late-answer"),
    ).toThrow(PiProviderError);
    expect(manager.get(owner, started.loginId).status).toBe("cancelled");
  });

  it("回调路由在缺少会话标识时返回安全 HTML 错误页", async () => {
    const response = handlePiAuthCallback(
      new Request(`http://localhost:3000${PI_AUTH_CALLBACK_PATH}`),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("登录回调无效");
    expect(html).not.toContain("<script");
  });

  it("失败消息与凭据展示脱敏", async () => {
    const fake = createFakeRuntime(async () => {
      throw new Error("Provider error with Bearer raw-secret-token and api_key=abc123");
    });
    const manager = createManager(fake);
    const owner = { userId: "pi-human" };
    const started = await manager.start(owner, "fake-oauth", "api_key");
    const failed = await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.status === "failed" ? current : undefined;
    });
    expect(failed.error).toContain("[已隐藏]");
    expect(failed.error).not.toContain("raw-secret-token");
    expect(failed.error).not.toContain("abc123");
  });
});

describe("账号 Provider 登录与隔离", () => {
  it("真实 SDK API Key 登录只写当前账号 auth.json，并可退出登录", async () => {
    const secret = "fixture-project-api-key-9876";
    const profileAuthPath = join(providerDir, "auth.json");
    if (existsSync(profileAuthPath)) rmSync(profileAuthPath);

    const manager = new PiLoginManager({
      createRuntime: async (userId) => {
        expect(userId).toBe(ctx.userId);
        const base = await createPiProviderRuntime(userId, { writableAuth: true });
        return base.runtime;
      },
      appOrigin: "http://localhost:3000",
    });
    const owner = { userId: ctx.userId };
    const started = await manager.start(owner, "fixture-api", "api_key");
    const pending = await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.prompt?.type === "secret" ? current : undefined;
    });
    expect(pending.prompt?.message).toContain("API key");
    manager.answer(owner, started.loginId, pending.prompt!.id, secret);
    const completed = await waitFor(() => {
      const current = manager.get(owner, started.loginId);
      return current.status === "completed" ? current : undefined;
    });
    expect(completed.credential).toEqual({ type: "api_key", masked: "••••••••9876" });
    expect(JSON.stringify(completed)).not.toContain(secret);
    expect(JSON.parse(readFileSync(profileAuthPath, "utf8"))["fixture-api"]).toEqual({
      type: "api_key",
      key: secret,
    });
    expect((statSync(providerDir).mode & 0o777).toString(8)).toBe("700");
    expect((statSync(profileAuthPath).mode & 0o777).toString(8)).toBe("600");
    expect(readFileSync(join(hostDir, "auth.json"), "utf8")).toBe(hostAuthText);

    const state = await listPiProviderState({}, ctx);
    expect(state.state).toBe("ready");
    if (state.state !== "ready") throw new Error("expected ready state");
    expect(JSON.stringify(state)).not.toContain("project-legacy");
    expect(JSON.stringify(state)).not.toContain("host-leak");
    const custom = state.customProviders.find((provider) => provider.id === "fixture-api");
    expect(custom).toMatchObject({
      id: "fixture-api",
      name: "Fixture API",
      hasApiKey: true,
      configured: true,
      credential: { type: "api_key", masked: "••••••••9876" },
    });
    expect(state.providers.some((provider) => provider.id === "openai")).toBe(true);
    const validation = await validatePiProvider({ providerId: "fixture-api" }, ctx);
    expect(validation).toMatchObject({
      providerId: "fixture-api",
      configured: true,
      hasStoredCredential: true,
      modelCount: 1,
    });

    const loggedOut = await logoutPiProvider({ providerId: "fixture-api" }, ctx);
    expect(loggedOut.state).toBe("ready");
    if (loggedOut.state !== "ready") throw new Error("expected ready state");
    expect(
      loggedOut.customProviders.find((provider) => provider.id === "fixture-api"),
    ).toMatchObject({ hasApiKey: false, configured: false });
    const afterLogoutAuth = JSON.parse(readFileSync(profileAuthPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(afterLogoutAuth["fixture-api"]).toBeUndefined();
    expect(readFileSync(join(hostDir, "auth.json"), "utf8")).toBe(hostAuthText);
  });

  it("自定义 Provider 配置往返、运行时发现、编辑与删除", async () => {
    const apiKey = "fixture-custom-api-key-5555";
    const saved = await savePiCustomProvider(
      {
        id: "team-gateway",
        name: "Team Gateway",
        api: "anthropic-messages",
        baseUrl: "https://gateway.example.com/v1",
        apiKey,
        models: [
          {
            id: "gw-model-a",
            name: "Gateway A",
            contextWindow: 64000,
            maxTokens: 4096,
            reasoning: true,
            thinkingLevelMap: {
              off: "none",
              minimal: null,
              low: "low",
              medium: null,
              high: "high",
              xhigh: "xhigh",
              max: null,
            },
          },
          { id: "gw-model-b" },
        ],
      },
      ctx,
    );
    expect(saved.state).toBe("ready");
    if (saved.state !== "ready") throw new Error("expected ready state");
    const savedCustom = saved.customProviders.find((provider) => provider.id === "team-gateway");
    expect(savedCustom).toMatchObject({
      id: "team-gateway",
      name: "Team Gateway",
      api: "anthropic-messages",
      baseUrl: "https://gateway.example.com/v1",
      hasApiKey: true,
      configured: true,
      credential: { type: "api_key", masked: "••••••••5555" },
    });
    expect(JSON.stringify(saved)).not.toContain(apiKey);

    const modelsText = readFileSync(join(providerDir, "models.json"), "utf8");
    expect(modelsText).not.toContain(apiKey);
    const modelsConfig = JSON.parse(modelsText) as {
      providers: Record<string, Record<string, unknown>>;
    };
    expect(modelsConfig.providers["team-gateway"]).toMatchObject({
      name: "Team Gateway",
      baseUrl: "https://gateway.example.com/v1",
      api: "anthropic-messages",
    });
    const rawModels = modelsConfig.providers["team-gateway"]!.models as Record<string, unknown>[];
    expect(rawModels.map((model) => model.id)).toEqual(["gw-model-a", "gw-model-b"]);
    expect(rawModels[0]).toMatchObject({
      id: "gw-model-a",
      name: "Gateway A",
      contextWindow: 64000,
      maxTokens: 4096,
      reasoning: true,
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: "xhigh",
        max: null,
      },
    });
    expect(rawModels[1]).toMatchObject({ id: "gw-model-b" });
    expect(rawModels[1]).not.toHaveProperty("reasoning");
    expect(
      JSON.parse(readFileSync(join(providerDir, "auth.json"), "utf8"))["team-gateway"],
    ).toEqual({
      type: "api_key",
      key: apiKey,
    });
    expect(readFileSync(join(hostDir, "auth.json"), "utf8")).toBe(hostAuthText);
    expect(readFileSync(join(hostDir, "models.json"), "utf8")).toBe(hostModelsText);

    const baseRuntime = await createPiModelBaseRuntime({
      agentDir: hostDir,
      profileDir: providerDir,
      providerDir,
    });
    try {
      const provider = baseRuntime.runtime.getProvider("team-gateway");
      expect(provider).toBeDefined();
      expect(
        baseRuntime.runtime.getModels("team-gateway").map((model: { id: string }) => model.id),
      ).toEqual(["gw-model-a", "gw-model-b"]);
      expect(baseRuntime.runtime.getProviderAuthStatus("team-gateway").configured).toBe(true);
    } finally {
      await baseRuntime.runtime.dispose();
    }
    const catalog = await readAgentModelCatalog({ providerDir });
    expect(catalog.map((item) => item.value)).toContain("team-gateway/gw-model-a");
    expect(catalog.map((item) => item.value)).toContain("team-gateway/gw-model-b");
    expect(catalog.find((item) => item.value === "team-gateway/gw-model-a")?.efforts).toEqual([
      "off",
      "low",
      "high",
      "xhigh",
    ]);
    expect(catalog.find((item) => item.value === "team-gateway/gw-model-b")?.efforts).toEqual([
      "off",
    ]);

    const edited = await savePiCustomProvider(
      {
        previousProviderId: "team-gateway",
        id: "team-gateway",
        name: "Team Gateway Edited",
        api: "openai-responses",
        baseUrl: "https://gateway.example.com/v2",
        models: [{ id: "gw-model-c", contextWindow: 128000 }],
      },
      ctx,
    );
    expect(edited.state).toBe("ready");
    if (edited.state !== "ready") throw new Error("expected ready state");
    expect(edited.customProviders.find((provider) => provider.id === "team-gateway")).toMatchObject(
      {
        name: "Team Gateway Edited",
        api: "openai-responses",
        baseUrl: "https://gateway.example.com/v2",
        hasApiKey: true,
        models: [{ id: "gw-model-c", contextWindow: 128000 }],
      },
    );
    expect(
      JSON.parse(readFileSync(join(providerDir, "models.json"), "utf8")).providers["team-gateway"],
    ).toMatchObject({ api: "openai-responses" });
    expect(
      JSON.parse(readFileSync(join(providerDir, "auth.json"), "utf8"))["team-gateway"],
    ).toEqual({
      type: "api_key",
      key: apiKey,
    });

    const duplicate = await (async () => {
      try {
        await savePiCustomProvider(
          {
            id: "team-gateway",
            name: "Duplicate",
            api: "openai-completions",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "another-secret-value",
            models: [{ id: "dupe" }],
          },
          ctx,
        );
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(duplicate).toBeInstanceOf(PiProviderError);
    expect(duplicate).toMatchObject({ code: "conflict" });

    const reserved = await (async () => {
      try {
        await savePiCustomProvider(
          {
            id: "openai",
            name: "Reserved",
            api: "openai-completions",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "another-secret-value",
            models: [{ id: "reserved" }],
          },
          ctx,
        );
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(reserved).toBeInstanceOf(PiProviderError);
    expect(reserved).toMatchObject({ code: "validation_failed" });

    const missingKey = await (async () => {
      try {
        await savePiCustomProvider(
          {
            id: "new-gateway",
            name: "New Gateway",
            api: "openai-completions",
            baseUrl: "https://gateway.example.com/v1",
            models: [{ id: "new-model" }],
          },
          ctx,
        );
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(missingKey).toBeInstanceOf(PiProviderError);
    expect(missingKey).toMatchObject({ code: "validation_failed" });
    expect(
      JSON.parse(readFileSync(join(providerDir, "models.json"), "utf8")).providers["new-gateway"],
    ).toBeUndefined();

    const removed = await removePiCustomProvider({ providerId: "team-gateway" }, ctx);
    expect(removed.state).toBe("ready");
    if (removed.state !== "ready") throw new Error("expected ready state");
    expect(removed.customProviders.some((provider) => provider.id === "team-gateway")).toBe(false);
    expect(
      JSON.parse(readFileSync(join(providerDir, "models.json"), "utf8")).providers["team-gateway"],
    ).toBeUndefined();
    expect(
      JSON.parse(readFileSync(join(providerDir, "auth.json"), "utf8"))["team-gateway"],
    ).toBeUndefined();
    expect(readFileSync(join(hostDir, "auth.json"), "utf8")).toBe(hostAuthText);
    expect(readFileSync(join(hostDir, "models.json"), "utf8")).toBe(hostModelsText);
  });

  it("未被宿主 SDK 内置占用的自定义 Provider 可保存并在账号运行时解析", async () => {
    const providerId = "gateway-fixture";
    const saved = await savePiCustomProvider(
      {
        id: providerId,
        name: "Gateway Fixture",
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "fixture-provider-key",
        models: [{ id: "auto/model-a", name: "Model A" }],
      },
      ctx,
    );
    expect(saved.state).toBe("ready");
    if (saved.state !== "ready") throw new Error("expected ready state");
    expect(saved.customProviders.find((provider) => provider.id === providerId)).toMatchObject({
      id: providerId,
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:1/v1",
      hasApiKey: true,
    });
    expect(
      JSON.parse(readFileSync(join(providerDir, "models.json"), "utf8")).providers[providerId],
    ).toMatchObject({ api: "openai-responses", baseUrl: "http://127.0.0.1:1/v1" });
    const runtime = await createPiModelBaseRuntime({
      agentDir: hostDir,
      profileDir: providerDir,
      providerDir,
    });
    try {
      expect(runtime.runtime.getModel(providerId, "auto/model-a")).toMatchObject({
        provider: providerId,
        id: "auto/model-a",
      });
    } finally {
      await runtime.runtime.dispose();
    }
    await removePiCustomProvider({ providerId }, ctx);
  });

  it("Project 运行同时读取 Project 的 settings 与当前账号的 models/auth", async () => {
    const settingsProject = createProject({ name: "Project Settings Split" }, ctx);
    const settingsProfileDir = projectPiProfileDirectory(settingsProject.id);
    mkdirSync(settingsProfileDir, { recursive: true });
    writeFileSync(
      join(settingsProfileDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "fixture-api",
        defaultModel: "plain",
        defaultThinkingLevel: "off",
      }),
    );
    const authPath = join(providerDir, "auth.json");
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    auth["fixture-api"] = { type: "api_key", key: "fixture-api-key" };
    writeFileSync(authPath, JSON.stringify(auth));
    const runtime = await createPiModelRuntime({
      agentDir: hostDir,
      profileDir: settingsProfileDir,
      providerDir,
      profile: {},
    });
    try {
      expect(runtime.model.provider).toBe("fixture-api");
      expect(runtime.model.id).toBe("plain");
      expect(runtime.thinking).toBe("off");
    } finally {
      await runtime.runtime.dispose();
    }
  });

  it("自定义 Provider 可自动发现模型且不修改账号配置与凭据", async () => {
    const discoveryKey = "{{SECRET_9m4p7w2x}}";
    const requests: { path: string; headers: Record<string, string | string[] | undefined> }[] = [];
    const discoveryServer = createServer((request, response) => {
      const url = request.url ?? "";
      requests.push({ path: url, headers: request.headers });
      response.setHeader("content-type", "application/json");
      if (url.startsWith("/openai/v1/models")) {
        if (request.headers.authorization !== `Bearer ${discoveryKey}`) {
          response.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        response.end(
          JSON.stringify({
            data: [
              { id: "gpt-a" },
              { id: "gpt-b" },
              {
                id: "snake-tower/qwen4-35b-a3b-strata",
                display_name: "qwen4-35b-a3b-strata",
                context_length: 192000,
                max_output_tokens: 32000,
                reasoning: true,
                supported_reasoning_levels: [
                  { effort: "none" },
                  { effort: "low" },
                  { effort: "high" },
                  { effort: "xhigh" },
                ],
              },
            ],
          }),
        );
        return;
      }
      if (url.startsWith("/anthropic/v1/models")) {
        if (
          request.headers["x-api-key"] !== discoveryKey ||
          request.headers["anthropic-version"] !== "2023-06-01"
        ) {
          response.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (url.includes("after_id=claude-a")) {
          response.end(
            JSON.stringify({
              data: [{ id: "claude-b", display_name: "Claude B" }],
              has_more: false,
            }),
          );
          return;
        }
        response.end(
          JSON.stringify({
            data: [{ id: "claude-a", display_name: "Claude A" }],
            has_more: true,
            last_id: "claude-a",
          }),
        );
        return;
      }
      if (url.startsWith("/google/v1beta/models")) {
        if (request.headers["x-goog-api-key"] !== discoveryKey) {
          response.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (url.includes("pageToken=next-page")) {
          response.end(
            JSON.stringify({ models: [{ name: "models/gemini-b", displayName: "Gemini B" }] }),
          );
          return;
        }
        response.end(
          JSON.stringify({
            models: [{ name: "models/gemini-a", displayName: "Gemini A" }],
            nextPageToken: "next-page",
          }),
        );
        return;
      }
      if (url.startsWith("/bad/v1/models")) {
        response.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => discoveryServer.listen(0, "127.0.0.1", resolve));
    try {
      const address = discoveryServer.address();
      if (!address || typeof address === "string") throw new Error("expected server port");
      const origin = `http://127.0.0.1:${address.port}`;
      const saved = await savePiCustomProvider(
        {
          id: "anthropic-gateway",
          name: "Anthropic Gateway",
          api: "anthropic-messages",
          baseUrl: `${origin}/anthropic`,
          apiKey: discoveryKey,
          models: [{ id: "claude-a", name: "Claude A", contextWindow: 200000 }],
        },
        ctx,
      );
      expect(saved.state).toBe("ready");
      const modelsBefore = readFileSync(join(providerDir, "models.json"), "utf8");
      const authBefore = readFileSync(join(providerDir, "auth.json"), "utf8");

      const anthropicModels = await fetchPiCustomProviderModels(
        {
          providerId: "anthropic-gateway",
          api: "anthropic-messages",
          baseUrl: `${origin}/anthropic`,
        },
        ctx,
      );
      expect(anthropicModels).toEqual([
        { id: "claude-a", name: "Claude A" },
        { id: "claude-b", name: "Claude B" },
      ]);
      expect(requests.filter((item) => item.path.startsWith("/anthropic")).length).toBe(2);
      expect(requests[0]?.headers["x-api-key"]).toBe(discoveryKey);

      const openaiModels = await fetchPiCustomProviderModels(
        {
          api: "openai-responses",
          baseUrl: `${origin}/openai/v1`,
          apiKey: discoveryKey,
        },
        ctx,
      );
      expect(openaiModels).toEqual([
        { id: "gpt-a" },
        { id: "gpt-b" },
        {
          id: "snake-tower/qwen4-35b-a3b-strata",
          name: "qwen4-35b-a3b-strata",
          contextWindow: 192000,
          maxTokens: 32000,
          reasoning: true,
          thinkingLevelMap: {
            off: "none",
            minimal: null,
            low: "low",
            medium: null,
            high: "high",
            xhigh: "xhigh",
            max: null,
          },
        },
      ]);
      expect(
        requests.some(
          (item) =>
            item.path === "/openai/v1/models" &&
            item.headers.authorization === `Bearer ${discoveryKey}`,
        ),
      ).toBe(true);

      const googleModels = await fetchPiCustomProviderModels(
        {
          api: "google-generative-ai",
          baseUrl: `${origin}/google`,
          apiKey: discoveryKey,
        },
        ctx,
      );
      expect(googleModels).toEqual([
        { id: "gemini-a", name: "Gemini A" },
        { id: "gemini-b", name: "Gemini B" },
      ]);
      expect(requests.filter((item) => item.path.startsWith("/google")).length).toBe(2);

      expect(readFileSync(join(providerDir, "models.json"), "utf8")).toBe(modelsBefore);
      expect(readFileSync(join(providerDir, "auth.json"), "utf8")).toBe(authBefore);

      await expect(
        fetchPiCustomProviderModels(
          {
            api: "openai-completions",
            baseUrl: `${origin}/bad/v1`,
            apiKey: discoveryKey,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "validation_failed" });
      await expect(
        fetchPiCustomProviderModels(
          {
            api: "openai-responses",
            baseUrl: `${origin}/openai/v1`,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: "validation_failed" });
      await expect(
        fetchPiCustomProviderModels(
          {
            providerId: "openai",
            api: "openai-responses",
            baseUrl: `${origin}/openai/v1`,
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: "自定义 Provider 不存在，无法使用已保存的 API Key。",
      });
      await expect(
        fetchPiCustomProviderModels(
          {
            providerId: "anthropic-gateway",
            api: "anthropic-messages",
            baseUrl: `${origin}/anthropic`,
          },
          outsiderCtx,
        ),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: "自定义 Provider 不存在，无法使用已保存的 API Key。",
      });
      const outsiderState = await listPiProviderState({}, outsiderCtx);
      expect(outsiderState.state).toBe("ready");
      if (outsiderState.state !== "ready") throw new Error("expected ready state");
      expect(
        outsiderState.customProviders.some((provider) => provider.id === "anthropic-gateway"),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve) => discoveryServer.close(() => resolve()));
    }
  });

  it("自定义 Provider 输入校验拒绝重复模型、改 ID、非法 URL 与冲突 ID", () => {
    const base = {
      id: "my-gateway",
      name: "My Gateway",
      api: "openai-completions" as const,
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "fixture-validation-key-4321",
      models: [{ id: "model-a" }],
    };
    expect(savePiCustomProviderInput.safeParse(base).success).toBe(true);
    for (const api of [
      "openai-completions",
      "openai-responses",
      "anthropic-messages",
      "google-generative-ai",
    ] as const) {
      expect(savePiCustomProviderInput.safeParse({ ...base, api }).success).toBe(true);
    }
    expect(savePiCustomProviderInput.safeParse({ ...base, api: "unknown-api" }).success).toBe(
      false,
    );
    expect(
      fetchPiCustomProviderModelsInput.safeParse({
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: "fixture-validation-key-4321",
      }).success,
    ).toBe(true);
    expect(
      fetchPiCustomProviderModelsInput.safeParse({
        api: "unknown-api",
        baseUrl: "https://api.anthropic.com",
      }).success,
    ).toBe(false);
    expect(fuzzySubsequenceMatch("opn", "OpenAI")).toBe(true);
    expect(fuzzySubsequenceMatch("opn", "OpenRouter")).toBe(true);
    expect(fuzzySubsequenceMatch("opn", "Anthropic")).toBe(false);
    expect(fuzzySubsequenceMatch("  ", "Anthropic")).toBe(true);
    expect(
      savePiCustomProviderInput.safeParse({
        ...base,
        models: [{ id: "model-a" }, { id: "model-a" }],
      }).success,
    ).toBe(false);
    expect(
      savePiCustomProviderInput.safeParse({
        ...base,
        previousProviderId: "old-id",
        id: "new-id",
      }).success,
    ).toBe(false);
    expect(
      savePiCustomProviderInput.safeParse({ ...base, baseUrl: "ftp://gateway.example.com" })
        .success,
    ).toBe(false);
    expect(
      savePiCustomProviderInput.safeParse({
        ...base,
        baseUrl: "https://user:pass@gateway.example.com/v1",
      }).success,
    ).toBe(false);
    expect(savePiCustomProviderInput.safeParse({ ...base, id: "Bad/Id" }).success).toBe(false);
    const reserved = new Set(["openai"]);
    expect(() =>
      buildCustomProviderEntry(
        { ...base, id: "openai", models: [{ id: "m" }] },
        { providers: {} },
        reserved,
      ),
    ).toThrow(PiProviderError);
    expect(
      listStoredCustomProviders(
        {
          team: { name: "Team", baseUrl: "https://team.example/v1", models: [{ id: "m" }] },
          openai: { name: "OpenAI override", models: [] },
        },
        reserved,
      ).map((provider) => ({ id: provider.id, api: provider.api })),
    ).toEqual([{ id: "team", api: "openai-completions" }]);
    expect(piProviderStateSchema.safeParse({ state: "unavailable" }).success).toBe(true);
  });

  it("两个账号的 Provider 配置与凭据完全隔离", async () => {
    const ctxModelsBefore = readFileSync(join(providerDir, "models.json"), "utf8");
    const outsiderDir = userPiProviderDirectory(outsiderCtx.userId);
    const saved = await savePiCustomProvider(
      {
        id: "outsider-provider",
        name: "Outsider",
        api: "openai-completions",
        baseUrl: "https://outsider.example/v1",
        apiKey: "fixture-outsider-api-key-0001",
        models: [{ id: "outsider-model" }],
      },
      outsiderCtx,
    );
    expect(saved.state).toBe("ready");
    if (saved.state !== "ready") throw new Error("expected ready state");
    expect(saved.customProviders.map((provider) => provider.id)).toEqual(["outsider-provider"]);
    expect(existsSync(join(outsiderDir, "models.json"))).toBe(true);
    expect(existsSync(join(outsiderDir, "auth.json"))).toBe(true);
    expect(readFileSync(join(providerDir, "models.json"), "utf8")).toBe(ctxModelsBefore);
    expect(readPiProviderModelsConfig(ctx.userId).providers["outsider-provider"]).toBeUndefined();
    const ctxState = await listPiProviderState({}, ctx);
    expect(ctxState.state).toBe("ready");
    if (ctxState.state !== "ready") throw new Error("expected ready state");
    expect(ctxState.customProviders.some((provider) => provider.id === "outsider-provider")).toBe(
      false,
    );
    expect(JSON.stringify(ctxState)).not.toContain("project-legacy");
  });

  it("PiProviderError 映射到领域错误码并保留可读消息", async () => {
    const mapped = await toDomainAppError(
      new PiProviderError("validation_failed", "Provider ID 与内置 Provider 冲突"),
      "req_pi_error",
    );
    expect(mapped).toEqual({
      code: "validation_failed",
      message: "Provider ID 与内置 Provider 冲突",
      requestId: "req_pi_error",
    });
  });

  it("本地假 OAuth 服务：真实 SDK 完成登录、回调落盘、过期刷新与退出", async () => {
    const authPath = join(providerDir, "auth.json");

    const calls: { grant: string | null; refresh: string | null; code: string | null }[] = [];
    const tokenServer = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const params = new URLSearchParams(body);
      calls.push({
        grant: params.get("grant_type"),
        refresh: params.get("refresh_token"),
        code: params.get("code"),
      });
      if (request.url !== "/token") {
        response.writeHead(404).end();
        return;
      }
      const grant = params.get("grant_type");
      if (grant === "authorization_code" && params.get("code") === "local-code") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            access_token: "local-access-one",
            refresh_token: "local-refresh-one",
            expires_in: 3600,
          }),
        );
        return;
      }
      if (grant === "refresh_token" && params.get("refresh_token") === "local-refresh-one") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            access_token: "local-access-two",
            refresh_token: "local-refresh-two",
            expires_in: 3600,
          }),
        );
        return;
      }
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant" }));
    });
    await new Promise<void>((done) => tokenServer.listen(0, "127.0.0.1", done));
    const address = tokenServer.address();
    if (address === null || typeof address === "string") throw new Error("expected a TCP port");
    const tokenUrl = `http://127.0.0.1:${address.port}/token`;

    async function exchange(params: Record<string, string>) {
      const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
      });
      const token = (await response.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
      };
      return { ok: response.ok, token };
    }

    // 假 OAuth provider 只做协议与落盘：授权页本身不联网，token 端点由本测试托管。
    const createRuntime = async () => {
      const base = await createPiModelBaseRuntime({
        agentDir: hostDir,
        profileDir: providerDir,
        providerDir,
        authMode: "writable",
      });
      base.runtime.registerNativeProvider({
        id: "local-oauth",
        name: "Local OAuth",
        getModels: () => [{ id: "demo-model", provider: "local-oauth" }],
        getAllModels: () => [{ id: "demo-model", provider: "local-oauth" }],
        auth: {
          oauth: {
            name: "Local OAuth",
            loginLabel: "Sign in with Local OAuth",
            login: async (interaction: {
              signal: AbortSignal;
              notify(event: unknown): void;
              catchRedirect(
                request: unknown,
              ): Promise<{ wait(): Promise<string> } | undefined> | undefined;
            }) => {
              interaction.notify({
                type: "auth_url",
                url: `http://127.0.0.1:${address.port}/authorize?state=local-state`,
                instructions: "在本地假授权页确认",
              });
              const redirect = await interaction.catchRedirect({
                accepts: { type: "loopback", path: PI_AUTH_CALLBACK_PATH },
                state: "local-state",
                signal: interaction.signal,
              });
              if (!redirect) throw new Error("缺少浏览器回调桥");
              const callback = new URL(await redirect.wait());
              const { ok, token } = await exchange({
                grant_type: "authorization_code",
                code: callback.searchParams.get("code") ?? "",
              });
              if (!ok) throw new Error("授权码交换被拒绝");
              return {
                type: "oauth",
                refresh: token.refresh_token,
                access: token.access_token,
                expires: Date.now() + token.expires_in * 1000,
              };
            },
            refresh: async (credential: { refresh?: string }) => {
              const { ok, token } = await exchange({
                grant_type: "refresh_token",
                refresh_token: credential.refresh ?? "",
              });
              if (!ok) throw new Error("refresh_token 交换被拒绝");
              return {
                type: "oauth",
                refresh: token.refresh_token,
                access: token.access_token,
                expires: Date.now() + token.expires_in * 1000,
              };
            },
            toAuth: async (credential: { access?: string }) => ({ apiKey: credential.access }),
          },
        },
      });
      return base;
    };

    let loginRuntime: { runtime: PiRuntime } | undefined;
    try {
      const manager = new PiLoginManager({
        createRuntime: async () => {
          const base = await createRuntime();
          loginRuntime = base;
          return base.runtime;
        },
        appOrigin: "http://localhost:3000",
      });
      const owner = { userId: ctx.userId };
      const started = await manager.start(owner, "local-oauth", "oauth");
      const redirectUri = await waitFor(() => manager.get(owner, started.loginId).redirectUri);
      expect(redirectUri).toBe(
        `http://localhost:3000${PI_AUTH_CALLBACK_PATH}?login=${started.loginId}`,
      );
      expect(
        manager.get(owner, started.loginId).events.find((event) => event.type === "auth_url"),
      ).toMatchObject({
        type: "auth_url",
        url: `http://127.0.0.1:${address.port}/authorize?state=local-state`,
      });

      const callback = new URL(redirectUri);
      callback.searchParams.set("code", "local-code");
      callback.searchParams.set("state", "local-state");
      expect(manager.completeRedirect(started.loginId, callback.toString())).toMatchObject({
        kind: "success",
        status: 200,
      });
      const completed = await waitFor(() => {
        const snapshot = manager.get(owner, started.loginId);
        return snapshot.status === "completed" ? snapshot : undefined;
      });
      expect(completed.credential).toMatchObject({ type: "oauth", masked: "••••••••" });
      expect(JSON.stringify(completed)).not.toContain("local-access-one");
      expect(JSON.stringify(completed)).not.toContain("local-refresh-one");

      const stored = JSON.parse(readFileSync(authPath, "utf8")) as Record<
        string,
        Record<string, unknown>
      >;
      expect(stored["local-oauth"]).toMatchObject({
        type: "oauth",
        access: "local-access-one",
        refresh: "local-refresh-one",
      });
      expect((statSync(authPath).mode & 0o777).toString(8)).toBe("600");
      expect(readFileSync(join(hostDir, "auth.json"), "utf8")).toBe(hostAuthText);
      expect(calls.map((call) => call.grant)).toEqual(["authorization_code"]);

      // 令牌过期后由 SDK 解析凭据时刷新，并把新令牌写回当前账号 auth.json。
      stored["local-oauth"].expires = Date.now() - 1000;
      writeFileSync(authPath, JSON.stringify(stored));
      const refreshBase = await createRuntime();
      try {
        await refreshBase.runtime.getAuth("local-oauth");
        await refreshBase.runtime.settleCredentialWrites();
        const refreshed = JSON.parse(readFileSync(authPath, "utf8")) as Record<
          string,
          Record<string, unknown>
        >;
        expect(refreshed["local-oauth"]).toMatchObject({
          access: "local-access-two",
          refresh: "local-refresh-two",
        });
        expect(refreshBase.runtime.getProviderAuthStatus("local-oauth")).toMatchObject({
          configured: true,
        });
        expect(calls.map((call) => call.grant)).toEqual(["authorization_code", "refresh_token"]);

        await refreshBase.runtime.logout("local-oauth");
        await refreshBase.runtime.settleCredentialWrites();
        const afterLogout = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
        expect(afterLogout["local-oauth"]).toBeUndefined();
        expect(readFileSync(join(hostDir, "auth.json"), "utf8")).toBe(hostAuthText);
      } finally {
        await refreshBase.runtime.dispose();
      }
    } finally {
      await new Promise<void>((done) => tokenServer.close(() => done()));
      await loginRuntime?.runtime.dispose().catch(() => undefined);
    }
  });
});
