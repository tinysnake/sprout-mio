import { MCP_SERVER_NAME_PATTERN, type ProjectMcpServer } from "../contracts/project-mcp";

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export type McpOAuthConfig = {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  callbackUrl?: string;
  scope?: string;
  clientName?: string;
  clientRegistration?: "auto" | "dcr" | "cimd";
  authServerMetadataUrl?: string;
};

export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  auth?: { provider: string };
  description?: string;
  enabled?: boolean;
  timeout?: number;
  protocol?: "auto" | "2026-07-28";
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
};

export type McpImportServer = { name: string; config: McpServerConfig };

export type McpImportParseResult =
  | { ok: true; kind: "wrapper"; servers: McpImportServer[] }
  | { ok: true; kind: "single"; config: McpServerConfig }
  | { ok: false; message: string };

type ServerNormalizeResult = { ok: true; config: McpServerConfig } | { ok: false; message: string };

const SECRET_PLACEHOLDER = "••••••••";
const SENSITIVE_NAME_PATTERN =
  /token|secret|passw|auth|signature|credential|api[-_]?key|(?:^|[-_])key(?:$|[-_])/i;
const SENSITIVE_FLAG_PATTERN = /token|secret|passw|auth|credential|signature|api[-_]?key|key/i;
const SENSITIVE_HEADER_PATTERN =
  /\b(?:authorization|cookie|set-cookie|x-api-key|proxy-authorization)\s*:/i;
const TOKEN_VALUE_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{12,}|Bearer\s+\S+|Basic\s+\S+)/i;

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function error(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

function normalizeExposure(value: unknown): McpExposure | undefined {
  if (value === "codemode-deferred") return "codemode";
  if (value === "codemode" || value === "deferred" || value === "direct" || value === "hidden")
    return value;
  return undefined;
}

function readStringRecord(
  value: unknown,
  field: string,
): { ok: true; value: Record<string, string> } | { ok: false; message: string } {
  if (!isRecord(value)) return error(`${field} 必须是对象`);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!key) return error(`${field} 的键不能为空`);
    if (typeof item !== "string") return error(`${field}.${key} 必须是字符串`);
    result[key] = item;
  }
  return { ok: true, value: result };
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

function normalizeOAuth(
  value: unknown,
): { ok: true; value: McpOAuthConfig } | { ok: false; message: string } {
  if (!isRecord(value)) return error("oauth 必须是对象");
  const result: McpOAuthConfig = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      ![
        "clientId",
        "clientSecret",
        "callbackPort",
        "callbackUrl",
        "scope",
        "clientName",
        "clientRegistration",
        "authServerMetadataUrl",
      ].includes(key)
    )
      return error(`oauth 不支持字段 ${key}`);
    if (key === "callbackPort") {
      if (typeof item !== "number" || !Number.isInteger(item) || item < 1 || item > 65535)
        return error("oauth.callbackPort 必须是 1 到 65535 的整数");
      result.callbackPort = item;
      continue;
    }
    if (key === "clientRegistration") {
      if (item !== "auto" && item !== "dcr" && item !== "cimd")
        return error("oauth.clientRegistration 必须是 auto、dcr 或 cimd");
      result.clientRegistration = item;
      continue;
    }
    if (typeof item !== "string" || (key !== "scope" && !item.trim()))
      return error(`oauth.${key} 必须是非空字符串`);
    const text = item.trim();
    if (key === "callbackUrl") {
      try {
        const url = new URL(text);
        if (
          url.protocol !== "http:" ||
          !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          url.search ||
          url.hash
        )
          return error("oauth.callbackUrl 必须是本机 http 回调地址，且不能带查询或片段");
      } catch {
        return error("oauth.callbackUrl 必须是合法的本机 http 回调地址");
      }
      result.callbackUrl = text;
    } else if (key === "authServerMetadataUrl") {
      try {
        const url = new URL(text);
        const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)))
          return error("oauth.authServerMetadataUrl 必须使用 https，或使用本机 http 地址");
      } catch {
        return error("oauth.authServerMetadataUrl 必须是合法地址");
      }
      result.authServerMetadataUrl = text;
    } else if (key === "clientId") result.clientId = text;
    else if (key === "clientSecret") result.clientSecret = text;
    else if (key === "scope") result.scope = text;
    else if (key === "clientName") result.clientName = text;
  }
  return { ok: true, value: result };
}

