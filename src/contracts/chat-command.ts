import { z } from "zod";
import { chatIdInput } from "./chat";

const chatIdSchema = chatIdInput.shape.chatId;

export const CHAT_COMMAND_KINDS = ["compress", "new_session", "clear_history"] as const;
export type ChatCommandKind = (typeof CHAT_COMMAND_KINDS)[number];

export const CHAT_COMMAND_OPERATION_STATES = ["running", "succeeded", "failed"] as const;
export type ChatCommandOperationState = (typeof CHAT_COMMAND_OPERATION_STATES)[number];

export const CHAT_COMMAND_DISABLED_REASONS = [
  "unsupported",
  "new_chat",
  "empty_session",
  "active_run",
  "command_running",
  "auto_summary_running",
] as const;
export type ChatCommandDisabledReason = (typeof CHAT_COMMAND_DISABLED_REASONS)[number];

export const COMPRESS_COMMAND_TIMEOUT_MS = 120_000;

export const chatCommandRequestKeySchema = z.string().trim().min(1).max(200);

export const chatCommandInput = z.object({
  chatId: chatIdSchema,
  kind: z.enum(CHAT_COMMAND_KINDS),
  requestKey: chatCommandRequestKeySchema,
});
export type ChatCommandInput = z.infer<typeof chatCommandInput>;

export const chatCommandStateInput = z.object({ chatId: chatIdSchema });
export type ChatCommandStateInput = z.infer<typeof chatCommandStateInput>;

export const chatCommandOperationViewSchema = z.object({
  id: z.string(),
  chatId: z.string(),
  kind: z.enum(CHAT_COMMAND_KINDS),
  state: z.enum(CHAT_COMMAND_OPERATION_STATES),
  startedAt: z.string(),
  deadlineAt: z.string(),
  finishedAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  resultSessionId: z.string().nullable(),
});
export type ChatCommandOperationView = z.infer<typeof chatCommandOperationViewSchema>;

export const chatCommandAvailabilitySchema = z.object({
  enabled: z.boolean(),
  disabledReason: z.enum(CHAT_COMMAND_DISABLED_REASONS).nullable(),
});
export type ChatCommandAvailability = z.infer<typeof chatCommandAvailabilitySchema>;

export const chatCommandStateSchema = z.object({
  chatId: z.string(),
  historyRevision: z.number().int().nonnegative(),
  supported: z.boolean(),
  hasContent: z.boolean(),
  activeRun: z.boolean(),
  operation: chatCommandOperationViewSchema.nullable(),
  commands: z.object({
    compress: chatCommandAvailabilitySchema,
    new_session: chatCommandAvailabilitySchema,
    clear_history: chatCommandAvailabilitySchema,
  }),
});
export type ChatCommandState = z.infer<typeof chatCommandStateSchema>;

export const chatCommandResultSchema = z.object({
  operation: chatCommandOperationViewSchema,
  state: chatCommandStateSchema,
});
export type ChatCommandResult = z.infer<typeof chatCommandResultSchema>;
