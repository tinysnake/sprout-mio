import { z } from "zod";

/**
 * 费用来源：provider 上报的计费总额或 Pi 模型目录估算。
 * 拿不到用量或价格时是 unknown，而不是 0。
 */
export const PI_REQUEST_USAGE_COST_SOURCES = ["provider", "catalog", "unknown"] as const;
export type PiRequestUsageCostSource = (typeof PI_REQUEST_USAGE_COST_SOURCES)[number];

const tokenCountSchema = z.number().int().nonnegative();
const costAmountSchema = z.number().nonnegative();

export const piRequestUsageReportSchema = z
  .strictObject({
    turnIndex: z.number().int().positive(),
    requestIndex: z.number().int().positive(),
    assistantMessageId: z.string().min(1).max(200).nullable(),
    provider: z.string().min(1).max(200),
    model: z.string().min(1).max(200),
    requestedAt: z.number().int().nonnegative().nullable(),
    stopReason: z.string().min(1).max(50).nullable(),
    inputTokens: tokenCountSchema.nullable(),
    outputTokens: tokenCountSchema.nullable(),
    cacheReadTokens: tokenCountSchema.nullable(),
    cacheWriteTokens: tokenCountSchema.nullable(),
    totalTokens: tokenCountSchema.nullable(),
    reasoningTokens: tokenCountSchema.nullable(),
    costInput: costAmountSchema.nullable(),
    costOutput: costAmountSchema.nullable(),
    costCacheRead: costAmountSchema.nullable(),
    costCacheWrite: costAmountSchema.nullable(),
    costTotal: costAmountSchema.nullable(),
    costTotalFromProvider: z.boolean().nullable(),
    costSource: z.enum(PI_REQUEST_USAGE_COST_SOURCES),
  })
  .superRefine((value, ctx) => {
    const tokenFields = [
      value.inputTokens,
      value.outputTokens,
      value.cacheReadTokens,
      value.cacheWriteTokens,
      value.totalTokens,
    ];
    const tokensNull = tokenFields.every((field) => field === null);
    const tokensPresent = tokenFields.every((field) => field !== null);
    if (!tokensNull && !tokensPresent) {
      ctx.addIssue({
        code: "custom",
        message: "Token usage must be either fully known or fully unknown",
        path: ["inputTokens"],
      });
    }
    if (tokensNull && value.reasoningTokens !== null) {
      ctx.addIssue({
        code: "custom",
        message: "Reasoning tokens must be unknown when token usage is unknown",
        path: ["reasoningTokens"],
      });
    }
    const componentFields = [
      value.costInput,
      value.costOutput,
      value.costCacheRead,
      value.costCacheWrite,
    ];
    const componentsNull = componentFields.every((field) => field === null);
    const componentsPresent = componentFields.every((field) => field !== null);
    if (!componentsNull && !componentsPresent) {
      ctx.addIssue({
        code: "custom",
        message: "Cost components must be either fully known or fully unknown",
        path: ["costInput"],
      });
    }
    if (value.costSource === "unknown") {
      if (!componentsNull || value.costTotal !== null || value.costTotalFromProvider !== null) {
        ctx.addIssue({
          code: "custom",
          message: "Unknown cost source requires null cost fields",
          path: ["costSource"],
        });
      }
      return;
    }
    if (value.costTotal === null || value.costTotalFromProvider === null) {
      ctx.addIssue({
        code: "custom",
        message: "Known cost source requires total and totalFromProvider",
        path: ["costSource"],
      });
      return;
    }
    if (value.costSource === "provider") {
      if (value.costTotalFromProvider !== true) {
        ctx.addIssue({
          code: "custom",
          message: "Provider cost source requires totalFromProvider=true",
          path: ["costSource"],
        });
      }
      return;
    }
    if (value.costTotalFromProvider !== false) {
      ctx.addIssue({
        code: "custom",
        message: "Catalog cost source requires totalFromProvider=false",
        path: ["costSource"],
      });
    }
    if (!componentsPresent) {
      ctx.addIssue({
        code: "custom",
        message: "Catalog cost source requires complete component costs",
        path: ["costSource"],
      });
    }
  });
export type PiRequestUsageReport = z.infer<typeof piRequestUsageReportSchema>;

export const piRequestUsageReportListSchema = z.array(piRequestUsageReportSchema).max(2048);

export type PiUsageLike =
  | {
      input?: unknown;
      output?: unknown;
      cacheRead?: unknown;
      cacheWrite?: unknown;
      totalTokens?: unknown;
      reasoning?: unknown;
      cost?: {
        input?: unknown;
        output?: unknown;
        cacheRead?: unknown;
        cacheWrite?: unknown;
        total?: unknown;
        totalFromProvider?: unknown;
      } | null;
    }
  | null
  | undefined;

