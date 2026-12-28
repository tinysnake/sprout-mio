import { z } from "zod";
import { appIdPattern, ID_PREFIXES } from "./ids";

const projectIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.project));

function hasControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32);
}

export const projectSkillsDirectorySchema = z.string().min(1);

export const projectSkillSchema = z.strictObject({
  name: z.string().min(1).max(64),
  description: z.string(),
  source: z.enum(["project", "workspace", "global"]),
  overridesGlobal: z.boolean(),
});
export type ProjectSkill = z.infer<typeof projectSkillSchema>;

export const projectSkillsListSchema = z.strictObject({
  projectId: projectIdSchema,
  globalSkillsEnabled: z.boolean(),
  skillsDirectory: projectSkillsDirectorySchema,
  skills: z.array(projectSkillSchema),
  revision: z.string(),
  diagnostics: z.array(z.string()),
});
export type ProjectSkillsList = z.infer<typeof projectSkillsListSchema>;

export const listProjectSkillsInput = z.strictObject({
  projectId: projectIdSchema,
  refresh: z.boolean().optional(),
});
export type ListProjectSkillsData = z.output<typeof listProjectSkillsInput>;

export const setProjectGlobalSkillsInput = z.strictObject({
  projectId: projectIdSchema,
  enabled: z.boolean(),
});
export type SetProjectGlobalSkillsInput = z.input<typeof setProjectGlobalSkillsInput>;
export type SetProjectGlobalSkillsData = z.output<typeof setProjectGlobalSkillsInput>;

export const archiveBase64Schema = z
  .string()
  .min(1, "请选择 ZIP 文件")
  .max(5_600_000, "压缩包过大（最多 4MB）")
  .refine(
    (value) => /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0,
    "ZIP 文件编码无效",
  );

export const inspectProjectSkillsZipInput = z.strictObject({
  projectId: projectIdSchema,
  archiveBase64: archiveBase64Schema,
});
export type InspectProjectSkillsZipData = z.output<typeof inspectProjectSkillsZipInput>;

export const installProjectSkillsZipInput = inspectProjectSkillsZipInput;
export type InstallProjectSkillsZipData = InspectProjectSkillsZipData;

export const projectSkillArchiveSkillSchema = z.strictObject({
  name: z.string().min(1).max(64),
  description: z.string(),
});
export type ProjectSkillArchiveSkill = z.infer<typeof projectSkillArchiveSkillSchema>;

export const projectSkillArchiveInspectionSchema = z.strictObject({
  valid: z.boolean(),
  skills: z.array(projectSkillArchiveSkillSchema),
  error: z.string().optional(),
});
export type ProjectSkillArchiveInspection = z.infer<typeof projectSkillArchiveInspectionSchema>;

export const npxSkillsSourceSchema = z
  .string()
  .trim()
  .min(1, "请填写技能来源")
  .max(500, "技能来源最多 500 字")
  .refine(
    (value) => !hasControlCharacter(value) && !/\s/.test(value) && !value.startsWith("-"),
    "技能来源不能包含空白或控制字符，也不能以 - 开头",
  );

export const installProjectSkillsNpxInput = z.strictObject({
  projectId: projectIdSchema,
  source: npxSkillsSourceSchema,
});
export type InstallProjectSkillsNpxInput = z.input<typeof installProjectSkillsNpxInput>;
export type InstallProjectSkillsNpxData = z.output<typeof installProjectSkillsNpxInput>;

export const projectSkillInstallResultSchema = z.strictObject({
  installed: z.array(z.string()),
  list: projectSkillsListSchema,
});
export type ProjectSkillInstallResult = z.infer<typeof projectSkillInstallResultSchema>;
