import { z } from "zod";
import { projectKindSchema } from "./project";

/**
 * Server-computed facts for a chat-side run at session open. It contains only
 * the fixed project configuration and agent identity/role used for the
 * persistent system prompt; membership, trees, tasks and todos stay out of it.
 */
export const chatSideContextSchema = z.strictObject({
  assistantDm: z.boolean(),
  project: z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: projectKindSchema,
    description: z.string().nullable(),
    agentPrompt: z.string().nullable(),
  }),
  agent: z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    jobTitle: z.string().nullable(),
    description: z.string().nullable(),
    persona: z.string(),
  }),
});
export type ChatSideContext = z.infer<typeof chatSideContextSchema>;
