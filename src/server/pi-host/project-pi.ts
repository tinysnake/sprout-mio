import {
  piProviderValidationSchema,
  projectPiStateSchema,
  type FetchProjectPiModelsData,
  type PiCustomProvider,
  type PiFetchedModel,
  type PiProvider,
  type PiProviderValidation,
  type ProjectPiState,
  type SaveProjectPiCustomProviderData,
} from "../../contracts/project-pi";
import type { ProjectContext } from "../../domain/access";
import { getProjectProfile } from "../../domain/project-config";
import {
  ProjectPiError,
  buildCustomProviderEntry,
  inspectProjectPiModelsConfig,
  listStoredCustomProviders,
  readProjectPiModelsConfig,
  toPiCustomProvider,
  withCustomProvider,
  withoutCustomProvider,
  writeProjectPiModelsConfig,
} from "../../domain/project-pi";
import { discoverProviderModels } from "./provider-models";
import type { PiBaseRuntime, PiCredentialLike, PiCredentialStore } from "./provider-runtime";
import {
  createProjectPiRuntime,
  hasProjectPiMagpieProvider,
  openProjectPiCredentialStore,
  readProjectPiBuiltinProviderIds,
  sanitizeCredentialSummary,
  sanitizeProviderStatus,
} from "./provider-runtime";

type ProjectInput = { projectId: string };

async function reservedProviderIds(projectId: string): Promise<Set<string>> {
  const builtin = await readProjectPiBuiltinProviderIds();
  const reserved = new Set(builtin);
  if (await hasProjectPiMagpieProvider(projectId)) reserved.add("magpie");
  return reserved;
}

async function storedCredentialIds(credentials: PiCredentialStore): Promise<Set<string>> {
  try {
    const list = await credentials.list();
    return new Set(list.map((entry) => entry.providerId));
  } catch {
    return new Set();
  }
}

async function readCredential(
  credentials: PiCredentialStore,
  providerId: string,
): Promise<PiCredentialLike | undefined> {
  try {
    return await credentials.read(providerId);
  } catch {
    return undefined;
  }
}

async function buildState(
  projectId: string,
  ctx: ProjectContext,
  base: PiBaseRuntime,
): Promise<ProjectPiState> {
  const inspect = inspectProjectPiModelsConfig(projectId, ctx);
  const reserved = new Set(base.builtinProviderIds);
  if (await hasProjectPiMagpieProvider(projectId)) reserved.add("magpie");
  const storedIds = await storedCredentialIds(base.credentials);
  const builtinIds = new Set(base.builtinProviderIds);

  const providers: PiProvider[] = [];
  for (const provider of base.runtime.getProviders()) {
    if (!builtinIds.has(provider.id)) continue;
    const status = sanitizeProviderStatus(base.runtime.getProviderAuthStatus(provider.id));
    const authTypes: PiProvider["authTypes"] = [];
    if (provider.auth?.apiKey && typeof provider.auth.apiKey.login === "function") {
      authTypes.push("api_key");
    }
    if (provider.auth?.oauth && typeof provider.auth.oauth.login === "function") {
      authTypes.push("oauth");
    }
    const oauthLabel = provider.auth?.oauth?.loginLabel ?? provider.auth?.oauth?.name;
    const credential = storedIds.has(provider.id)
      ? sanitizeCredentialSummary(await readCredential(base.credentials, provider.id))
      : undefined;
    providers.push({
      id: provider.id,
      name: provider.name || provider.id,
      authTypes,
      ...(typeof oauthLabel === "string" && oauthLabel.trim()
        ? { oauthLabel: oauthLabel.trim().slice(0, 80) }
        : {}),
      status,
      hasStoredCredential: storedIds.has(provider.id),
      ...(credential ? { credential } : {}),
    });
  }
  providers.sort(
    (left, right) =>
      Number(right.status.configured) - Number(left.status.configured) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );

  const customProviders: PiCustomProvider[] = [];
  for (const stored of listStoredCustomProviders(inspect.providers, reserved)) {
    const credential = storedIds.has(stored.id)
      ? sanitizeCredentialSummary(await readCredential(base.credentials, stored.id))
      : undefined;
    const storedCredential = storedIds.has(stored.id)
      ? await readCredential(base.credentials, stored.id)
      : undefined;
    const hasApiKey =
      storedCredential?.type === "api_key" &&
      typeof storedCredential.key === "string" &&
      storedCredential.key.length > 0;
    const provider = base.runtime.getProvider(stored.id);
    const configured = provider
      ? sanitizeProviderStatus(base.runtime.getProviderAuthStatus(stored.id)).configured
      : false;
    customProviders.push(
      toPiCustomProvider(stored, {
        hasApiKey,
        configured,
        ...(credential ? { credential } : {}),
      }),
    );
  }

  const runtimeError = base.runtime.getError?.();
  const warning =
    inspect.warning ??
    (runtimeError ? "Pi 模型配置存在错误，请检查当前 Project 的 models.json。" : undefined);
  return projectPiStateSchema.parse({
    state: "ready",
    providers,
    customProviders,
    ...(warning ? { warning } : {}),
  });
}

