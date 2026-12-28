import { z } from "zod";
import { projectIdInput } from "./project";

/** 宿主 Pi 支持的完整 thinking 档位；顺序与 Pi 的展示顺序一致。 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const thinkingLevelSchema = z.enum(THINKING_LEVELS);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;

export const agentModelOptionSchema = z.object({
  value: z.string().min(1),
  efforts: z.array(thinkingLevelSchema),
});
export type AgentModelOption = z.infer<typeof agentModelOptionSchema>;

export const agentModelCatalogStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), models: z.array(agentModelOptionSchema) }),
  z.object({ state: z.literal("unavailable") }),
]);
export type AgentModelCatalogState = z.infer<typeof agentModelCatalogStateSchema>;

export const agentModelCatalogInput = z.object({
  projectId: projectIdInput.shape.projectId.optional(),
});
export type AgentModelCatalogInput = z.input<typeof agentModelCatalogInput>;

export const testAgentModelInput = z.object({
  model: z.string().trim().min(1, "模型不能为空").max(200, "模型最多 200 字"),
  projectId: projectIdInput.shape.projectId.optional(),
});
export type TestAgentModelInput = z.input<typeof testAgentModelInput>;

export const agentModelTestOutcomeSchema = z.object({
  available: z.boolean(),
});
export type AgentModelTestOutcome = z.infer<typeof agentModelTestOutcomeSchema>;
