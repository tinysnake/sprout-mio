import { afterAll, describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
const { sdkRoot } = await import(new URL("../scripts/pi-host-skills.mjs", import.meta.url).href);
const { createPiModelRuntime } = await import(
  new URL("../scripts/pi-model-runtime.mjs", import.meta.url).href
);
const { createAgentModelCatalogReader, readAgentModelCatalog, testAgentModel } =
  await import("../src/server/pi-host/models");

const directory = mkdtempSync(join(tmpdir(), "agent-model-"));
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const agentDir = join(directory, "agent");
const providerDir = join(directory, "provider");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
mkdirSync(join(agentDir, "bin"), { recursive: true });
mkdirSync(join(agentDir, "extensions"), { recursive: true });
symlinkSync(join(sdkRoot(sourceAgentDir), "dist", "cli.js"), join(agentDir, "bin", "pi"));
// 宿主 agentDir 故意放一套不同的配置与扩展，证明运行时只使用 provider dir。
writeFileSync(
  join(agentDir, "models.json"),
  JSON.stringify({
    providers: {
      "host-leak": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [model("host-only")],
      },
    },
  }),
);
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({
    defaultProvider: "host-leak",
    defaultModel: "host-only",
    defaultThinkingLevel: "off",
  }),
);
writeFileSync(
  join(agentDir, "auth.json"),
  JSON.stringify({ "host-leak": { type: "api_key", key: "host-only-key" } }),
);
writeFileSync(
  join(agentDir, "extensions", "host-leak.ts"),
  "throw new Error('host extension must not load');",
);
mkdirSync(providerDir, { recursive: true });
function model(id: string, thinkingLevelMap?: Record<string, string | null>) {
  return {
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: thinkingLevelMap !== undefined,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000,
    maxTokens: 2000,
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    compat: { supportsDeveloperRole: false },
  };
}

function unmarkedModel(id: string) {
  const value = model(id);
  delete (value as { reasoning?: boolean }).reasoning;
  return value;
}
writeFileSync(
  join(providerDir, "models.json"),
  JSON.stringify({
    providers: {
      "fixture-local": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [
          model("deepseek-v4.1-flash", {
            off: null,
            minimal: null,
            low: "low",
            medium: null,
            high: "high",
            xhigh: null,
            max: "max",
          }),
          model("plain"),
        ],
      },
      "fixture-noauth": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [model("hidden")],
      },
      "fixture-custom": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [
          unmarkedModel("unmarked-off"),
          { ...model("explicit-off"), reasoning: false },
          model("qwen-map", {
            off: "none",
            minimal: null,
            low: "low",
            medium: null,
            high: "high",
            xhigh: "xhigh",
            max: null,
          }),
        ],
      },
    },
  }),
);
writeFileSync(
  join(providerDir, "settings.json"),
  JSON.stringify({
    defaultProvider: "fixture-local",
    defaultModel: "deepseek-v4.1-flash",
    defaultThinkingLevel: "off",
  }),
);
writeFileSync(
  join(providerDir, "auth.json"),
  JSON.stringify({
    "fixture-local": { type: "api_key", key: "fixture-local-key" },
    "fixture-custom": { type: "api_key", key: "fixture-custom-key" },
  }),
);
const scriptEnv = () => ({ ...process.env });
const runScript = (name: string, input: unknown) =>
  execFileSync(process.execPath, [`scripts/${name}`], {
    input: JSON.stringify(input) + "\n",
    encoding: "utf8",
    env: scriptEnv(),
    timeout: 15_000,
  });

afterAll(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(directory, { recursive: true, force: true });
});

