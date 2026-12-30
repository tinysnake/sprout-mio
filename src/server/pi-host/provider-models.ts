import {
  PI_MODEL_ID_PATTERN,
  PI_CUSTOM_MODEL_LIMIT,
  thinkingLevelMapFromEfforts,
  type PiCustomProviderApi,
  type PiFetchedModel,
} from "../../contracts/pi-provider";
import { PiProviderError } from "../../domain/pi-provider";

const MODEL_FETCH_TIMEOUT_MS = 15_000;
const MODEL_FETCH_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function apiHeaders(api: PiCustomProviderApi, apiKey: string): Record<string, string> {
  if (api === "anthropic-messages") {
    return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  }
  if (api === "google-generative-ai") {
    return { "x-goog-api-key": apiKey };
  }
  return { authorization: `Bearer ${apiKey}` };
}

function modelsEndpoint(api: PiCustomProviderApi, baseUrl: string): string {
  const base = trimTrailingSlash(baseUrl);
  if (api === "anthropic-messages") {
    return `${base.replace(/\/v1$/i, "")}/v1/models`;
  }
  if (api === "google-generative-ai") {
    const versioned = /\/v\d+(?:beta\d*)?$/i.test(base) ? base : `${base}/v1beta`;
    return `${versioned}/models`;
  }
  return `${base}/models`;
}

async function fetchJson(url: string, headers: Record<string, string>): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(MODEL_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new PiProviderError(
        "validation_failed",
        "获取模型超时，请检查 API Base URL 或稍后重试。",
      );
    }
    if (error instanceof Error && /redirect/i.test(error.message)) {
      throw new PiProviderError("validation_failed", "模型服务返回了重定向，请检查 API Base URL。");
    }
    throw new PiProviderError("validation_failed", "无法连接模型服务，请检查 API Base URL。");
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new PiProviderError("validation_failed", "API Key 无效，或没有读取模型列表的权限。");
    }
    if (response.status === 404) {
      throw new PiProviderError("validation_failed", "模型服务没有提供模型列表接口。");
    }
    throw new PiProviderError("validation_failed", `模型服务返回错误（HTTP ${response.status}）。`);
  }
  const text = await response.text();
  if (text.length > MODEL_FETCH_MAX_BYTES) {
    throw new PiProviderError("validation_failed", "模型服务返回的模型列表过大。");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new PiProviderError("validation_failed", "模型服务返回的模型列表格式无法识别。");
  }
}

const cleanModelId = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return PI_MODEL_ID_PATTERN.test(id) ? id : undefined;
};

const cleanModelName = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 120 ? name : undefined;
};

const positiveTokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000
    ? value
    : undefined;

function reasoningEfforts(entry: Record<string, unknown>): string[] {
  const supported = Array.isArray(entry.supported_reasoning_levels)
    ? entry.supported_reasoning_levels
    : [];
  const fallback = Array.isArray(entry.reasoning_levels) ? entry.reasoning_levels : [];
  const raw = supported.length > 0 ? supported : fallback;
  const efforts = raw.flatMap((item) => {
    if (typeof item === "string") return [item.trim()];
    if (isRecord(item) && typeof item.effort === "string") return [item.effort.trim()];
    return [];
  });
  return [...new Set(efforts.filter((effort) => effort.length > 0))];
}

function collectModels(
  push: (entry: Record<string, unknown>, id: unknown, name?: unknown) => void,
  entries: unknown[],
): void {
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    push(entry, entry.id ?? entry.name, entry.display_name ?? entry.displayName ?? entry.name);
  }
}

export async function discoverProviderModels(input: {
  api: PiCustomProviderApi;
  baseUrl: string;
  apiKey: string;
}): Promise<PiFetchedModel[]> {
  const headers = apiHeaders(input.api, input.apiKey);
  const endpoint = modelsEndpoint(input.api, input.baseUrl);
  const models: PiFetchedModel[] = [];
  const seen = new Set<string>();
  const push = (entry: Record<string, unknown>, idValue: unknown, nameValue?: unknown) => {
    const id = cleanModelId(idValue);
    if (!id || seen.has(id)) return;
    if (models.length >= PI_CUSTOM_MODEL_LIMIT) {
      throw new PiProviderError(
        "validation_failed",
        `模型数量超过上限（${PI_CUSTOM_MODEL_LIMIT} 个）。`,
      );
    }
    seen.add(id);
    const name = cleanModelName(nameValue);
    const contextWindow =
      positiveTokenCount(entry.context_length) ??
      positiveTokenCount(entry.context_window) ??
      positiveTokenCount(entry.max_input_tokens) ??
      positiveTokenCount(entry.inputTokenLimit) ??
      positiveTokenCount(entry.input_token_limit);
    const maxTokens =
      positiveTokenCount(entry.max_output_tokens) ??
      positiveTokenCount(entry.maxTokens) ??
      positiveTokenCount(entry.outputTokenLimit) ??
      positiveTokenCount(entry.output_token_limit);
    const efforts = reasoningEfforts(entry);
    const thinkingLevelMap = thinkingLevelMapFromEfforts(efforts, input.api);
    const reasoning = thinkingLevelMap
      ? true
      : typeof entry.reasoning === "boolean"
        ? entry.reasoning
        : undefined;
    models.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    });
  };

  if (input.api === "anthropic-messages") {
    let afterId: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ limit: "1000" });
      if (afterId) query.set("after_id", afterId);
      const payload = await fetchJson(`${endpoint}?${query.toString()}`, headers);
      if (!isRecord(payload) || !Array.isArray(payload.data)) {
        throw new PiProviderError("validation_failed", "模型服务返回的模型列表格式无法识别。");
      }
      collectModels(push, payload.data);
      const lastId = typeof payload.last_id === "string" ? payload.last_id : undefined;
      if (payload.has_more !== true || !lastId || lastId === afterId) break;
      afterId = lastId;
    }
  } else if (input.api === "google-generative-ai") {
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ pageSize: "1000" });
      if (pageToken) query.set("pageToken", pageToken);
      const payload = await fetchJson(`${endpoint}?${query.toString()}`, headers);
      if (!isRecord(payload) || !Array.isArray(payload.models)) {
        throw new PiProviderError("validation_failed", "模型服务返回的模型列表格式无法识别。");
      }
      for (const entry of payload.models) {
        if (!isRecord(entry)) continue;
        const rawName =
          typeof entry.name === "string" ? entry.name.replace(/^models\//, "") : undefined;
        push(entry, rawName ?? entry.id, entry.displayName ?? entry.display_name);
      }
      const next = typeof payload.nextPageToken === "string" ? payload.nextPageToken : undefined;
      if (!next || next === pageToken) break;
      pageToken = next;
    }
  } else {
    const payload = await fetchJson(endpoint, headers);
    if (!isRecord(payload)) {
      throw new PiProviderError("validation_failed", "模型服务返回的模型列表格式无法识别。");
    }
    const entries = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : undefined;
    if (!entries) {
      throw new PiProviderError("validation_failed", "模型服务返回的模型列表格式无法识别。");
    }
    collectModels(push, entries);
  }

  if (models.length === 0) {
    throw new PiProviderError("validation_failed", "模型服务没有返回可用模型。");
  }
  return models;
}
