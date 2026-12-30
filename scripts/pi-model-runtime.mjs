import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sdkRoot, jsonFile } from "./pi-host-skills.mjs";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const builtinProviderIdCache = new Map();

/** 旧的自定义 Provider 模型没有写 reasoning 时按支持推理处理，显式 false 保持关闭。 */
function normalizeCustomProviderReasoning(modelsPath, builtinProviderIds) {
  if (!existsSync(modelsPath)) return;
  let config;
  try {
    config = JSON.parse(readFileSync(modelsPath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return;
  const providers = config.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return;
  let changed = false;
  for (const [providerId, provider] of Object.entries(providers)) {
    if (builtinProviderIds.has(providerId)) continue;
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) continue;
    if (!Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!model || typeof model !== "object" || Array.isArray(model)) continue;
      if (model.reasoning === undefined) {
        model.reasoning = true;
        changed = true;
      }
    }
  }
  if (!changed) return;
  const temporary = `${modelsPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(temporary, 0o600);
    renameSync(temporary, modelsPath);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** 宿主 SDK 自带的 provider ID；models.json 中不在这张表里的 provider 才是自定义 Provider。 */
export async function readPiBuiltinProviderIds(agentDir) {
  if (typeof agentDir !== "string" || agentDir.length === 0) throw new Error("缺少 Pi agentDir");
  const root = sdkRoot(agentDir);
  const cached = builtinProviderIdCache.get(root);
  if (cached) return [...cached];
  const all = await import(
    pathToFileURL(join(dirname(root), "pi-ai", "dist", "providers", "all.js")).href
  );
  const ids = new Set(all.getBuiltinProviders());
  if (typeof all.builtinProviders === "function") {
    for (const provider of all.builtinProviders()) ids.add(provider.id);
  }
  const list = [...ids].sort((left, right) => left.localeCompare(right));
  builtinProviderIdCache.set(root, list);
  return [...list];
}

/** 打开账号 provider 目录的 auth.json；writable 时才建目录并写文件，默认只读。 */
export async function createPiProfileAuthStorage(config) {
  const agentDir = config?.agentDir;
  const providerDir = config?.providerDir;
  if (typeof agentDir !== "string" || agentDir.length === 0) throw new Error("缺少 Pi agentDir");
  if (typeof providerDir !== "string" || providerDir.length === 0)
    throw new Error("缺少 Pi providerDir");
  const root = sdkRoot(agentDir);
  const { AuthStorage, ReadOnlyAuthStorage } = await import(
    pathToFileURL(join(root, "dist", "core", "auth-storage.js")).href
  );
  const authPath = join(providerDir, "auth.json");
  if (config?.writable === false) return new ReadOnlyAuthStorage(authPath);
  mkdirSync(providerDir, { recursive: true, mode: 0o700 });
  chmodSync(providerDir, 0o700);
  return AuthStorage.create(authPath);
}

/** 构建 Pi 运行时：SDK 来自宿主 agentDir，凭据/模型来自 providerDir，默认设置来自 profileDir。 */
export async function createPiModelBaseRuntime(config) {
  const agentDir = config?.agentDir;
  const profileDir = config?.profileDir;
  const providerDir = config?.providerDir;
  if (typeof agentDir !== "string" || agentDir.length === 0) throw new Error("缺少 Pi agentDir");
  if (typeof profileDir !== "string" || profileDir.length === 0)
    throw new Error("缺少 Pi profileDir");
  if (typeof providerDir !== "string" || providerDir.length === 0)
    throw new Error("缺少 Pi providerDir");
  const root = sdkRoot(agentDir);
  const sdk = await import(pathToFileURL(join(root, "dist", "index.js")).href);
  const credentials = await createPiProfileAuthStorage({
    agentDir,
    providerDir,
    writable: config?.authMode === "writable",
  });
  const builtinProviderIds = await readPiBuiltinProviderIds(agentDir);
  const modelsPath = existsSync(join(providerDir, "models.json"))
    ? join(providerDir, "models.json")
    : null;
  if (modelsPath) normalizeCustomProviderReasoning(modelsPath, new Set(builtinProviderIds));
  const runtime = await sdk.ModelRuntime.create({
    credentials,
    modelsPath,
    modelsStore: {
      read: async (provider) => jsonFile(join(providerDir, "models-store.json"), {})[provider],
      write: async () => {
        throw new Error("只读模型目录");
      },
      delete: async () => {
        throw new Error("只读模型目录");
      },
    },
    allowModelNetwork: false,
  });
  try {
    const defaults = jsonFile(join(profileDir, "settings.json"), {});
    await runtime.refresh({ allowNetwork: false });
    return { root, sdk, runtime, defaults, credentials, builtinProviderIds };
  } catch (error) {
    await runtime.dispose().catch(() => {});
    throw error;
  }
}

/** 与 runner 一致：profile.model 优先按第一个 `/` 拆 provider/model，缺省回落到 settings 默认值。 */
export function resolvePiModelSource(selected, defaults) {
  const slash = typeof selected === "string" ? selected.indexOf("/") : -1;
  const provider = slash > 0 ? selected.slice(0, slash) : defaults?.defaultProvider;
  const modelId = slash > 0 ? selected.slice(slash + 1) : (selected ?? defaults?.defaultModel);
  return { provider, modelId };
}

export async function createPiModelRuntime(config) {
  const base = await createPiModelBaseRuntime(config);
  try {
    const { defaults, runtime } = base;
    const { provider, modelId } = resolvePiModelSource(config.profile.model, defaults);
    if (!provider || !modelId)
      throw new Error("Agent profile 或 Pi settings.json 必须指定 provider 与 model");
    const model = runtime.getModel(provider, modelId);
    if (!model || model.provider !== provider || model.id !== modelId)
      throw new Error("指定的 Pi model 不存在，检查 Agent profile 的 provider/model");
    if (!runtime.hasConfiguredAuth(provider)) throw new Error("Pi provider 尚未配置凭据");
    const thinking = config.profile.effort ?? defaults.defaultThinkingLevel ?? "medium";
    if (!THINKING_LEVELS.includes(thinking)) throw new Error("Pi 不支持该 thinking 配置");
    return { root: base.root, sdk: base.sdk, runtime, model, thinking };
  } catch (error) {
    await base.runtime.dispose().catch(() => {});
    throw error;
  }
}
