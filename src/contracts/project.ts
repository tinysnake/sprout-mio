import { z } from "zod";
import type { AppResult } from "./result";
import { appIdPattern, ID_PREFIXES } from "./ids";

export const projectKindSchema = z.enum(["coding", "work", "custom"]);
export type ProjectKind = z.infer<typeof projectKindSchema>;

const projectIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.project));

/** 边界校验拒绝空白名称与超长文本，description 可以省略，错误消息直接展示在输入旁。 */
export const createProjectInput = z.object({
  name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 字"),
  description: z.string().max(500, "描述最多 500 字").optional(),
  kind: projectKindSchema.default("coding"),
  agentPrompt: z.string().max(2000, "项目提示词最多 2000 字").nullable().optional(),
});
/** 由边界 schema 推导，输入规则与消费者的字段形状保持一致。 */
export type CreateProjectInput = z.input<typeof createProjectInput>;

/** 改名与改描述，两者都可单独提交；空对象在边界被拒，避免无意义的事务。 */
export const updateProjectInput = z
  .object({
    name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 字").optional(),
    description: z.string().max(500, "描述最多 500 字").nullable().optional(),
    kind: projectKindSchema.optional(),
    agentPrompt: z.string().max(2000, "项目提示词最多 2000 字").nullable().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "至少提交一个字段",
  });
export type UpdateProjectInput = z.infer<typeof updateProjectInput>;

/** Project 的 ID 和 ISO 时间在边界解析，缺失字段或非法日期不能通过。 */
export const projectSchema = createProjectInput.extend({
  id: projectIdSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** 当前 Project Lead（Agent Profile id）；null 仅表示 Project 尚无合格成员、等待首位普通 worker Agent。 */
  leadProfileId: z.string().nullable(),
});
/** 字段形状由 schema 推导，文本与日期约束在解析时保证。 */
export type Project = z.infer<typeof projectSchema>;

/** 字段级校验错误：键为输入字段名，值为可直接展示的消息。 */
export type FieldErrors = Record<string, string>;
/** Project 边界结果：AppResult 加可选的字段级错误，失败时供表单显示在输入旁。 */
export type ProjectResult<T> = AppResult<T> & { fieldErrors?: FieldErrors };

/** 详情页与查询从 URL 取 id，使用完整 Project 相同的 ID 格式。 */
export const projectIdInput = z.object({ projectId: projectIdSchema });

/** 在有效普通成员之间改任 Project Lead；不能清空/null。只有 Project 的 Human 可调用。 */
export const setProjectLeadInput = z.object({
  projectId: projectIdSchema,
  leadProfileId: z.string().min(1),
});
export type SetProjectLeadInput = z.infer<typeof setProjectLeadInput>;

export { fieldErrorsFrom } from "./field-errors";