function normalizeCommon(
  raw: Record<string, unknown>,
  config: McpServerConfig,
): { ok: true } | { ok: false; message: string } {
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") return error("description 必须是字符串");
    const description = raw.description.trim();
    if (description.length > 2000) return error("description 最多 2000 字");
    if (description) config.description = description;
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") return error("enabled 必须是布尔值");
    if (!raw.enabled) config.enabled = false;
  }
  const timeoutRaw =
    raw.timeout !== undefined
      ? raw.timeout
      : raw.tool_timeout_sec !== undefined
        ? raw.tool_timeout_sec
        : undefined;
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0)
      return error("timeout 必须是大于 0 的数字");
    config.timeout = timeoutRaw;
  }
  if (raw.protocol !== undefined) {
    if (raw.protocol !== "auto" && raw.protocol !== "2026-07-28")
      return error("protocol 只能是 auto 或 2026-07-28");
    config.protocol = raw.protocol;
  }
  if (raw.exposure !== undefined) {
    const exposure = normalizeExposure(raw.exposure);
    if (!exposure) return error("exposure 只能是 codemode、deferred、direct 或 hidden");
    config.exposure = exposure;
  }
  if (raw.toolExposure !== undefined) {
    if (!isRecord(raw.toolExposure)) return error("toolExposure 必须是对象");
    const toolExposure: Record<string, McpExposure> = {};
    for (const [key, value] of Object.entries(raw.toolExposure)) {
      if (!key) return error("toolExposure 的工具名不能为空");
      const exposure = normalizeExposure(value);
      if (!exposure)
        return error(`toolExposure.${key} 只能是 codemode、deferred、direct 或 hidden`);
      toolExposure[key] = exposure;
    }
    if (Object.keys(toolExposure).length > 0) config.toolExposure = toolExposure;
  }
  return { ok: true };
}

function normalizeStdio(
  raw: Record<string, unknown>,
  config: McpServerConfig,
): { ok: true } | { ok: false; message: string } {
  if (
    raw.headers !== undefined ||
    raw.http_headers !== undefined ||
    raw.env_http_headers !== undefined ||
    raw.bearer_token_env_var !== undefined
  )
    return error("stdio server 不支持 headers");
  if (raw.oauth !== undefined) return error("stdio server 不支持 oauth");
  if (raw.auth !== undefined) return error("stdio server 不支持 auth");
  if (typeof raw.command !== "string" || !raw.command.trim())
    return error("command 必须是非空字符串");
  const command = raw.command.trim();
  if (/[\0\r\n]/.test(command)) return error("command 不能包含换行或控制字符");
  config.command = command;

  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== "string"))
      return error("args 必须是字符串数组");
    config.args = [...raw.args];
  }
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string" || !raw.cwd.trim()) return error("cwd 必须是非空字符串");
    config.cwd = raw.cwd.trim();
  }

  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    const result = readStringRecord(raw.env, "env");
    if (!result.ok) return result;
    env = result.value;
  }
  if (raw.env_vars !== undefined) {
    if (
      !Array.isArray(raw.env_vars) ||
      raw.env_vars.some((item) => typeof item !== "string" || !item.trim())
    )
      return error("env_vars 必须是字符串数组");
    env ??= {};
    for (const name of raw.env_vars as string[]) {
      const key = name.trim();
      env[key] ??= `\${${key}}`;
    }
  }
  if (env && Object.keys(env).length > 0) config.env = env;
  return { ok: true };
}