export async function listProjectPiState(
  input: ProjectInput,
  ctx: ProjectContext,
): Promise<ProjectPiState> {
  getProjectProfile(input.projectId, ctx);
  let base: PiBaseRuntime;
  try {
    base = await createProjectPiRuntime(input.projectId);
  } catch {
    return projectPiStateSchema.parse({
      state: "unavailable",
      message: "当前宿主无法加载 Pi 运行时。",
    });
  }
  try {
    return await buildState(input.projectId, ctx, base);
  } finally {
    await base.runtime.dispose().catch(() => undefined);
  }
}

export async function logoutProjectPiProvider(
  input: { projectId: string; providerId: string },
  ctx: ProjectContext,
): Promise<ProjectPiState> {
  getProjectProfile(input.projectId, ctx);
  const base = await createProjectPiRuntime(input.projectId, { writableAuth: true });
  try {
    const provider = base.runtime.getProvider(input.providerId);
    if (!provider) throw new ProjectPiError("not_found", "Provider 不存在。");
    const existing = await readCredential(base.credentials, input.providerId);
    if (existing) {
      await base.runtime.logout(input.providerId);
      await base.runtime.settleCredentialWrites?.();
      try {
        await base.runtime.refresh({ allowNetwork: false, providers: [input.providerId] });
      } catch {
        // 凭据已删除；状态展示仍可从只读运行时重建。
      }
    }
    return await buildState(input.projectId, ctx, base);
  } finally {
    await base.runtime.dispose().catch(() => undefined);
  }
}

export async function validateProjectPiProvider(
  input: { projectId: string; providerId: string },
  ctx: ProjectContext,
): Promise<PiProviderValidation> {
  getProjectProfile(input.projectId, ctx);
  const base = await createProjectPiRuntime(input.projectId);
  try {
    const provider = base.runtime.getProvider(input.providerId);
    if (!provider) throw new ProjectPiError("not_found", "Provider 不存在。");
    const status = sanitizeProviderStatus(base.runtime.getProviderAuthStatus(input.providerId));
    const credential = sanitizeCredentialSummary(
      await readCredential(base.credentials, input.providerId),
    );
    return piProviderValidationSchema.parse({
      providerId: input.providerId,
      configured: status.configured,
      ...(status.source ? { source: status.source } : {}),
      ...(status.label ? { label: status.label } : {}),
      hasStoredCredential: credential !== undefined,
      ...(credential ? { credential } : {}),
      modelCount: base.runtime.getModels(input.providerId).length,
    });
  } finally {
    await base.runtime.dispose().catch(() => undefined);
  }
}

function credentialHasApiKey(credential: PiCredentialLike | undefined): boolean {
  return (
    credential?.type === "api_key" &&
    typeof credential.key === "string" &&
    credential.key.length > 0
  );
}

