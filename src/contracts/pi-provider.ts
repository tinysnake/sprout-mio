import { z } from "zod";
import type { AppResult } from "./result";
import type { FieldErrors } from "./project";

/** Pi provider id：小写字母数字开头，允许点、下划线与连字符，不能带 `/`（模型引用以 `/` 分隔）。 */
export const PI_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** 模型 id 允许厂商常见的 `/`、`:`、`@`、`+` 等字符，但不允许空白与控制字符。 */
export const PI_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** 自定义 Provider 支持的 Pi API 协议。 */
export const PI_CUSTOM_PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;
export const piCustomProviderApiSchema = z.enum(PI_CUSTOM_PROVIDER_APIS);
export type PiCustomProviderApi = z.infer<typeof piCustomProviderApiSchema>;

export const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export const piThinkingLevelSchema = z.enum(PI_THINKING_LEVELS);
export type PiThinkingLevel = z.infer<typeof piThinkingLevelSchema>;
const piThinkingMappingSchema = z.string().trim().min(1).max(64).nullable();
export const piThinkingLevelMapSchema = z
  .object({
    off: piThinkingMappingSchema.optional(),
    minimal: piThinkingMappingSchema.optional(),
    low: piThinkingMappingSchema.optional(),
    medium: piThinkingMappingSchema.optional(),
    high: piThinkingMappingSchema.optional(),
    xhigh: piThinkingMappingSchema.optional(),
    max: piThinkingMappingSchema.optional(),
  })
  .strict();
export type PiThinkingLevelMap = z.infer<typeof piThinkingLevelMapSchema>;

export function thinkingLevelMapFromEfforts(
  efforts: readonly string[],
  api: PiCustomProviderApi,
): PiThinkingLevelMap | undefined {
  if (efforts.length === 0) return undefined;
  const map: PiThinkingLevelMap = {};
  for (const level of PI_THINKING_LEVELS) {
    const effort = level === "off" ? "none" : level;
    const supported = efforts.includes(effort);
    if (level === "off" && api === "anthropic-messages" && !supported) continue;
    map[level] = supported ? effort : null;
  }
  return map;
}

export function thinkingLevelsFromMap(map: PiThinkingLevelMap | undefined): PiThinkingLevel[] {
  if (!map) return [];
  return PI_THINKING_LEVELS.filter((level) => {
    const value = map[level];
    return value === undefined ? level === "off" : value !== null;
  });
}

export function thinkingLevelMapFromLevels(
  levels: readonly PiThinkingLevel[],
  api: PiCustomProviderApi,
): PiThinkingLevelMap | undefined {
  return thinkingLevelMapFromEfforts(
    levels.map((level) => (level === "off" ? "none" : level)),
    api,
  );
}

export const PI_CUSTOM_MODEL_LIMIT = 2000;

export const piAuthTypeSchema = z.enum(["api_key", "oauth"]);
export type PiAuthType = z.infer<typeof piAuthTypeSchema>;

export const piProviderIdSchema = z
  .string()
  .trim()
  .min(1, "Provider ID 不能为空")
  .max(64, "Provider ID 最多 64 字")
  .regex(PI_PROVIDER_ID_PATTERN, "Provider ID 只能包含小写字母、数字、点、下划线和连字符");

export function isValidPiBaseUrl(value: string): boolean {
  if (value.length === 0 || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password || url.hash) return false;
    return url.hostname.length > 0;
  } catch {
    return false;
  }
}

const optionalText = (max: number, message: string) =>
  z.preprocess(
    (value) => (value === "" || value === null ? undefined : value),
    z.string().trim().max(max, message).optional(),
  );

const piBaseUrlSchema = z
  .string()
  .trim()
  .min(1, "API Base URL 不能为空")
  .max(2048, "API Base URL 最多 2048 字")
  .refine(isValidPiBaseUrl, "请输入有效的 http 或 https API Base URL（不能包含账号或密码）");

const optionalPiApiKeySchema = z.preprocess(
  (value) => (value === "" || value === null ? undefined : value),
  z.string().trim().min(1, "API Key 不能为空").max(4096, "API Key 过长").optional(),
);

const optionalPositiveInt = (message: string) =>
  z.preprocess(
    (value) => {
      if (value === "" || value === null || value === undefined) return undefined;
      if (typeof value === "string" && value.trim() !== "") return Number(value);
      return value;
    },
    z
      .number()
      .int(`${message}必须是整数`)
      .min(1, `${message}必须大于 0`)
      .max(10_000_000, `${message}过大`)
      .optional(),
  );