export type PiRequestUsageReportInput = {
  turnIndex: number;
  requestIndex: number;
  assistantMessageId: string | null;
  provider: string;
  model: string;
  requestedAt: number | null;
  stopReason?: string | null;
  usage?: PiUsageLike | null;
  /** Catalog rates exist for this model. False or omitted means catalog cost is unknown, not zero. */
  catalogPriced?: boolean;
};

function tokenValue(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const integer = Math.trunc(value);
  return Number.isSafeInteger(integer) ? integer : null;
}

function costValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 把 Pi SDK 的 AssistantMessage.usage 规范成可持久化的字段。
 * SDK 在没收到 provider usage 时会留下全 0 占位对象；全 0 与缺字段都按未知处理，
 * 不把占位 0 当真实用量。provider cost 与目录估算由 totalFromProvider 区分。
 */
export function normalizePiRequestUsage(
  usage: PiUsageLike | null | undefined,
  options: { catalogPriced?: boolean } = {},
): {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  costInput: number | null;
  costOutput: number | null;
  costCacheRead: number | null;
  costCacheWrite: number | null;
  costTotal: number | null;
  costTotalFromProvider: boolean | null;
  costSource: PiRequestUsageCostSource;
} {
  const record = usage && typeof usage === "object" ? usage : undefined;
  const coreTokens = [
    tokenValue(record?.input),
    tokenValue(record?.output),
    tokenValue(record?.cacheRead),
    tokenValue(record?.cacheWrite),
    tokenValue(record?.totalTokens),
  ] as const;
  const tokensKnown =
    coreTokens.every((value) => value !== null) && coreTokens.some((value) => value! > 0);
  if (!tokensKnown) {
    return {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      reasoningTokens: null,
      costInput: null,
      costOutput: null,
      costCacheRead: null,
      costCacheWrite: null,
      costTotal: null,
      costTotalFromProvider: null,
      costSource: "unknown",
    };
  }
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens] = coreTokens;
  const reasoningTokens = tokenValue(record?.reasoning);
  const rawCost = record?.cost && typeof record.cost === "object" ? record.cost : undefined;
  const rawProviderFlag = rawCost?.totalFromProvider;
  const catalogPriced = options.catalogPriced === true;
  const costValues = [
    costValue(rawCost?.input),
    costValue(rawCost?.output),
    costValue(rawCost?.cacheRead),
    costValue(rawCost?.cacheWrite),
    costValue(rawCost?.total),
  ] as const;
  const components = costValues.slice(0, 4);
  const componentsKnown = components.every((value) => value !== null);
  const totalValue = costValues[4];
  const providerReported = rawProviderFlag === true && totalValue !== null;
  const catalogEstimate = rawProviderFlag !== true && catalogPriced && totalValue !== null;
  if (providerReported) {
    const [costInput, costOutput, costCacheRead, costCacheWrite] =
      catalogPriced && componentsKnown ? components : [null, null, null, null];
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      reasoningTokens,
      costInput,
      costOutput,
      costCacheRead,
      costCacheWrite,
      costTotal: totalValue,
      costTotalFromProvider: true,
      costSource: "provider",
    };
  }
  if (catalogEstimate && componentsKnown) {
    const [costInput, costOutput, costCacheRead, costCacheWrite] = components;
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      reasoningTokens,
      costInput,
      costOutput,
      costCacheRead,
      costCacheWrite,
      costTotal: totalValue,
      costTotalFromProvider: false,
      costSource: "catalog",
    };
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    reasoningTokens,
    costInput: null,
    costOutput: null,
    costCacheRead: null,
    costCacheWrite: null,
    costTotal: null,
    costTotalFromProvider: null,
    costSource: "unknown",
  };
}

export function buildPiRequestUsageReport(input: PiRequestUsageReportInput): PiRequestUsageReport {
  const requestedAt =
    typeof input.requestedAt === "number" &&
    Number.isFinite(input.requestedAt) &&
    input.requestedAt >= 0
      ? Math.trunc(input.requestedAt)
      : null;
  const assistantMessageId =
    typeof input.assistantMessageId === "string" && input.assistantMessageId.trim().length > 0
      ? input.assistantMessageId.trim().slice(0, 200)
      : null;
  const stopReason =
    typeof input.stopReason === "string" && input.stopReason.trim().length > 0
      ? input.stopReason.trim().slice(0, 50)
      : null;
  return {
    turnIndex: input.turnIndex,
    requestIndex: input.requestIndex,
    assistantMessageId,
    provider: input.provider.trim().slice(0, 200),
    model: input.model.trim().slice(0, 200),
    requestedAt,
    stopReason,
    ...normalizePiRequestUsage(input.usage, { catalogPriced: input.catalogPriced }),
  };
}