function normalizeHttp(
  raw: Record<string, unknown>,
  config: McpServerConfig,
): { ok: true } | { ok: false; message: string } {
  if (raw.args !== undefined) return error("HTTP server 不支持 args");
  if (raw.env !== undefined || raw.env_vars !== undefined) return error("HTTP server 不支持 env");
  if (raw.cwd !== undefined) return error("HTTP server 不支持 cwd");
  if (typeof raw.url !== "string" || !raw.url.trim()) return error("url 必须是非空字符串");
  const url = raw.url.trim();
  if (!/^https?:\/\/\S+$/.test(url)) return error("url 必须是 http:// 或 https:// 地址");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return error("url 必须是 http:// 或 https:// 地址");
  } catch {
    return error("url 必须是合法的 http:// 或 https:// 地址");
  }
  config.url = url;

  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    const result = readStringRecord(raw.headers, "headers");
    if (!result.ok) return result;
    headers = result.value;
  }
  if (raw.http_headers !== undefined) {
    if (headers !== undefined) return error("不能同时配置 headers 和 http_headers");
    const result = readStringRecord(raw.http_headers, "http_headers");
    if (!result.ok) return result;
    headers = result.value;
  }
  if (raw.env_http_headers !== undefined) {
    const result = readStringRecord(raw.env_http_headers, "env_http_headers");
    if (!result.ok) return result;
    headers ??= {};
    for (const [key, envName] of Object.entries(result.value)) {
      if (!envName.trim()) return error(`env_http_headers.${key} 必须是非空字符串`);
      if (!hasHeader(headers, key)) headers[key] = `\${${envName.trim()}}`;
    }
  }
  if (raw.bearer_token_env_var !== undefined) {
    if (typeof raw.bearer_token_env_var !== "string" || !raw.bearer_token_env_var.trim())
      return error("bearer_token_env_var 必须是非空字符串");
    headers ??= {};
    if (!hasHeader(headers, "Authorization"))
      headers.Authorization = `Bearer \${${raw.bearer_token_env_var.trim()}}`;
  }
  if (headers && Object.keys(headers).length > 0) config.headers = headers;

  if (raw.oauth !== undefined) {
    const result = normalizeOAuth(raw.oauth);
    if (!result.ok) return result;
    config.oauth = result.value;
  }
  if (raw.auth !== undefined) {
    if (!isRecord(raw.auth)) return error("auth 必须是对象");
    const keys = Object.keys(raw.auth);
    if (keys.length !== 1 || keys[0] !== "provider") return error("auth 只支持 provider 字段");
    if (typeof raw.auth.provider !== "string" || !raw.auth.provider.trim())
      return error("auth.provider 必须是非空字符串");
    config.auth = { provider: raw.auth.provider.trim() };
  }
  return { ok: true };
}

export function normalizeMcpServerEntry(raw: unknown): ServerNormalizeResult {
  if (!isRecord(raw)) return error("MCP server 配置必须是 JSON 对象");

  let declaredTransport: "stdio" | "http" | undefined;
  if (raw.type !== undefined) {
    if (raw.type === "stdio") declaredTransport = "stdio";
    else if (raw.type === "http" || raw.type === "streamable-http") declaredTransport = "http";
    else if (raw.type === "sse")
      return error("不支持 SSE transport，只支持 stdio 与 streamable HTTP");
    else return error("type 只能是 stdio、http 或 streamable-http");
  }

  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasCommand && hasUrl) return error("不能同时配置 command 和 url");
  const transport = declaredTransport ?? (hasCommand ? "stdio" : hasUrl ? "http" : undefined);
  if (!transport) return error("缺少 command 或 url");
  if (declaredTransport === "stdio" && hasUrl) return error("type 为 stdio 时不能配置 url");
  if (declaredTransport === "http" && hasCommand) return error("type 为 http 时不能配置 command");

  const config: McpServerConfig = {};
  const common = normalizeCommon(raw, config);
  if (!common.ok) return common;
  const transportResult =
    transport === "stdio" ? normalizeStdio(raw, config) : normalizeHttp(raw, config);
  if (!transportResult.ok) return transportResult;
  return { ok: true, config };
}