export const piCustomModelInputSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "模型 ID 不能为空")
    .max(200, "模型 ID 最多 200 字")
    .regex(PI_MODEL_ID_PATTERN, "模型 ID 只能包含字母、数字和 . _ : / @ + -"),
  name: optionalText(120, "模型显示名最多 120 字"),
  contextWindow: optionalPositiveInt("上下文窗口"),
  maxTokens: optionalPositiveInt("最大输出 Token"),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: piThinkingLevelMapSchema.optional(),
});
export type PiCustomModelInput = z.input<typeof piCustomModelInputSchema>;
export type PiCustomModelData = z.output<typeof piCustomModelInputSchema>;

export const piCustomModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: piThinkingLevelMapSchema.optional(),
});
export type PiCustomModel = z.infer<typeof piCustomModelSchema>;

export const piFetchedModelSchema = z.object({
  id: piCustomModelInputSchema.shape.id,
  name: z.string().max(120).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: piThinkingLevelMapSchema.optional(),
});
export type PiFetchedModel = z.infer<typeof piFetchedModelSchema>;

export const piFetchedModelsSchema = z
  .array(piFetchedModelSchema)
  .max(PI_CUSTOM_MODEL_LIMIT, `模型数量不能超过 ${PI_CUSTOM_MODEL_LIMIT} 个`);

export const savePiCustomProviderInput = z
  .object({
    previousProviderId: piProviderIdSchema.optional(),
    id: piProviderIdSchema,
    name: z.string().trim().min(1, "显示名称不能为空").max(80, "显示名称最多 80 字"),
    api: piCustomProviderApiSchema.default("openai-completions"),
    baseUrl: piBaseUrlSchema,
    apiKey: optionalPiApiKeySchema,
    models: z
      .array(piCustomModelInputSchema)
      .min(1, "至少添加一个模型")
      .max(PI_CUSTOM_MODEL_LIMIT, `最多添加 ${PI_CUSTOM_MODEL_LIMIT} 个模型`),
  })
  .superRefine((value, ctx) => {
    if (value.previousProviderId !== undefined && value.previousProviderId !== value.id) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "Provider ID 不可修改，请删除后重新添加",
      });
    }
    const seen = new Map<string, number>();
    value.models.forEach((model, index) => {
      const previous = seen.get(model.id);
      if (previous !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["models", index, "id"],
          message: "同一 Provider 内模型 ID 不能重复",
        });
      } else {
        seen.set(model.id, index);
      }
    });
  });
export type SavePiCustomProviderInput = z.input<typeof savePiCustomProviderInput>;
export type SavePiCustomProviderData = z.output<typeof savePiCustomProviderInput>;

export const removePiCustomProviderInput = z.object({
  providerId: piProviderIdSchema,
});
export type RemovePiCustomProviderInput = z.input<typeof removePiCustomProviderInput>;

export const fetchPiCustomProviderModelsInput = z.object({
  providerId: piProviderIdSchema.optional(),
  api: piCustomProviderApiSchema.default("openai-completions"),
  baseUrl: piBaseUrlSchema,
  apiKey: optionalPiApiKeySchema,
});
export type FetchPiCustomProviderModelsInput = z.input<typeof fetchPiCustomProviderModelsInput>;
export type FetchPiCustomProviderModelsData = z.output<typeof fetchPiCustomProviderModelsInput>;

export const piCredentialSummarySchema = z.object({
  type: piAuthTypeSchema,
  masked: z.string().min(1),
  account: z.string().optional(),
  expiresAt: z.number().int().optional(),
});
export type PiCredentialSummary = z.infer<typeof piCredentialSummarySchema>;

export const piAuthStatusSchema = z.object({
  configured: z.boolean(),
  source: z.string().optional(),
  label: z.string().optional(),
});
export type PiAuthStatus = z.infer<typeof piAuthStatusSchema>;

export const piProviderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  authTypes: z.array(piAuthTypeSchema),
  oauthLabel: z.string().optional(),
  status: piAuthStatusSchema,
  hasStoredCredential: z.boolean(),
  credential: piCredentialSummarySchema.optional(),
});
export type PiProvider = z.infer<typeof piProviderSchema>;

export const piCustomProviderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  api: piCustomProviderApiSchema,
  baseUrl: z.string().min(1),
  models: z.array(piCustomModelSchema),
  hasApiKey: z.boolean(),
  configured: z.boolean(),
  credential: piCredentialSummarySchema.optional(),
});
export type PiCustomProvider = z.infer<typeof piCustomProviderSchema>;