export async function fetchProjectPiCustomProviderModels(
  input: FetchProjectPiModelsData,
  ctx: ProjectContext,
): Promise<PiFetchedModel[]> {
  getProjectProfile(input.projectId, ctx);
  let apiKey = input.apiKey?.trim();
  if (!apiKey && input.providerId) {
    const reserved = await reservedProviderIds(input.projectId);
    const inspect = inspectProjectPiModelsConfig(input.projectId, ctx);
    const customProvider = listStoredCustomProviders(inspect.providers, reserved).some(
      (provider) => provider.id === input.providerId,
    );
    if (!customProvider) {
      throw new ProjectPiError(
        "validation_failed",
        "自定义 Provider 不存在，无法使用已保存的 API Key。",
      );
    }
    const credentials = await openProjectPiCredentialStore(input.projectId, { writable: false });
    const stored = await readCredential(credentials, input.providerId);
    if (credentialHasApiKey(stored) && typeof stored?.key === "string") apiKey = stored.key;
  }
  if (!apiKey) {
    throw new ProjectPiError("validation_failed", "请先填写 API Key 再获取模型。");
  }
  return discoverProviderModels({ api: input.api, baseUrl: input.baseUrl, apiKey });
}

export async function saveProjectPiCustomProvider(
  input: SaveProjectPiCustomProviderData,
  ctx: ProjectContext,
): Promise<ProjectPiState> {
  getProjectProfile(input.projectId, ctx);
  const reserved = await reservedProviderIds(input.projectId);
  const current = readProjectPiModelsConfig(input.projectId, ctx);
  const built = buildCustomProviderEntry(input, current, reserved);
  const credentials = await openProjectPiCredentialStore(input.projectId, { writable: true });
  const previousCredential = await readCredential(credentials, built.providerId);
  const apiKey = input.apiKey?.trim();
  if (!apiKey && !credentialHasApiKey(previousCredential)) {
    throw new ProjectPiError(
      "validation_failed",
      input.previousProviderId
        ? "这个自定义 Provider 还没有保存 API Key，请填写 API Key。"
        : "请填写 API Key。",
    );
  }
  const next = withCustomProvider(current, built.providerId, built.entry);
  writeProjectPiModelsConfig(input.projectId, ctx, next);
  if (apiKey) {
    try {
      await credentials.modify(built.providerId, async () => ({ type: "api_key", key: apiKey }));
    } catch {
      try {
        writeProjectPiModelsConfig(input.projectId, ctx, current);
      } catch {
        // 回滚失败时仍把原始保存错误报给用户，避免把凭据细节带出。
      }
      throw new ProjectPiError("internal", "保存 Project API Key 失败，请重试。");
    }
  }
  return listProjectPiState({ projectId: input.projectId }, ctx);
}

export async function removeProjectPiCustomProvider(
  input: { projectId: string; providerId: string },
  ctx: ProjectContext,
): Promise<ProjectPiState> {
  getProjectProfile(input.projectId, ctx);
  const reserved = await reservedProviderIds(input.projectId);
  const current = readProjectPiModelsConfig(input.projectId, ctx);
  if (reserved.has(input.providerId) || current.providers[input.providerId] === undefined) {
    throw new ProjectPiError("not_found", "自定义 Provider 不存在。");
  }
  const next = withoutCustomProvider(current, input.providerId);
  writeProjectPiModelsConfig(input.projectId, ctx, next);
  const credentials = await openProjectPiCredentialStore(input.projectId, { writable: true });
  const existing = await readCredential(credentials, input.providerId);
  if (existing) {
    try {
      await credentials.delete(input.providerId);
    } catch {
      try {
        writeProjectPiModelsConfig(input.projectId, ctx, current);
      } catch {
        // 同保存路径：保留可读的原始错误。
      }
      throw new ProjectPiError("internal", "删除 Project API Key 失败，请重试。");
    }
  }
  return listProjectPiState({ projectId: input.projectId }, ctx);
}