function formatJsonSyntaxError(text: string, caught: unknown): string {
  const message = caught instanceof Error ? caught.message : "";
  const positionMatch = /position (\d+)/i.exec(message);
  if (positionMatch) {
    const position = Math.min(Number(positionMatch[1]), text.length);
    const before = text.slice(0, position);
    const lines = before.split("\n");
    const line = lines.length;
    const column = lines[lines.length - 1].length + 1;
    return `JSON 语法错误，第 ${line} 行第 ${column} 列`;
  }
  return "JSON 语法错误，请检查引号、逗号和括号";
}

function shortName(name: string): string {
  return name.length <= 60 ? name : `${name.slice(0, 57)}…`;
}

export function parseMcpImportJson(text: string): McpImportParseResult {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { ok: false, message: "请粘贴 MCP JSON 配置" };
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (caught) {
    return { ok: false, message: formatJsonSyntaxError(trimmed, caught) };
  }
  if (!isRecord(raw)) return { ok: false, message: "JSON 顶层必须是对象" };

  const hasMcpServers = hasOwn(raw, "mcpServers");
  const hasCodexServers = hasOwn(raw, "mcp_servers");
  if (hasMcpServers && hasCodexServers)
    return { ok: false, message: "不能同时包含 mcpServers 和 mcp_servers" };

  if (hasMcpServers || hasCodexServers) {
    const wrapperKey = hasMcpServers ? "mcpServers" : "mcp_servers";
    const wrapper = raw[wrapperKey];
    if (!isRecord(wrapper)) return { ok: false, message: `${wrapperKey} 必须是对象` };
    const entries = Object.entries(wrapper);
    if (entries.length === 0) return { ok: false, message: "配置中至少需要一个 MCP server" };
    const servers: McpImportServer[] = [];
    const namespaces = new Map<string, string>();
    for (const [name, value] of entries) {
      if (!MCP_SERVER_NAME_PATTERN.test(name) || name.length > 240)
        return {
          ok: false,
          message: `server 名称 "${shortName(name)}" 不合法，只能包含字母、数字、下划线和连字符`,
        };
      const normalized = normalizeMcpServerEntry(value);
      if (!normalized.ok) return { ok: false, message: `server "${name}"：${normalized.message}` };
      const namespace = name.replaceAll("-", "_");
      const conflict = namespaces.get(namespace);
      if (conflict)
        return {
          ok: false,
          message: `server "${name}" 与 "${conflict}" 名称冲突（- 和 _ 视为相同）`,
        };
      namespaces.set(namespace, name);
      servers.push({ name, config: normalized.config });
    }
    return { ok: true, kind: "wrapper", servers };
  }

  const normalized = normalizeMcpServerEntry(raw);
  if (!normalized.ok) return normalized;
  return { ok: true, kind: "single", config: normalized.config };
}

function sanitizeUrl(raw: string): { url: string; hidden: boolean } {
  try {
    const url = new URL(raw);
    let hidden = false;
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      hidden = true;
    }
    if (url.hash) {
      url.hash = "";
      hidden = true;
    }
    const keys = new Set(url.searchParams.keys());
    for (const key of keys) {
      if (!SENSITIVE_NAME_PATTERN.test(key)) continue;
      if (url.searchParams.getAll(key).some((value) => value.length > 0)) hidden = true;
      url.searchParams.delete(key);
      url.searchParams.append(key, "");
    }
    return { url: url.toString(), hidden };
  } catch {
    return { url: raw, hidden: false };
  }
}

function sanitizeTextUrls(text: string): { text: string; hidden: boolean } {
  let hidden = false;
  const result = text.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
    const sanitized = sanitizeUrl(url);
    if (sanitized.hidden) hidden = true;
    return sanitized.url;
  });
  return { text: result, hidden };
}

