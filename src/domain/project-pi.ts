import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { projectPiProfileDirectory } from "../lib/pi-instance-path";
import {
  piCustomProviderApiSchema,
  type PiCustomProvider,
  type PiCustomProviderApi,
  type ProjectPiCustomModel,
  type ProjectPiCustomModelData,
  type SaveProjectPiCustomProviderData,
} from "../contracts/project-pi";
import type { ProjectContext } from "./access";
import { publishProjectChange } from "./change-feed";
import { getProjectProfile } from "./project-config";

export class ProjectPiError extends Error {
  constructor(
    readonly code: "validation_failed" | "not_found" | "conflict" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "ProjectPiError";
  }
}

export type PiModelsConfig = {
  $schema?: string;
  providers: Record<string, unknown>;
  [key: string]: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelsPath(projectId: string): string {
  return join(projectPiProfileDirectory(projectId), "models.json");
}

function parseModelsFile(projectId: string): unknown {
  const path = modelsPath(projectId);
  if (!existsSync(path)) return { providers: {} };
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch {
    throw new ProjectPiError("internal", "当前 Project 的 models.json 无法解析，请先修复该文件。");
  }
}

function assertModelsConfig(value: unknown): PiModelsConfig {
  if (!isRecord(value)) {
    throw new ProjectPiError(
      "internal",
      "当前 Project 的 models.json 格式不正确，根节点需要是对象。",
    );
  }
  if (value.providers !== undefined && !isRecord(value.providers)) {
    throw new ProjectPiError(
      "internal",
      "当前 Project 的 models.json 格式不正确，providers 需要是对象。",
    );
  }
  return { ...value, providers: (value.providers as Record<string, unknown> | undefined) ?? {} };
}

/** 读取当前 Project profile 的 models.json；调用前先做 Project 授权。 */
export function readProjectPiModelsConfig(projectId: string, ctx: ProjectContext): PiModelsConfig {
  getProjectProfile(projectId, ctx);
  return assertModelsConfig(parseModelsFile(projectId));
}

/** 列表展示用：损坏的 models.json 只返回 warning，不阻断内置 Provider 管理。 */
export function inspectProjectPiModelsConfig(
  projectId: string,
  ctx: ProjectContext,
): { providers: Record<string, unknown>; warning?: string } {
  getProjectProfile(projectId, ctx);
  try {
    return { providers: assertModelsConfig(parseModelsFile(projectId)).providers };
  } catch (error) {
    return {
      providers: {},
      warning:
        error instanceof ProjectPiError ? error.message : "当前 Project 的 models.json 无法读取。",
    };
  }
}

/** 原子写 models.json，权限 0600，父目录 0700；保留顶层其它字段。 */
export function writeProjectPiModelsConfig(
  projectId: string,
  ctx: ProjectContext,
  config: PiModelsConfig,
): void {
  getProjectProfile(projectId, ctx);
  const path = modelsPath(projectId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify({ ...config, providers: config.providers }, null, 2)}\n`;
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  publishProjectChange(projectId);
}

function displayModel(value: unknown): ProjectPiCustomModel | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.trim().length === 0) {
    return undefined;
  }
  return {
    id: value.id,
    ...(typeof value.name === "string" && value.name.trim().length > 0
      ? { name: value.name.trim() }
      : {}),
    ...(typeof value.contextWindow === "number" &&
    Number.isInteger(value.contextWindow) &&
    value.contextWindow > 0
      ? { contextWindow: value.contextWindow }
      : {}),
    ...(typeof value.maxTokens === "number" &&
    Number.isInteger(value.maxTokens) &&
    value.maxTokens > 0
      ? { maxTokens: value.maxTokens }
      : {}),
    ...(value.reasoning === true ? { reasoning: true } : {}),
  };
}

export type StoredCustomProvider = {
  id: string;
  name: string;
  api: PiCustomProviderApi;
  baseUrl: string;
  models: ProjectPiCustomModel[];
};

function storedProviderApi(value: unknown): PiCustomProviderApi {
  const parsed = piCustomProviderApiSchema.safeParse(value);
  return parsed.success ? parsed.data : "openai-completions";
}

/** 从 models.json 中挑出用户自定义 Provider（不在宿主 SDK 内置表中）。 */
export function listStoredCustomProviders(
  providers: Record<string, unknown>,
  reservedProviderIds: ReadonlySet<string>,
): StoredCustomProvider[] {
  const items: StoredCustomProvider[] = [];
  for (const [id, value] of Object.entries(providers)) {
    if (!id || reservedProviderIds.has(id) || !isRecord(value)) continue;
    const name =
      typeof value.name === "string" && value.name.trim().length > 0 ? value.name.trim() : id;
    const baseUrl = typeof value.baseUrl === "string" ? value.baseUrl.trim() : "";
    if (!baseUrl) continue;
    const models = Array.isArray(value.models)
      ? value.models.flatMap((entry) => {
          const model = displayModel(entry);
          return model ? [model] : [];
        })
      : [];
    items.push({ id, name, api: storedProviderApi(value.api), baseUrl, models });
  }
  return items.sort(
    (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
}

function normalizeModel(input: ProjectPiCustomModelData): ProjectPiCustomModel {
  return {
    id: input.id,
    ...(input.name ? { name: input.name } : {}),
    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(input.reasoning === true ? { reasoning: true } : {}),
  };
}

/** 校验自定义 Provider 与现有 models.json 的冲突，返回要写入的 SDK 配置条目。 */
export function buildCustomProviderEntry(
  input: SaveProjectPiCustomProviderData,
  existing: PiModelsConfig,
  reservedProviderIds: ReadonlySet<string>,
): { providerId: string; entry: Record<string, unknown>; models: ProjectPiCustomModel[] } {
  const editing = input.previousProviderId !== undefined;
  if (editing) {
    if (input.previousProviderId !== input.id) {
      throw new ProjectPiError("validation_failed", "Provider ID 不可修改，请删除后重新添加。");
    }
    if (reservedProviderIds.has(input.id) || !isRecord(existing.providers[input.id])) {
      throw new ProjectPiError("not_found", "要编辑的自定义 Provider 不存在。");
    }
  } else {
    if (reservedProviderIds.has(input.id)) {
      throw new ProjectPiError(
        "validation_failed",
        "Provider ID 与内置 Provider 冲突，请换一个 ID。",
      );
    }
    if (existing.providers[input.id] !== undefined) {
      throw new ProjectPiError("conflict", `Provider ID "${input.id}" 已存在。`);
    }
  }
  const models = input.models.map(normalizeModel);
  return {
    providerId: input.id,
    models,
    entry: {
      name: input.name,
      baseUrl: input.baseUrl,
      api: input.api,
      models,
    },
  };
}

export function withCustomProvider(
  config: PiModelsConfig,
  providerId: string,
  entry: Record<string, unknown>,
): PiModelsConfig {
  return { ...config, providers: { ...config.providers, [providerId]: entry } };
}

export function withoutCustomProvider(config: PiModelsConfig, providerId: string): PiModelsConfig {
  const providers = { ...config.providers };
  delete providers[providerId];
  return { ...config, providers };
}

/** 把存储的配置转成展示模型，列表接口不暴露任何认证字段。 */
export function toPiCustomProvider(
  stored: StoredCustomProvider,
  status: { hasApiKey: boolean; configured: boolean; credential?: PiCustomProvider["credential"] },
): PiCustomProvider {
  return {
    id: stored.id,
    name: stored.name,
    api: stored.api,
    baseUrl: stored.baseUrl,
    models: stored.models,
    hasApiKey: status.hasApiKey,
    configured: status.configured,
    ...(status.credential ? { credential: status.credential } : {}),
  };
}
