import { z } from "zod";

export const assistantActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("panel"), chatId: z.string() }),
  z.strictObject({
    action: z.literal("reject_watch"),
    chatId: z.string(),
    eventId: z.string().min(1),
  }),
  z.strictObject({
    action: z.enum(["confirm", "revoke"]),
    chatId: z.string(),
    proposalId: z.string(),
  }),
  z.strictObject({
    action: z.literal("watch"),
    chatId: z.string(),
    targetProjectId: z.string(),
    targetChatId: z.string(),
    active: z.boolean(),
    eventId: z.string().min(1).optional(),
    intervalSeconds: z.number().int().min(60).max(86400).optional(),
  }),
  z.strictObject({
    action: z.literal("interval"),
    chatId: z.string(),
    intervalSeconds: z.number().int().min(60).max(86400),
  }),
]);
export type AssistantActionInput = z.infer<typeof assistantActionSchema>;
