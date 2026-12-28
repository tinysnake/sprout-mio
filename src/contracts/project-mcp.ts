import { z } from "zod";
import { appIdPattern, ID_PREFIXES } from "./ids";

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export const projectMcpServerNameSchema = z
  .string()
  .trim()
  .min(1, "请填写 MCP 名称")
  .max(240, "MCP 名称最多 240 字")
  .regex(MCP_SERVER_NAME_PATTERN, "MCP 名称只能包含字母、数字、下划线和连字符");

const projectMcpProjectIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.project));

const secretEntrySchema = z.strictObject({
  key: z.string(),
  secret: z.literal(true),
});

const maskedOAuthSchema = z.strictObject({
  clientId: z.string().optional(),
  callbackPort: z.number().int().optional(),
  callbackUrl: z.string().optional(),
  scope: z.string().optional(),
  clientName: z.string().optional(),
  clientRegistration: z.enum(["auto", "dcr", "cimd"]).optional(),
  authServerMetadataUrl: z.string().optional(),
  hasClientSecret: z.boolean(),
});

export const projectMcpServerSchema = z.strictObject({
  name: z.string(),
  transport: z.enum(["stdio", "http"]),
  description: z.string().optional(),
  enabled: z.boolean(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  argsMasked: z.boolean().optional(),
  cwd: z.string().optional(),
  env: z.array(secretEntrySchema).optional(),
  url: z.string().optional(),
  urlSecret: z.boolean().optional(),
  headers: z.array(secretEntrySchema).optional(),
  oauth: maskedOAuthSchema.optional(),
  authProvider: z.string().optional(),
});
export type ProjectMcpServer = z.infer<typeof projectMcpServerSchema>;

export const projectMcpServerListSchema = z.strictObject({
  projectId: projectMcpProjectIdSchema,
  servers: z.array(projectMcpServerSchema),
});
export type ProjectMcpServerList = z.infer<typeof projectMcpServerListSchema>;

export const listProjectMcpServersInput = z.strictObject({
  projectId: projectMcpProjectIdSchema,
});
export type ListProjectMcpServersInput = z.infer<typeof listProjectMcpServersInput>;

export const saveProjectMcpServersInput = z.strictObject({
  projectId: projectMcpProjectIdSchema,
  json: z
    .string()
    .min(1, "请粘贴 MCP JSON 配置")
    .max(256 * 1024, "MCP JSON 最多 256KB"),
  /** 只有粘贴单个 server 对象时才需要，用来补全缺少的 server 名称。 */
  name: projectMcpServerNameSchema.optional(),
});
export type SaveProjectMcpServersInput = z.input<typeof saveProjectMcpServersInput>;
export type SaveProjectMcpServersData = z.output<typeof saveProjectMcpServersInput>;

export const setProjectMcpServerEnabledInput = z.strictObject({
  projectId: projectMcpProjectIdSchema,
  name: projectMcpServerNameSchema,
  enabled: z.boolean(),
});
export type SetProjectMcpServerEnabledInput = z.input<typeof setProjectMcpServerEnabledInput>;
export type SetProjectMcpServerEnabledData = z.output<typeof setProjectMcpServerEnabledInput>;

export const removeProjectMcpServerInput = z.strictObject({
  projectId: projectMcpProjectIdSchema,
  name: projectMcpServerNameSchema,
});
export type RemoveProjectMcpServerInput = z.input<typeof removeProjectMcpServerInput>;
export type RemoveProjectMcpServerData = z.output<typeof removeProjectMcpServerInput>;
