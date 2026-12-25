import {
  SESSION_SUMMARY_BRIEF_MAX_TOKENS,
  SESSION_SUMMARY_DETAILED_MAX_TOKENS,
  SESSION_SUMMARY_REUSE_ANOMALY_TOKENS,
  type SessionSummaryCoverage,
} from "../contracts/session-continuity";

export class SessionSummaryContentError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionSummaryContentError";
  }
}

/**
 * 无外部 tokenizer 的确定性估算：CJK/全角/非 ASCII 字符按 1 token，ASCII 按 4 字符约 1 token。
 * 只用于程序侧裁剪与用量估算，不声称等于供应商的实际 tokenizer。
 */
export function estimateSessionSummaryTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 0x7f) wide += 1;
    else ascii += 1;
  }
  return Math.ceil(ascii / 4) + wide;
}

export function buildSessionSummaryInstruction(options: {
  previousSessionId: string | null;
}): string {
  const relation =
    options.previousSessionId === null
      ? `当前 session 没有紧邻上一代，不要输出 relation 字段，也不要评分。`
      : `当前 session 有紧邻上一代（sessionId: ${options.previousSessionId}）。同时输出 relation 字段：字符串形式的百分比（如 "72%"），表示「接续本代工作有多依赖上一代」，不是文字主题相似度；只写百分比，不附单独理由。分数覆盖截至本次摘要最后一条记录，之后可能过时。`;
  return `请为当前 session 生成一份交接备用摘要。只依据你当前可见的上下文，不使用外部材料，不调用任何工具，不发送消息，不执行命令。

输出一个严格 JSON 对象，只包含以下字段：
- detailed：字符串。详细摘要，最多 ${SESSION_SUMMARY_DETAILED_MAX_TOKENS} tokens。先写当前进度、等待确认的内容、下一步；再写有效约束、决定及理由、验证结果、失败尝试；附可确定的原文位置（文件/行号/记录 ID）。每条信息单独一行，不截断条目。
- brief：字符串。简略摘要，最多 ${SESSION_SUMMARY_BRIEF_MAX_TOKENS} tokens，独立于详细版。按话题列出讨论、定论、值得回查的细节与位置；先保留各话题的结论与引用。每条单独一行。
${relation}

不要输出 Markdown 代码围栏、解释文字或 JSON 之外的字段。覆盖位置由程序追加，不要自行编造覆盖位置。`;
}

export type ParsedSessionSummary = {
  detailed: string;
  brief: string;
  relationScore: number | null;
};

const ALLOWED_FIELDS = new Set(["detailed", "brief", "relation"]);

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

