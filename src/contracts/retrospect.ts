import { z } from "zod";
import { appIdPattern, ID_PREFIXES } from "./ids";

/** 单次回查工具返回的 token 预算（约 4K）与默认最近命中数。 */
export const RETROSPECT_TOKEN_BUDGET = 4000;
export const RETROSPECT_MAX_HITS = 5;

/** 与 Pi SessionManager.assertValidSessionId 相同的格式；session ID 不用于拼路径。 */
export const retrospectSessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/, "session ID 格式无效");

const termSchema = z.string().trim().min(1).max(256);
const termsSchema = z.array(termSchema).min(1).max(16);

/**
 * `sprout_retrospect` 的工具面输入。只给 sessionId 也能通过校验，由领域函数
 * 返回一句用法提示（不会默认读取末尾记录）。搜索参数与定位参数互斥。
 */
export const retrospectInputSchema = z.strictObject({
  sessionId: retrospectSessionIdSchema,
  query: z.string().trim().min(1).max(512).optional(),
  allTerms: termsSchema.optional(),
  anyTerms: termsSchema.optional(),
  recordTypes: z.array(z.string().trim().min(1).max(64)).min(1).max(16).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  line: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  endLine: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  recordId: z.string().trim().min(1).max(128).optional(),
  beforeLine: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type RetrospectInput = z.infer<typeof retrospectInputSchema>;

/** 线协议输入：Project 由宿主按调用者 grant 注入，不限制被查 session 的归属。 */
export const retrospectCallInputSchema = retrospectInputSchema.extend({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
});
export type RetrospectCallInput = z.infer<typeof retrospectCallInputSchema>;

export const retrospectHitSchema = z.strictObject({
  line: z.number().int().min(1),
  type: z.string(),
  timestamp: z.string().nullable(),
  recordId: z.string().nullable(),
  matched: z.array(z.string()),
});
export type RetrospectHit = z.infer<typeof retrospectHitSchema>;

export const retrospectRecordSchema = z.strictObject({
  line: z.number().int().min(1),
  type: z.string(),
  timestamp: z.string().nullable(),
  recordId: z.string().nullable(),
  text: z.string(),
  lineLength: z.number().int().min(0),
  clipped: z.boolean(),
  clipStart: z.number().int().min(0),
  continuation: retrospectInputSchema.optional(),
});
export type RetrospectRecord = z.infer<typeof retrospectRecordSchema>;

export const retrospectResponseSchema = z.strictObject({
  sessionId: retrospectSessionIdSchema,
  usageHint: z.string().optional(),
  matchedCount: z.number().int().min(0),
  hits: z.array(retrospectHitSchema),
  records: z.array(retrospectRecordSchema),
  truncated: z.boolean(),
  next: retrospectInputSchema.optional(),
  message: z.string(),
  tokenEstimate: z.number().int().min(0),
});
export type RetrospectResponse = z.infer<typeof retrospectResponseSchema>;

export const RETROSPECT_TOOL_DESCRIPTION =
  "只读回查任意一个 Sprout session 自己的原始 JSONL（可跨 Project/Chat/分身/side，不按路径选择文件）。不是聊天记录阅读器：只给 sessionId 会返回用法提示，不默认读末尾。必须给出一个 sessionId 与查询意图之一：搜索 query（精确短语）、allTerms（多词同记录任意顺序）、anyTerms（任一词命中），可用 recordTypes、from/to 筛选；或定位 line/endLine、已有 recordId；或回传返回的 next/continuation（看较早命中用 beforeLine，长行续读用 offset）。默认全文件、最近 5 处命中、每处前后各 1 条、去重并按原文顺序返回，单次最多约 4K tokens；每条保留原行号与时间戳。长行只返回命中附近片段并给出行内位置与续读参数；返回的 next 与 continuation 可直接原样回传继续查询。";

/**
 * Chat side 与 working side 共用的 system prompt 片段：三条例 + 关联度含义。
 * 两处引用同一常量，避免两侧说法漂移。
 */
export const RETROSPECT_PROMPT_GUIDE = `历史回查用 sprout_retrospect（只读该 session 自己的原始 JSONL，不是聊天记录阅读器，不默认返回末尾）：
- 搜关键词：给单个 sessionId 与 query（精确短语）、allTerms（多词同记录任意顺序）或 anyTerms（任一词命中）之一，可用 recordTypes、from/to 筛选；默认全文件、最近 5 处命中、每处前后各 1 条、原文顺序去重，单次最多约 4K tokens。
- 翻较早命中：把返回的 next（含 beforeLine 等）原样回传继续往前翻。
- 按行号读原文：传 line（可配 endLine）或已有 recordId 读原始行范围；长行只给命中附近片段与行内位置/续读参数，把返回的 continuation（含 offset）原样回传继续读。
关联度评分表示接续本代工作有多依赖上一代，不是文字主题相似度；百分比带 %，不附单独理由；分数覆盖截至摘要最后一条记录，之后可能过时；可以跳过中间代直接回查，每代只评相邻关系。`;
