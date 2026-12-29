import { z } from "zod";
import { PINNED_CONTAINER_IMAGE, PINNED_CONTAINER_IMAGE_MESSAGE } from "./container-image";
import { environmentKindSchema } from "./environment";
import { appIdPattern, ID_PREFIXES } from "./ids";

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32);
}

const sshRemote = /^[a-zA-Z0-9._-]+@(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):\S+$/;
export const gitRemoteInput = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => {
    if (hasControlCharacter(value)) return false;
    if (sshRemote.test(value)) return true;
    if (!/^(https?|ssh|git):\/\//i.test(value) || /\s/.test(value)) return false;
    return z.url().safeParse(value).success;
  }, "请输入有效的 Git URL。");
const gitRemote = z.union([gitRemoteInput, z.url({ protocol: /^file$/ })]);
export const projectSourceInput = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => !hasControlCharacter(value), "项目来源包含无效字符。");
export type ProjectSourcePreview =
  | { kind: "remote"; url: string }
  | { kind: "directory"; path: string | undefined }
  | { kind: "needs_init"; path: string }
  | { kind: "needs_remote" };

const defaultBranch = z.string().trim().min(1, "分支不能为空").max(200);
const workDirectory = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(
    (value) =>
      !hasControlCharacter(value) &&
      !value.includes("\\") &&
      !value.includes(":") &&
      !value.startsWith("~") &&
      !value.split("/").includes(".."),
    "工作目录必须是宿主机绝对路径或相对 Sprout 仓库根目录的路径，不能包含 ..、反斜杠、冒号或用户目录缩写",
  );
const containerImage = z
  .string()
  .trim()
  .max(500)
  .refine((value) => value.length === 0 || PINNED_CONTAINER_IMAGE.test(value), {
    message: PINNED_CONTAINER_IMAGE_MESSAGE,
  })
  .nullable()
  .optional();

export const updateProjectProfileInput = z.object({
  source: projectSourceInput.optional(),
  initializeGit: z.boolean().optional(),
  gitRemote: gitRemote.nullable().optional(),
  defaultBranch: defaultBranch.optional(),
  workDirectory: workDirectory.nullable().optional(),
  environmentKind: environmentKindSchema.optional(),
  containerImage: containerImage,
  browserEnabled: z.boolean().optional(),
});
export type UpdateProjectProfileInput = z.infer<typeof updateProjectProfileInput>;

export const projectProfileSchema = z.object({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  gitRemote: gitRemote.optional(),
  defaultBranch,
  workDirectory: workDirectory.optional(),
  globalSkillsEnabled: z.boolean(),
  browserEnabled: z.boolean().optional(),
  environmentKind: environmentKindSchema,
  containerImage: z.string().optional(),
  updatedAt: z.iso.datetime(),
});
export type ProjectProfile = z.infer<typeof projectProfileSchema>;
