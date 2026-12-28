import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  MCP_SERVER_NAME_PATTERN,
  projectMcpServerNameSchema,
  type ListProjectMcpServersInput,
  type ProjectMcpServerList,
  type RemoveProjectMcpServerData,
  type SaveProjectMcpServersData,
  type SetProjectMcpServerEnabledData,
} from "../contracts/project-mcp";
import { projectMcpConfigPath } from "../lib/pi-instance-path";
import {
  maskMcpServerConfig,
  mcpServerNamespace,
  normalizeMcpServerEntry,
  parseMcpImportJson,
  type McpImportServer,
  type McpServerConfig,
} from "../lib/project-mcp-config";
import type { ProjectContext } from "./access";
import { publishProjectChange } from "./change-feed";
import { getProjectProfile } from "./project-config";

export class ProjectMcpError extends Error {
  constructor(
    readonly code: "validation_failed" | "not_found" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "ProjectMcpError";
  }
}

type StoredMcpConfig = {
  top: Record<string, unknown>;
  servers: Record<string, McpServerConfig>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStoredConfig(projectId: string): StoredMcpConfig {
  const path = projectMcpConfigPath(projectId);
  if (!existsSync(path)) return { top: {}, servers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new ProjectMcpError(
      "internal",
      "当前 Project 的 MCP 配置文件无法解析，请先修复 mcp.json。",
    );
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    throw new ProjectMcpError(
      "internal",
      "当前 Project 的 MCP 配置格式不正确，mcp.json 需要包含 mcpServers 对象。",
    );
  }
  const servers: Record<string, McpServerConfig> = {};
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (!MCP_SERVER_NAME_PATTERN.test(name) || name.length > 240) {
      throw new ProjectMcpError(
        "internal",
        `当前 mcp.json 中的 server 名称 "${name.slice(0, 60)}" 不合法。`,
      );
    }
    const normalized = normalizeMcpServerEntry(value);
    if (!normalized.ok) {
      throw new ProjectMcpError(
        "internal",
        `当前 mcp.json 中的 server "${name}" 配置无效：${normalized.message}。`,
      );
    }
    servers[name] = normalized.config;
  }
  return { top: parsed, servers };
}

function writeStoredConfig(
  projectId: string,
  top: Record<string, unknown>,
  servers: Record<string, McpServerConfig>,
): void {
  const path = projectMcpConfigPath(projectId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify({ ...top, mcpServers: servers }, null, 2)}\n`;
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function listFromStored(
  projectId: string,
  servers: Record<string, McpServerConfig>,
): ProjectMcpServerList {
  return {
    projectId,
    servers: Object.entries(servers).map(([name, config]) => maskMcpServerConfig(name, config)),
  };
}

function assertNoNamespaceConflict(servers: Record<string, McpServerConfig>): void {
  const seen = new Map<string, string>();
  for (const name of Object.keys(servers)) {
    const namespace = mcpServerNamespace(name);
    const other = seen.get(namespace);
    if (other !== undefined && other !== name) {
      throw new ProjectMcpError(
        "validation_failed",
        `server "${name}" 与 "${other}" 名称冲突（- 和 _ 视为相同）。`,
      );
    }
    seen.set(namespace, name);
  }
}

export function listProjectMcpServers(
  input: ListProjectMcpServersInput,
  ctx: ProjectContext,
): ProjectMcpServerList {
  getProjectProfile(input.projectId, ctx);
  const stored = readStoredConfig(input.projectId);
  return listFromStored(input.projectId, stored.servers);
}

export function saveProjectMcpServers(
  input: SaveProjectMcpServersData,
  ctx: ProjectContext,
): ProjectMcpServerList {
  getProjectProfile(input.projectId, ctx);
  const parsed = parseMcpImportJson(input.json);
  if (!parsed.ok) throw new ProjectMcpError("validation_failed", parsed.message);

  let imported: McpImportServer[];
  if (parsed.kind === "single") {
    if (!input.name) {
      throw new ProjectMcpError(
        "validation_failed",
        "单个 MCP 配置需要在预览标题中填写名称后再保存。",
      );
    }
    const nameResult = projectMcpServerNameSchema.safeParse(input.name);
    if (!nameResult.success) {
      throw new ProjectMcpError(
        "validation_failed",
        nameResult.error.issues[0]?.message ?? "MCP 名称不合法。",
      );
    }
    imported = [{ name: nameResult.data, config: parsed.config }];
  } else {
    imported = parsed.servers;
  }

  const stored = readStoredConfig(input.projectId);
  const merged: Record<string, McpServerConfig> = { ...stored.servers };
  for (const server of imported) merged[server.name] = server.config;
  assertNoNamespaceConflict(merged);
  writeStoredConfig(input.projectId, stored.top, merged);
  publishProjectChange(input.projectId);
  return listFromStored(input.projectId, merged);
}

export function setProjectMcpServerEnabled(
  input: SetProjectMcpServerEnabledData,
  ctx: ProjectContext,
): ProjectMcpServerList {
  getProjectProfile(input.projectId, ctx);
  const stored = readStoredConfig(input.projectId);
  const current = stored.servers[input.name];
  if (!current) throw new ProjectMcpError("not_found", "该 MCP server 不存在。");
  const next: McpServerConfig = { ...current };
  if (input.enabled) delete next.enabled;
  else next.enabled = false;
  const servers = { ...stored.servers, [input.name]: next };
  writeStoredConfig(input.projectId, stored.top, servers);
  publishProjectChange(input.projectId);
  return listFromStored(input.projectId, servers);
}

export function removeProjectMcpServer(
  input: RemoveProjectMcpServerData,
  ctx: ProjectContext,
): ProjectMcpServerList {
  getProjectProfile(input.projectId, ctx);
  const stored = readStoredConfig(input.projectId);
  if (!stored.servers[input.name]) throw new ProjectMcpError("not_found", "该 MCP server 不存在。");
  const servers = { ...stored.servers };
  delete servers[input.name];
  writeStoredConfig(input.projectId, stored.top, servers);
  publishProjectChange(input.projectId);
  return listFromStored(input.projectId, servers);
}