export const piProviderStateSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    providers: z.array(piProviderSchema),
    customProviders: z.array(piCustomProviderSchema),
    warning: z.string().optional(),
  }),
  z.object({
    state: z.literal("unavailable"),
    message: z.string().optional(),
  }),
]);
export type PiProviderState = z.infer<typeof piProviderStateSchema>;

export const listPiProviderStateInput = z.object({}).strict();
export type ListPiProviderStateInput = z.input<typeof listPiProviderStateInput>;

export const startPiProviderLoginInput = z.object({
  providerId: piProviderIdSchema,
  authType: piAuthTypeSchema,
});
export type StartPiProviderLoginInput = z.input<typeof startPiProviderLoginInput>;

export const piLoginPromptSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().min(1),
    type: z.literal("text"),
    message: z.string().min(1),
    placeholder: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("secret"),
    message: z.string().min(1),
    placeholder: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("select"),
    message: z.string().min(1),
    options: z
      .array(
        z.object({
          id: z.string().min(1),
          label: z.string().min(1),
          description: z.string().optional(),
        }),
      )
      .min(1),
    default: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    type: z.literal("manual_code"),
    message: z.string().min(1),
    placeholder: z.string().optional(),
  }),
]);
export type PiLoginPrompt = z.infer<typeof piLoginPromptSchema>;

export const piLoginLinkSchema = z.object({
  url: z.string().min(1),
  label: z.string().optional(),
});

export const piLoginEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("info"),
    message: z.string(),
    links: z.array(piLoginLinkSchema).optional(),
  }),
  z.object({
    type: z.literal("auth_url"),
    url: z.string().min(1),
    instructions: z.string().optional(),
  }),
  z.object({
    type: z.literal("device_code"),
    userCode: z.string().min(1),
    verificationUri: z.string().min(1),
    openBrowserOnConfirm: z.boolean().optional(),
    copyCodeOnConfirm: z.boolean().optional(),
    intervalSeconds: z.number().optional(),
    expiresInSeconds: z.number().optional(),
  }),
  z.object({
    type: z.literal("progress"),
    message: z.string(),
  }),
]);
export type PiLoginEvent = z.infer<typeof piLoginEventSchema>;

export const piLoginStatusSchema = z.enum([
  "starting",
  "pending",
  "completed",
  "failed",
  "cancelled",
]);
export type PiLoginStatus = z.infer<typeof piLoginStatusSchema>;

export const piLoginSnapshotSchema = z.object({
  loginId: z.string().min(1),
  providerId: z.string().min(1),
  authType: piAuthTypeSchema,
  status: piLoginStatusSchema,
  events: z.array(piLoginEventSchema),
  prompt: piLoginPromptSchema.nullable(),
  redirectUri: z.string().optional(),
  error: z.string().optional(),
  credential: piCredentialSummarySchema.optional(),
  updatedAt: z.number().int(),
});
export type PiLoginSnapshot = z.infer<typeof piLoginSnapshotSchema>;

export const piLoginLookupInput = z.object({
  loginId: z.string().min(1).max(200),
});
export type PiLoginLookupInput = z.input<typeof piLoginLookupInput>;

export const answerPiProviderLoginPromptInput = piLoginLookupInput.extend({
  promptId: z.string().min(1).max(200),
  answer: z
    .string()
    .max(16_000, "输入内容过长")
    .refine((value) => value.trim().length > 0, "输入内容不能为空"),
});
export type AnswerPiProviderLoginPromptInput = z.input<typeof answerPiProviderLoginPromptInput>;

export const logoutPiProviderInput = z.object({
  providerId: piProviderIdSchema,
});
export type LogoutPiProviderInput = z.input<typeof logoutPiProviderInput>;

export const validatePiProviderInput = logoutPiProviderInput;
export type ValidatePiProviderInput = z.input<typeof validatePiProviderInput>;

export const piProviderValidationSchema = z.object({
  providerId: z.string().min(1),
  configured: z.boolean(),
  source: z.string().optional(),
  label: z.string().optional(),
  hasStoredCredential: z.boolean(),
  credential: piCredentialSummarySchema.optional(),
  modelCount: z.number().int().nonnegative(),
});
export type PiProviderValidation = z.infer<typeof piProviderValidationSchema>;

export type PiProviderResult<T> = AppResult<T> & { fieldErrors?: FieldErrors };