function sanitizeArgs(args: string[]): { args: string[]; masked: boolean } {
  let masked = false;
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const original = args[index];
    if (SENSITIVE_HEADER_PATTERN.test(original) || TOKEN_VALUE_PATTERN.test(original)) {
      result.push(SECRET_PLACEHOLDER);
      masked = true;
      continue;
    }
    const urlSanitized = sanitizeTextUrls(original);
    if (urlSanitized.hidden) masked = true;
    const arg = urlSanitized.text;

    const assignment = /^(--?[^=]+)=([\s\S]*)$/.exec(arg);
    if (assignment) {
      const flag = assignment[1];
      const flagValue = assignment[2];
      if (SENSITIVE_FLAG_PATTERN.test(flag)) {
        result.push(`${flag}=${SECRET_PLACEHOLDER}`);
        masked = true;
        continue;
      }
      if (/^--?(?:env|environment|e)$/i.test(flag)) {
        const inner = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(flagValue);
        if (inner && SENSITIVE_NAME_PATTERN.test(inner[1])) {
          result.push(`${flag}=${inner[1]}=${SECRET_PLACEHOLDER}`);
          masked = true;
          continue;
        }
      }
      const envAssignment = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(arg);
      if (envAssignment && SENSITIVE_NAME_PATTERN.test(envAssignment[1])) {
        result.push(`${envAssignment[1]}=${SECRET_PLACEHOLDER}`);
        masked = true;
        continue;
      }
      result.push(arg);
      continue;
    }

    const envAssignment = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(arg);
    if (envAssignment && SENSITIVE_NAME_PATTERN.test(envAssignment[1])) {
      result.push(`${envAssignment[1]}=${SECRET_PLACEHOLDER}`);
      masked = true;
      continue;
    }

    if (/^--?[A-Za-z0-9_-]+$/.test(arg) && SENSITIVE_FLAG_PATTERN.test(arg)) {
      result.push(arg);
      if (index + 1 < args.length && !args[index + 1].startsWith("-")) {
        result.push(SECRET_PLACEHOLDER);
        masked = true;
        index++;
      }
      continue;
    }

    result.push(arg);
  }
  return { args: result, masked };
}

export function maskMcpServerConfig(name: string, config: McpServerConfig): ProjectMcpServer {
  const server: ProjectMcpServer = {
    name,
    transport: config.url !== undefined ? "http" : "stdio",
    enabled: config.enabled !== false,
    ...(config.description ? { description: config.description } : {}),
  };
  if (config.url !== undefined) {
    const sanitized = sanitizeUrl(config.url);
    server.url = sanitized.url;
    if (sanitized.hidden) server.urlSecret = true;
    if (config.headers && Object.keys(config.headers).length > 0) {
      server.headers = Object.keys(config.headers).map((key) => ({ key, secret: true }));
    }
    if (config.oauth) {
      server.oauth = {
        ...(config.oauth.clientId ? { clientId: config.oauth.clientId } : {}),
        ...(config.oauth.callbackPort ? { callbackPort: config.oauth.callbackPort } : {}),
        ...(config.oauth.callbackUrl ? { callbackUrl: config.oauth.callbackUrl } : {}),
        ...(config.oauth.scope ? { scope: config.oauth.scope } : {}),
        ...(config.oauth.clientName ? { clientName: config.oauth.clientName } : {}),
        ...(config.oauth.clientRegistration
          ? { clientRegistration: config.oauth.clientRegistration }
          : {}),
        ...(config.oauth.authServerMetadataUrl
          ? { authServerMetadataUrl: config.oauth.authServerMetadataUrl }
          : {}),
        hasClientSecret: Boolean(config.oauth.clientSecret),
      };
    }
    if (config.auth?.provider) server.authProvider = config.auth.provider;
  } else if (config.command !== undefined) {
    server.command = config.command;
    if (config.args !== undefined) {
      const sanitized = sanitizeArgs(config.args);
      server.args = sanitized.args;
      if (sanitized.masked) server.argsMasked = true;
    }
    if (config.env && Object.keys(config.env).length > 0) {
      server.env = Object.keys(config.env).map((key) => ({ key, secret: true }));
    }
    if (config.cwd) server.cwd = config.cwd;
  }
  return server;
}

export function mcpServerNamespace(name: string): string {
  return name.replaceAll("-", "_");
}
