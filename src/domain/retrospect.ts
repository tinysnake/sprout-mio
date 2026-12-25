import {
  RETROSPECT_MAX_HITS,
  RETROSPECT_TOKEN_BUDGET,
  type RetrospectHit,
  type RetrospectInput,
  type RetrospectRecord,
  type RetrospectResponse,
} from "../contracts/retrospect";

/**
 * 纯 JSONL 回查：不读文件、不依赖运行环境，输入原始文本与查询参数，输出有界的
 * 原始行片段。行号一律是原文件 1-based 行号；记录类型、时间与原文顺序不改写。
 */
export class RetrospectError extends Error {
  constructor(
    readonly code: "validation_failed" | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "RetrospectError";
  }
}

/** 约 4K tokens 的保守估算：CJK 字符按 1 token，其余字符按 4 字符 1 token。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xffff) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef)
    )
      cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

export const RETROSPECT_USAGE_HINT =
  "请提供搜索词或定位/续查参数：query（精确短语）、allTerms（多词同记录任意顺序）、anyTerms（任一词命中）、recordTypes/from/to 筛选、line/endLine、recordId，或回传上次返回的 next/continuation。只给 sessionId 不会默认读取记录。";

type Entry = {
  line: number;
  raw: string;
  type: string;
  timestamp: string | null;
  recordId: string | null;
  header: boolean;
};

const LONG_LINE_CHARS = 1600;
const WINDOW_BEFORE = 200;
const WINDOW_AFTER = 1200;
const MIN_TEXT_CHARS = 80;

function parseEntry(line: number, raw: string): Entry {
  let json: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value))
      json = value as Record<string, unknown>;
  } catch {
    json = null;
  }
  const type = typeof json?.type === "string" ? json.type : "raw";
  const timestamp = typeof json?.timestamp === "string" ? json.timestamp : null;
  const recordId = typeof json?.id === "string" ? json.id : null;
  return { line, raw, type, timestamp, recordId, header: type === "session" };
}

export function parseJsonlEntries(content: string): Entry[] {
  const lines = content.split("\n");
  const entries: Entry[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!.endsWith("\r") ? lines[index]!.slice(0, -1) : lines[index]!;
    if (!raw.trim()) continue;
    entries.push(parseEntry(index + 1, raw));
  }
  return entries;
}

function hasSearchCriteria(input: RetrospectInput): boolean {
  return Boolean(
    input.query ||
      input.allTerms?.length ||
      input.anyTerms?.length ||
      input.recordTypes?.length ||
      input.from ||
      input.to,
  );
}

function sliceWindow(
  raw: string,
  start: number,
  maxChars: number,
): { start: number; text: string } {
  const safeStart = Math.max(0, Math.min(start, raw.length));
  return { start: safeStart, text: raw.slice(safeStart, safeStart + maxChars) };
}

function initialWindow(
  raw: string,
  anchor: number | null,
  offset: number,
): { start: number; text: string } {
  if (anchor === null) {
    if (offset > 0) return sliceWindow(raw, offset, LONG_LINE_CHARS);
    if (raw.length <= LONG_LINE_CHARS) return { start: 0, text: raw };
    return sliceWindow(raw, 0, LONG_LINE_CHARS);
  }
  if (offset > 0) return sliceWindow(raw, offset, LONG_LINE_CHARS);
  if (raw.length <= LONG_LINE_CHARS) return { start: 0, text: raw };
  const start = Math.max(0, anchor - WINDOW_BEFORE);
  return sliceWindow(raw, start, WINDOW_BEFORE + WINDOW_AFTER);
}

function contains(haystack: string, needle: string): number {
  return haystack.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
}

function matchRecord(entry: Entry, input: RetrospectInput): string[] | null {
  if (entry.header) return null;
  if (input.recordTypes?.length && !input.recordTypes.includes(entry.type)) return null;
  if (input.from || input.to) {
    if (!entry.timestamp) return null;
    const time = Date.parse(entry.timestamp);
    if (Number.isNaN(time)) return null;
    if (input.from && time < Date.parse(input.from)) return null;
    if (input.to && time > Date.parse(input.to)) return null;
  }
  const matched: string[] = [];
  if (input.query) {
    if (contains(entry.raw, input.query) < 0) return null;
    matched.push(input.query);
  }
  if (input.allTerms?.length) {
    if (!input.allTerms.every((term) => contains(entry.raw, term) >= 0)) return null;
    matched.push(...input.allTerms);
  }
  if (input.anyTerms?.length) {
    const hits = input.anyTerms.filter((term) => contains(entry.raw, term) >= 0);
    if (hits.length === 0) return null;
    matched.push(...hits);
  }
  return [...new Set(matched)];
}

function anchorOf(entry: Entry, input: RetrospectInput): number | null {
  const terms = [
    ...(input.query ? [input.query] : []),
    ...(input.allTerms ?? []),
    ...(input.anyTerms ?? []),
  ];
  let best = -1;
  for (const term of terms) {
    const index = contains(entry.raw, term);
    if (index >= 0 && (best < 0 || index < best)) best = index;
  }
  return best < 0 ? null : best;
}

type Draft = {
  entry: Entry;
  start: number;
  text: string;
  anchor: number | null;
};

function minimalTextLength(draft: Draft, input: RetrospectInput): number {
  if (draft.anchor === null) return Math.min(draft.text.length, MIN_TEXT_CHARS);
  const relative = Math.max(0, draft.anchor - draft.start);
  const termLength = Math.max(
    1,
    ...[
      ...(input.query ? [input.query.length] : []),
      ...(input.allTerms?.map((term) => term.length) ?? []),
      ...(input.anyTerms?.map((term) => term.length) ?? []),
    ],
  );
  return Math.min(draft.text.length, Math.max(MIN_TEXT_CHARS, relative + termLength));
}

function buildRecord(draft: Draft, input: RetrospectInput): RetrospectRecord {
  const raw = draft.entry.raw;
  const end = draft.start + draft.text.length;
  const clipped = draft.start > 0 || end < raw.length;
  const record: RetrospectRecord = {
    line: draft.entry.line,
    type: draft.entry.type,
    timestamp: draft.entry.timestamp,
    recordId: draft.entry.recordId,
    text: draft.text,
    lineLength: raw.length,
    clipped,
    clipStart: draft.start,
  };
  if (clipped) {
    record.continuation = {
      sessionId: input.sessionId,
      ...(input.query ? { query: input.query } : {}),
      ...(input.allTerms ? { allTerms: input.allTerms } : {}),
      ...(input.anyTerms ? { anyTerms: input.anyTerms } : {}),
      ...(input.recordTypes ? { recordTypes: input.recordTypes } : {}),
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      line: draft.entry.line,
      offset: end,
      ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
    };
  }
  return record;
}

function responseCost(value: {
  sessionId: string;
  matchedCount: number;
  hits: RetrospectHit[];
  records: RetrospectRecord[];
  truncated: boolean;
  next?: RetrospectInput;
  message: string;
}): number {
  return estimateTokens(JSON.stringify(value));
}

function fitBudget(
  sessionId: string,
  matchedCount: number,
  hits: RetrospectHit[],
  drafts: Draft[],
  initialNext: RetrospectInput | undefined,
  message: string,
  input: RetrospectInput,
): RetrospectResponse {
  let truncated = false;
  let next = initialNext;
  for (let attempt = 0; attempt < 160; attempt += 1) {
    const records = drafts.map((draft) => buildRecord(draft, input));
    const base = {
      sessionId,
      matchedCount,
      hits,
      records,
      truncated,
      ...(next ? { next } : {}),
      message,
    };
    const cost = responseCost(base);
    if (cost <= RETROSPECT_TOKEN_BUDGET) return { ...base, tokenEstimate: cost };

    // 先缩最长记录文本，保留命中附近片段。
    let shrink = -1;
    let maxLength = 0;
    for (let i = 0; i < drafts.length; i += 1) {
      const draft = drafts[i]!;
      if (draft.text.length > minimalTextLength(draft, input) && draft.text.length > maxLength) {
        shrink = i;
        maxLength = draft.text.length;
      }
    }
    if (shrink >= 0) {
      const draft = drafts[shrink]!;
      const floor = minimalTextLength(draft, input);
      const target = Math.max(floor, Math.min(draft.text.length - 1, Math.floor(draft.text.length * 0.75)));
      draft.text = draft.text.slice(0, Math.max(1, target));
      truncated = true;
      continue;
    }
    // 文本已缩到命中附近仍超预算：先丢非命中的上下文，再丢最早的命中并让 next 可翻回。
    const hitLines = new Set(hits.map((hit) => hit.line));
    let trailingContext = -1;
    for (let i = drafts.length - 1; i >= 0; i -= 1) {
      if (!hitLines.has(drafts[i]!.entry.line)) {
        trailingContext = i;
        break;
      }
    }
    if (trailingContext >= 0) {
      drafts.splice(trailingContext, 1);
      truncated = true;
      continue;
    }
    const leadingContext = drafts.findIndex((draft) => !hitLines.has(draft.entry.line));
    if (leadingContext >= 0) {
      drafts.splice(leadingContext, 1);
      truncated = true;
      continue;
    }
    if (drafts.length > 1) {
      const dropped = drafts.shift()!;
      const remainingHits = hits.filter((hit) => hit.line >= (drafts[0]?.entry.line ?? 0));
      hits.splice(0, hits.length - remainingHits.length);
      next = {
        sessionId: input.sessionId,
        ...(input.query ? { query: input.query } : {}),
        ...(input.allTerms ? { allTerms: input.allTerms } : {}),
        ...(input.anyTerms ? { anyTerms: input.anyTerms } : {}),
        ...(input.recordTypes ? { recordTypes: input.recordTypes } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
        beforeLine: dropped.entry.line,
      };
      truncated = true;
      continue;
    }
    break;
  }
  // 最后手段：至少保留最小响应，仍标记 truncated。
  const records = drafts.map((draft) => buildRecord(draft, input));
  const base = {
    sessionId,
    matchedCount,
    hits,
    records,
    truncated: true,
    ...(next ? { next } : {}),
    message: message.slice(0, 120),
  };
  return { ...base, tokenEstimate: responseCost(base) };
}

function runSearch(entries: Entry[], input: RetrospectInput): RetrospectResponse {
  const records = entries.filter((entry) => !entry.header);
  const matches = records.filter((entry) => {
    if (input.beforeLine && entry.line >= input.beforeLine) return false;
    return matchRecord(entry, input) !== null;
  });
  const matchedCount = matches.length;
  if (matches.length === 0)
    throw new RetrospectError(
      "not_found",
      input.beforeLine
        ? `在该行之前未找到匹配记录（session ${input.sessionId}）`
        : `未找到匹配记录（session ${input.sessionId}）`,
    );
  const selected = matches.slice(-RETROSPECT_MAX_HITS);
  const selectedLines = new Set(selected.map((entry) => entry.line));
  const presented = new Set<number>();
  const indexByLine = new Map(records.map((entry, index) => [entry.line, index]));
  for (const hit of selected) {
    const index = indexByLine.get(hit.line)!;
    for (const neighbor of [index - 1, index, index + 1]) {
      const entry = records[neighbor];
      if (entry) presented.add(entry.line);
    }
  }
  const ordered = [...presented]
    .sort((a, b) => a - b)
    .map((line) => records.find((entry) => entry.line === line)!);
  const hits: RetrospectHit[] = selected.map((entry) => ({
    line: entry.line,
    type: entry.type,
    timestamp: entry.timestamp,
    recordId: entry.recordId,
    matched: matchRecord(entry, input) ?? [],
  }));
  const drafts: Draft[] = ordered.map((entry) => {
    const hit = selectedLines.has(entry.line);
    const anchor = hit ? anchorOf(entry, input) : null;
    const window = initialWindow(entry.raw, anchor, 0);
    return { entry, start: window.start, text: window.text, anchor };
  });
  const firstSelectedLine = selected[0]!.line;
  const hasEarlier = matches.some((entry) => entry.line < firstSelectedLine);
  const next = hasEarlier
    ? {
        sessionId: input.sessionId,
        ...(input.query ? { query: input.query } : {}),
        ...(input.allTerms ? { allTerms: input.allTerms } : {}),
        ...(input.anyTerms ? { anyTerms: input.anyTerms } : {}),
        ...(input.recordTypes ? { recordTypes: input.recordTypes } : {}),
        ...(input.from ? { from: input.from } : {}),
        ...(input.to ? { to: input.to } : {}),
        ...(input.beforeLine ? { beforeLine: input.beforeLine } : {}),
        ...(input.beforeLine && input.beforeLine < firstSelectedLine
          ? {}
          : { beforeLine: firstSelectedLine }),
      }
    : undefined;
  const message = `命中 ${matchedCount} 条，显示最近 ${selected.length} 条；已去除重复行并按原文顺序排列。`;
  return fitBudget(input.sessionId, matchedCount, hits, drafts, next, message, input);
}

function runLineRead(entries: Entry[], input: RetrospectInput): RetrospectResponse {
  let startLine: number;
  if (input.recordId) {
    const found = entries.find((entry) => entry.recordId === input.recordId);
    if (!found) throw new RetrospectError("not_found", `未找到记录 ID：${input.recordId}`);
    startLine = found.line;
  } else {
    startLine = input.line!;
    if (!entries.some((entry) => entry.line === startLine))
      throw new RetrospectError("validation_failed", `行号超出文件范围：${startLine}`);
  }
  if (input.endLine !== undefined && input.endLine < startLine)
    throw new RetrospectError("validation_failed", "endLine 不能小于起始行号");
  const endLine = input.endLine ?? startLine;
  const selected = entries.filter((entry) => entry.line >= startLine && entry.line <= endLine);
  if (selected.length === 0)
    throw new RetrospectError("validation_failed", `行号超出文件范围：${startLine}`);
  const drafts: Draft[] = selected.map((entry) => {
    const offset = entry.line === startLine ? (input.offset ?? 0) : 0;
    if (offset > entry.raw.length)
      throw new RetrospectError("validation_failed", `offset 超出该行长度：${entry.line}`);
    const window = initialWindow(entry.raw, null, offset);
    return { entry, start: window.start, text: window.text, anchor: null };
  });
  const hits: RetrospectHit[] = [];
  const message = `按原文行号读取第 ${startLine}${endLine > startLine ? `–${endLine}` : ""} 行。`;
  return fitBudget(input.sessionId, selected.length, hits, drafts, undefined, message, input);
}

export function retrospect(content: string, input: RetrospectInput): RetrospectResponse {
  const usageOnly =
    !hasSearchCriteria(input) &&
    !input.line &&
    !input.endLine &&
    !input.recordId &&
    input.offset === undefined &&
    !input.beforeLine;
  if (usageOnly) {
    return {
      sessionId: input.sessionId,
      usageHint: RETROSPECT_USAGE_HINT,
      matchedCount: 0,
      hits: [],
      records: [],
      truncated: false,
      message: RETROSPECT_USAGE_HINT,
      tokenEstimate: estimateTokens(RETROSPECT_USAGE_HINT),
    };
  }
  if (input.offset !== undefined && !input.line && !input.recordId)
    throw new RetrospectError("validation_failed", "offset 续读必须同时提供 line 或 recordId");
  if (input.beforeLine !== undefined && !hasSearchCriteria(input))
    throw new RetrospectError("validation_failed", "beforeLine 续翻必须保留原搜索或筛选条件");
  if (input.endLine !== undefined && !input.line && !input.recordId)
    throw new RetrospectError("validation_failed", "endLine 必须与 line 或 recordId 一起使用");

  const entries = parseJsonlEntries(content);
  if (entries.length === 0)
    throw new RetrospectError("not_found", `session 无内容（${input.sessionId}）`);
  if (input.line || input.recordId) return runLineRead(entries, input);
  if (!hasSearchCriteria(input))
    throw new RetrospectError("validation_failed", RETROSPECT_USAGE_HINT);
  if (entries.every((entry) => entry.header))
    throw new RetrospectError("not_found", `session 只有会话头，没有记录（${input.sessionId}）`);
  return runSearch(entries, input);
}
