import { z } from "zod";
import { PINNED_CONTAINER_IMAGE, PINNED_CONTAINER_IMAGE_MESSAGE } from "./container-image";
import { environmentKindSchema } from "./environment";
import { appIdPattern, ID_PREFIXES } from "./ids";

const gitRemote = z.url();
const defaultBranch = z.string().trim().min(1, "分支不能为空").max(200);
const workDirectory = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes(":") &&
      !value.includes("\0") &&
      !value.startsWith("~") &&
      !value.split("/").includes(".."),
    "工作目录必须是相对路径，不能包含 ..、反斜杠、冒号或用户目录缩写",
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
  gitRemote: gitRemote.nullable().optional(),
  defaultBranch: defaultBranch.optional(),
  workDirectory: workDirectory.nullable().optional(),
  environmentKind: environmentKindSchema.optional(),
  containerImage: containerImage,
});
export type UpdateProjectProfileInput = z.infer<typeof updateProjectProfileInput>;

export const projectProfileSchema = z.object({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  gitRemote: gitRemote.optional(),
  defaultBranch,
  workDirectory: workDirectory.optional(),
  environmentKind: environmentKindSchema,
  containerImage: z.string().optional(),
  updatedAt: z.iso.datetime(),
});
export type ProjectProfile = z.infer<typeof projectProfileSchema>;
