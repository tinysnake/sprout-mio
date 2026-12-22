import { z } from "zod";

/** 审批列表模式进 URL，这样直接链接、刷新、返回与前进都落在同一份上下文。 */
export const approvalSearchSchema = z.object({
  view: z.enum(["current", "history"]).optional().catch(undefined),
});
export type ApprovalSearch = z.infer<typeof approvalSearchSchema>;
