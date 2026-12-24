import { z } from "zod";
import { appIdPattern, ID_PREFIXES } from "./ids";
import { environmentKindSchema, type EnvironmentKind } from "./environment";

export const PROJECT_EXTENSION_STATUSES = ["installing", "installed", "failed"] as const;
export type ProjectExtensionStatus = (typeof PROJECT_EXTENSION_STATUSES)[number];

export const PROJECT_EXTENSION_SOURCE_KINDS = ["package", "local"] as const;
export type ProjectExtensionSourceKind = (typeof PROJECT_EXTENSION_SOURCE_KINDS)[number];

export const projectExtensionIdSchema = z
  .string()
  .regex(appIdPattern(ID_PREFIXES.projectExtension));
export const projectExtensionProjectIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.project));

export function classifyProjectExtensionSource(source: string): ProjectExtensionSourceKind {
  const trimmed = source.trim();
  return /^(?:npm:|git:|https?:\/\/|ssh:\/\/)/.test(trimmed) ? "package" : "local";
}

export function projectExtensionEnvironmentLabel(kind: EnvironmentKind): string {
  switch (kind) {
    case "remote_machine":
      return "远程 Machine";
    case "container":
      return "容器";
    case "localmachine":
      return "本机";
    case "worktree":
      return "Worktree";
  }
}

/**
 * Local paths are resolved on the host running this installation. They are never copied into a
 * Project's container or Machine environment, so the warning must appear before starting install.
 */
export function projectExtensionPortabilityWarning(
  source: string,
  environmentKind: EnvironmentKind,
): string | undefined {
  if (classifyProjectExtensionSource(source) !== "local") return undefined;
  if (environmentKind === "container" || environmentKind === "remote_machine") {
    const target = projectExtensionEnvironmentLabel(environmentKind);
    return `当前 Project 配置为${target}。本地路径扩展只会安装到当前宿主，不会复制到${target}，在该环境中不可用。请确认是否仍要安装到当前宿主。`;
  }
  return "这是本地路径扩展，只会安装到当前宿主，不会复制到容器或远程 Machine。切换到这些环境后扩展不可用。请确认是否仍要安装到当前宿主。";
}

export const PROJECT_EXTENSION_LEASE_WARNING =
  "扩展会在 Agent 未持有租约时加载。不要安装提供本地文件读写、命令执行或其他绕过 Sprout 租约权限的扩展。";

const extensionSourceSchema = z
  .string()
  .trim()
  .min(1, "请输入扩展来源")
  .max(2000, "扩展来源最多 2000 字")
  .refine((value) => {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 32 || code === 127) return false;
    }
    return true;
  }, "扩展来源不能包含控制字符")
  .refine((value) => !value.startsWith("-"), "扩展来源不能以 - 开头");

export const projectExtensionSchema = z.strictObject({
  id: projectExtensionIdSchema,
  projectId: projectExtensionProjectIdSchema,
  source: z.string(),
  sourceKind: z.enum(PROJECT_EXTENSION_SOURCE_KINDS),
  status: z.enum(PROJECT_EXTENSION_STATUSES),
  message: z.string(),
  output: z.string(),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
});
export type ProjectExtension = z.infer<typeof projectExtensionSchema>;

export const projectExtensionListSchema = z.strictObject({
  projectId: projectExtensionProjectIdSchema,
  environmentKind: environmentKindSchema,
  items: z.array(projectExtensionSchema),
});
export type ProjectExtensionList = z.infer<typeof projectExtensionListSchema>;

export const listProjectExtensionsInput = z.strictObject({
  projectId: projectExtensionProjectIdSchema,
  transientJobIds: z.array(projectExtensionIdSchema).max(50).optional(),
});
export type ListProjectExtensionsInput = z.infer<typeof listProjectExtensionsInput>;

export const addProjectExtensionInput = z.strictObject({
  projectId: projectExtensionProjectIdSchema,
  source: extensionSourceSchema,
  /** The UI must show the local-source warning and obtain an explicit choice before setting this. */
  confirmedLocalExtension: z.boolean().optional(),
});
export type AddProjectExtensionInput = z.input<typeof addProjectExtensionInput>;
export type AddProjectExtensionData = z.output<typeof addProjectExtensionInput>;

export const removeProjectExtensionInput = z.strictObject({
  projectId: projectExtensionProjectIdSchema,
  id: projectExtensionIdSchema,
});
export type RemoveProjectExtensionInput = z.input<typeof removeProjectExtensionInput>;
export type RemoveProjectExtensionData = z.output<typeof removeProjectExtensionInput>;

export type ListProjectExtensionsData = z.output<typeof listProjectExtensionsInput>;

export const projectExtensionInputs = {
  list: listProjectExtensionsInput,
  add: addProjectExtensionInput,
  remove: removeProjectExtensionInput,
} as const;
