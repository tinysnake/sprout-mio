import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sdkRoot, jsonFile } from "./pi-host-skills.mjs";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function npmPackageName(specifier) {
  const rest = specifier.slice("npm:".length).trim();
  if (!rest) return undefined;
  if (rest.startsWith("@")) {
    const slash = rest.indexOf("/");
    if (slash < 0) return undefined;
    const version = rest.indexOf("@", slash + 1);
    return version > 0 ? rest.slice(0, version) : rest;
  }
  const version = rest.indexOf("@");
  return version > 0 ? rest.slice(0, version) : rest;
}

function configuredMagpieRoot(profileDir, defaults) {
  const configuredPackages = (defaults.packages ?? []).flatMap((entry) => {
    const source = typeof entry === "string" ? entry : entry.source;
    if (typeof source !== "string") return [];
    if (source.startsWith(".") || isAbsolute(source)) return [resolve(profileDir, source)];
    if (source.startsWith("npm:")) {
      const name = npmPackageName(source);
      if (!name || name !== "pi-magpie") return [];
      return [join(profileDir, "npm", "node_modules", ...name.split("/"))];
    }
    return [];
  });
  return (
    process.env.SPROUT_PI_PROVIDER_ROOT ??
    configuredPackages.find((path) => jsonFile(join(path, "package.json"), {}).name === "pi-magpie")
  );
}

function magpieConfig(profileDir) {
  return jsonFile(join(profileDir, "pi-magpie.json"), {});
}

/** Project profile 是否配置了可加载的 native pi-magpie provider。 */
export function hasConfiguredMagpieProvider(profileDir) {
  const providerRoot = configuredMagpieRoot(
    profileDir,
    jsonFile(join(profileDir, "settings.json"), {}),
  );
  return Boolean(providerRoot && existsSync(join(providerRoot, "provider.ts")));
}

const MAGPIE_MISSING =
  "magpie 需要在 Project profile 安装 pi-magpie package（npm:pi-magpie 或本地路径）；测试/开发可用 SPROUT_PI_PROVIDER_ROOT 指向 provider.ts 所在目录";

const builtinProviderIdCache = new Map();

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

/** 构建 Pi 运行时：SDK 来自宿主 agentDir，凭据/模型来自 providerDir，默认设置与 pi-magpie 来自 profileDir。 */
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
  const runtime = await sdk.ModelRuntime.create({
    credentials,
    modelsPath: existsSync(join(providerDir, "models.json"))
      ? join(providerDir, "models.json")
      : null,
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
    const providerRoot = configuredMagpieRoot(profileDir, defaults);
    if (providerRoot && existsSync(join(providerRoot, "provider.ts"))) {
      const providerBase = pathToFileURL(providerRoot).href.replace(/\/$/, "");
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "@earendil-works/pi-ai/compat")
            return {
              url: pathToFileURL(join(dirname(root), "pi-ai", "dist", "compat.js")).href,
              shortCircuit: true,
            };
          return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
          // npm 安装的 pi-magpie 在 node_modules 内交付 .ts；Node 默认拒绝剥离该目录的类型。
          if (
            url.endsWith(".ts") &&
            (url === `${providerBase}/provider.ts` || url.startsWith(`${providerBase}/`))
          ) {
            const source = readFileSync(fileURLToPath(url), "utf8");
            return {
              format: "module",
              source: stripTypeScriptTypes(source, { mode: "strip" }),
              shortCircuit: true,
            };
          }
          return nextLoad(url, context);
        },
      });
      const { createMagpieProvider } = await import(
        pathToFileURL(join(providerRoot, "provider.ts")).href
      );
      runtime.registerNativeProvider(
        createMagpieProvider({ modelsJson: magpieConfig(profileDir).modelsJson === true }).provider,
      );
    } else if (providerRoot) {
      throw new Error(MAGPIE_MISSING);
    }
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