describe("宿主 Pi 模型目录", () => {
  it("catalog 脚本只列出已配置凭据的 chat 模型，并保留 Pi 支持的档位（含 max）", () => {
    const wire = JSON.parse(runScript("pi-model-catalog.mjs", { agentDir, providerDir }));
    expect(wire.models).toEqual([
      { value: "fixture-custom/explicit-off", efforts: ["off"] },
      { value: "fixture-custom/qwen-map", efforts: ["off", "low", "high", "xhigh"] },
      { value: "fixture-custom/unmarked-off", efforts: ["off"] },
      { value: "fixture-local/deepseek-v4.1-flash", efforts: ["low", "high", "max"] },
      { value: "fixture-local/plain", efforts: ["off"] },
    ]);
    const deepseek = wire.models.find(
      (item: { value: string }) => item.value === "fixture-local/deepseek-v4.1-flash",
    );
    expect(deepseek.efforts).toContain("max");
    expect(wire.models.some((item: { value: string }) => item.value.includes("hidden"))).toBe(
      false,
    );
    expect(wire.models.some((item: { value: string }) => item.value.includes("host"))).toBe(false);
  });

  it("readAgentModelCatalog 读取脚本结果并校验 shape", async () => {
    const models = await readAgentModelCatalog({ providerDir });
    expect(models.map((item) => item.value)).toEqual([
      "fixture-custom/explicit-off",
      "fixture-custom/qwen-map",
      "fixture-custom/unmarked-off",
      "fixture-local/deepseek-v4.1-flash",
      "fixture-local/plain",
    ]);
    expect(models.find((item) => item.value === "fixture-custom/qwen-map")?.efforts).toEqual([
      "off",
      "low",
      "high",
      "xhigh",
    ]);
  });

  it("目录缓存按 provider dir 隔离复用 60s、合并并发请求且不缓存失败", async () => {
    const fixture = { value: "fixture-local/plain", efforts: ["off" as const] };
    const otherProviderDir = join(directory, "profile-other");
    let clock = 1_000;
    let calls = 0;
    let release: (() => void) | undefined;
    let failure: Error | undefined;
    const reader = createAgentModelCatalogReader({
      now: () => clock,
      run: async () => {
        calls += 1;
        if (failure) {
          const error = failure;
          failure = undefined;
          throw error;
        }
        if (calls === 1) await new Promise<void>((resolve) => (release = resolve));
        return [fixture];
      },
    });
    const first = reader({ providerDir });
    const second = reader({ providerDir });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    release?.();
    await expect(Promise.all([first, second])).resolves.toEqual([[fixture], [fixture]]);
    clock += 30_000;
    await expect(reader({ providerDir })).resolves.toEqual([fixture]);
    expect(calls).toBe(1);
    await expect(reader({ providerDir: otherProviderDir })).resolves.toEqual([fixture]);
    expect(calls).toBe(2);
    clock += 30_001;
    await expect(reader({ providerDir })).resolves.toEqual([fixture]);
    expect(calls).toBe(3);
    clock += 60_001;
    failure = new Error("temporary");
    await expect(reader({ providerDir })).rejects.toThrow("temporary");
    await expect(reader({ providerDir })).resolves.toEqual([fixture]);
    expect(calls).toBe(5);
  });

  it("运行时接受 max 档位，不再把 max 判为不支持", async () => {
    const runtime = await createPiModelRuntime({
      agentDir,
      profileDir: providerDir,
      providerDir,
      profile: { model: "fixture-local/deepseek-v4.1-flash", effort: "max" },
    });
    try {
      expect(runtime.model.provider).toBe("fixture-local");
      expect(runtime.model.id).toBe("deepseek-v4.1-flash");
      expect(runtime.thinking).toBe("max");
    } finally {
      await runtime.runtime.dispose();
    }
  });
});

describe("测试模型脚本", () => {
  it("对不存在的模型或未配置凭据的 provider 快速返回 available:false 且不请求网络", () => {
    for (const candidate of ["fixture-local/does-not-exist", "fixture-noauth/hidden"]) {
      const started = Date.now();
      const output = runScript("pi-model-test.mjs", { agentDir, providerDir, model: candidate });
      expect(output).toBe(JSON.stringify({ available: false }) + "\n");
      expect(Date.now() - started).toBeLessThan(10_000);
    }
  });

  it("server testAgentModel 对不存在模型返回 available:false", async () => {
    await expect(testAgentModel("fixture-local/does-not-exist", providerDir)).resolves.toEqual({
      available: false,
    });
  });
});