export function parseSessionSummaryOutput(
  raw: string,
  options: { previousSessionId: string | null },
): ParsedSessionSummary {
  const source = stripCodeFence(raw);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new SessionSummaryContentError("summary_json_invalid", "摘要输出不是合法 JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SessionSummaryContentError("summary_json_invalid", "摘要输出必须是 JSON 对象");
  for (const key of Object.keys(value)) {
    if (!ALLOWED_FIELDS.has(key))
      throw new SessionSummaryContentError(
        key.toLowerCase().includes("reason") ? "relation_reason_forbidden" : "summary_extra_field",
        `摘要输出包含不允许的字段：${key}`,
      );
  }
  const record = value as Record<string, unknown>;
  if (typeof record.detailed !== "string" || !record.detailed.trim())
    throw new SessionSummaryContentError("summary_detailed_missing", "缺少详细摘要");
  if (typeof record.brief !== "string" || !record.brief.trim())
    throw new SessionSummaryContentError("summary_brief_missing", "缺少简略摘要");

  let relationScore: number | null = null;
  if (options.previousSessionId === null) {
    if (record.relation !== undefined && record.relation !== null)
      throw new SessionSummaryContentError("relation_unexpected", "无上一代时不评分");
  } else {
    if (typeof record.relation !== "string")
      throw new SessionSummaryContentError("relation_missing", "缺少与上一代的关联度");
    const match = /^\s*(\d{1,3})\s*%\s*$/.exec(record.relation);
    if (!match)
      throw new SessionSummaryContentError(
        "relation_invalid",
        "关联度必须是百分比字符串，且不附单独理由",
      );
    const score = Number(match[1]);
    if (!Number.isInteger(score) || score < 0 || score > 100)
      throw new SessionSummaryContentError("relation_invalid", "关联度必须在 0% 到 100% 之间");
    relationScore = score;
  }
  return { detailed: record.detailed.trim(), brief: record.brief.trim(), relationScore };
}

function summaryLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function joinLines(lines: readonly string[]): string {
  return lines.join("\n");
}

function briefPriorityLine(line: string): boolean {
  return (
    /结论|定论|决定|最终|保留|采用|确认|引用|位置|原文/.test(line) ||
    /(?:^|\s)(?:#|L\d+|第?\d+行)/i.test(line) ||
    /\b[\w./-]+\.(?:ts|tsx|js|mjs|cjs|json|jsonl|md|sql|sh|py|yml|yaml)\b/i.test(line) ||
    /\b(?:ses|run|msg|prj|ins|agp|apn|usr|evt|tsk|dlg|clb)_[a-z0-9]{4,}\b/i.test(line)
  );
}

/**
 * 程序裁剪只删除完整条目/行，不截断单条内容；详细版按原顺序保留，简略版优先保留各话题的结论与引用。
 */
export function trimSummaryEntries(
  text: string,
  maxTokens: number,
  mode: "detailed" | "brief",
): string {
  const lines = summaryLines(text);
  if (lines.length === 0) return "";
  if (estimateSessionSummaryTokens(text) <= maxTokens) return joinLines(lines);
  const kept = new Set<number>();
  let used = 0;
  const tryKeep = (index: number) => {
    if (kept.has(index)) return;
    const line = lines[index]!;
    const cost = estimateSessionSummaryTokens(line) + (kept.size > 0 ? 1 : 0);
    if (used + cost > maxTokens) return;
    kept.add(index);
    used += cost;
  };
  if (mode === "detailed") {
    for (let index = 0; index < lines.length; index += 1) {
      const before = used;
      tryKeep(index);
      if (used === before) break;
    }
  } else {
    for (let index = 0; index < lines.length; index += 1)
      if (briefPriorityLine(lines[index]!)) tryKeep(index);
    for (let index = 0; index < lines.length; index += 1) tryKeep(index);
  }
  return joinLines([...kept].sort((a, b) => a - b).map((index) => lines[index]!));
}

export function buildSessionSummaryCoverageMarker(coverage: SessionSummaryCoverage): string {
  const parts = [`覆盖至记录 ${coverage.entryId}`];
  if (typeof coverage.line === "number" && Number.isInteger(coverage.line) && coverage.line > 0)
    parts.push(`第 ${coverage.line} 行`);
  if (typeof coverage.at === "number" && Number.isFinite(coverage.at))
    parts.push(new Date(coverage.at).toISOString());
  return `[${parts.join(" · ")}]`;
}

export function normalizeSessionSummaryOutput(
  parsed: ParsedSessionSummary,
  coverage: SessionSummaryCoverage,
  limits: { detailed: number; brief: number } = {
    detailed: SESSION_SUMMARY_DETAILED_MAX_TOKENS,
    brief: SESSION_SUMMARY_BRIEF_MAX_TOKENS,
  },
):
  | {
      ok: true;
      detailed: string;
      brief: string;
      detailedTokens: number;
      briefTokens: number;
      relationScore: number | null;
    }
  | { ok: false; code: string; message: string } {
  const marker = buildSessionSummaryCoverageMarker(coverage);
  const markerTokens = estimateSessionSummaryTokens(marker);
  const detailedBudget = Math.max(0, limits.detailed - markerTokens);
  const briefBudget = Math.max(0, limits.brief - markerTokens);
  const detailedBody = trimSummaryEntries(parsed.detailed, detailedBudget, "detailed");
  const briefBody = trimSummaryEntries(parsed.brief, briefBudget, "brief");
  if (!detailedBody)
    return {
      ok: false,
      code: "summary_detailed_over_budget",
      message: "详细摘要在预算内没有完整条目",
    };
  if (!briefBody)
    return {
      ok: false,
      code: "summary_brief_over_budget",
      message: "简略摘要在预算内没有完整条目",
    };
  const detailed = `${detailedBody}\n${marker}`;
  const brief = `${briefBody}\n${marker}`;
  const detailedTokens = estimateSessionSummaryTokens(detailed);
  const briefTokens = estimateSessionSummaryTokens(brief);
  if (detailedTokens > limits.detailed || briefTokens > limits.brief)
    return { ok: false, code: "summary_over_budget", message: "摘要超出 token 预算" };
  return {
    ok: true,
    detailed,
    brief,
    detailedTokens,
    briefTokens,
    relationScore: parsed.relationScore,
  };
}

export function validateSummaryCoverage(
  coverage: SessionSummaryCoverage | null | undefined,
): SessionSummaryCoverage | null {
  if (!coverage) return null;
  const entryId = typeof coverage.entryId === "string" ? coverage.entryId.trim() : "";
  if (!entryId) return null;
  const at =
    typeof coverage.at === "number" && Number.isFinite(coverage.at) && coverage.at >= 0
      ? Math.trunc(coverage.at)
      : null;
  const line =
    typeof coverage.line === "number" && Number.isInteger(coverage.line) && coverage.line > 0
      ? coverage.line
      : null;
  return { entryId, at, line };
}

export function calculateExpectedReusableTokens(input: {
  originalInputTokens: number;
  lastReplyText: string;
  instruction: string;
}): number {
  const newTokens = estimateSessionSummaryTokens(`${input.lastReplyText}\n${input.instruction}`);
  return Math.max(0, input.originalInputTokens - newTokens);
}

export function calculateReusableAnomaly(
  expectedReusableTokens: number,
  actualCacheReadTokens: number | null,
): boolean | null {
  if (actualCacheReadTokens === null) return null;
  return expectedReusableTokens - actualCacheReadTokens >= SESSION_SUMMARY_REUSE_ANOMALY_TOKENS;
}
