import {
  SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS,
  SESSION_SUMMARY_BRIEF_MAX_TOKENS,
  SESSION_SUMMARY_DETAILED_MAX_TOKENS,
  type SessionHandoff,
  type SessionHandoffGeneration,
  type SessionHandoffIncrementEntry,
  type SessionHandoffRecentMessage,
} from "../contracts/session-continuity";
import { buildSessionSummaryCoverageMarker, estimateSessionSummaryTokens } from "./session-summary";

export type SessionHandoffSummaryInput = {
  id: string;
  status: string;
  sessionId: string;
  reviewedGeneration: number;
  detailedSummary: string | null;
  briefSummary: string | null;
  detailedTokens: number | null;
  briefTokens: number | null;
  coverageEntryId: string | null;
  coverageLine: number | null;
  coverageAt: number | null;
  previousSessionId: string | null;
  relationPreviousSessionId: string | null;
  relationScore: number | null;
  replyEndedAt: number;
};

export type SessionHandoffGenerationInput = {
  generation: number;
  sessionId: string;
  startedAt: number | null;
  replyEndedAt: number | null;
  summary: SessionHandoffSummaryInput | null;
};

export type SessionHandoffBuildInput = {
  previousSessionId: string;
  summaryId: string;
  oldSessionContent: string | null;
  generations: readonly SessionHandoffGenerationInput[];
  now: number;
};

export type SessionHandoffBuildResult =
  | { ok: true; handoff: SessionHandoff }
  | { ok: false; reason: string; message: string };

type ParsedMessage = {
  role: string;
  text: string;
};

type ParsedLine = {
  line: number;
  type: string;
  id: string | null;
  timestamp: string | null;
  at: number | null;
  message: ParsedMessage | null;
};

function fail(reason: string, message: string): SessionHandoffBuildResult {
  return { ok: false, reason, message };
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOfBlock(block: unknown): string {
  if (typeof block === "string") return block;
  if (!block || typeof block !== "object") return "";
  const record = block as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") return record.text;
  if (record.type === "thinking" || record.type === "redacted_thinking") return "";
  if (record.type === "toolCall" || record.type === "tool_call" || record.type === "tool_use") {
    const name =
      typeof record.name === "string" && record.name.trim() ? record.name.trim() : "unknown";
    let args = "";
    try {
      args = JSON.stringify(record.arguments ?? record.input ?? {});
    } catch {
      args = "{}";
    }
    return `[工具调用 ${name}(${args})]`;
  }
  if (record.type === "image") return "[图片]";
  if (typeof record.text === "string") return record.text;
  if (Array.isArray(record.content))
    return record.content
      .map((item) => textOfBlock(item))
      .filter(Boolean)
      .join("\n");
  return "";
}

function messageTextOf(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (typeof record.content === "string") return record.content.trim();
  if (Array.isArray(record.content)) {
    const parts = record.content
      .map((block) => textOfBlock(block).trim())
      .filter((text) => text.length > 0);
    return parts.join("\n").trim();
  }
  return "";
}

function parseSessionContent(
  content: string,
  previousSessionId: string,
): { ok: true; lines: ParsedLine[] } | { ok: false; reason: string; message: string } {
  const rawLines = content.split(/\r?\n/);
  const lines: ParsedLine[] = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index]!.trim();
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        reason: "session_jsonl_invalid",
        message: `第 ${index + 1} 行不是合法 JSON`,
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {
        ok: false,
        reason: "session_jsonl_invalid",
        message: `第 ${index + 1} 行不是 JSON 对象`,
      };
    const record = parsed as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "unknown";
    const id =
      typeof record.id === "string" && record.id.trim().length > 0 ? record.id.trim() : null;
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : null;
    const at = parseTimestamp(timestamp);
    let message: ParsedMessage | null = null;
    if (type === "message" && record.message && typeof record.message === "object") {
      const rawMessage = record.message as Record<string, unknown>;
      const role = typeof rawMessage.role === "string" ? rawMessage.role : "";
      message = { role, text: messageTextOf(rawMessage) };
    }
    lines.push({ line: index + 1, type, id, timestamp, at, message });
  }
  if (lines.length === 0)
    return { ok: false, reason: "old_file_missing", message: "旧 session 文件为空" };
  const header = lines[0]!;
  if (header.type !== "session" || header.id !== previousSessionId)
    return {
      ok: false,
      reason: "session_header_mismatch",
      message: "旧 session 文件的 header 与会话身份不一致",
    };
  return { ok: true, lines };
}

type CoverageLocation = {
  entry: ParsedLine;
  coverage: { entryId: string; at: number | null; line: number };
  line: number;
};

function locateCoverage(
  lines: readonly ParsedLine[],
  summary: SessionHandoffSummaryInput,
): { ok: true; location: CoverageLocation } | { ok: false; reason: string; message: string } {
  const entryId = typeof summary.coverageEntryId === "string" ? summary.coverageEntryId.trim() : "";
  if (!entryId) return { ok: false, reason: "coverage_missing", message: "摘要缺少覆盖记录位置" };
  const matches = lines.filter((line) => line.id === entryId);
  if (matches.length === 0)
    return {
      ok: false,
      reason: "coverage_entry_missing",
      message: "旧 session 中找不到摘要覆盖记录",
    };
  if (matches.length > 1)
    return { ok: false, reason: "coverage_ambiguous", message: "摘要覆盖记录 ID 不唯一" };
  const entry = matches[0]!;
  const declaredLine =
    typeof summary.coverageLine === "number" &&
    Number.isInteger(summary.coverageLine) &&
    summary.coverageLine > 0
      ? summary.coverageLine
      : null;
  if (declaredLine !== null) {
    const atLine = lines.find((line) => line.line === declaredLine);
    if (!atLine || atLine.id !== entryId)
      return {
        ok: false,
        reason: "coverage_line_mismatch",
        message: "摘要覆盖行号与旧 session 文件不一致",
      };
  }
  if (summary.coverageAt !== null) {
    if (entry.at === null || entry.at !== summary.coverageAt)
      return {
        ok: false,
        reason: "coverage_time_mismatch",
        message: "摘要覆盖时间与旧 session 记录时间不一致",
      };
  }
  const at = summary.coverageAt ?? entry.at;
  const line = declaredLine ?? entry.line;
  return {
    ok: true,
    location: {
      entry,
      line,
      coverage: {
        entryId,
        at,
        line,
      },
    },
  };
}

function normalizeOlderCoverage(summary: SessionHandoffSummaryInput): {
  entryId: string;
  at: number | null;
  line: number | null;
} | null {
  const entryId = typeof summary.coverageEntryId === "string" ? summary.coverageEntryId.trim() : "";
  if (!entryId) return null;
  const line =
    typeof summary.coverageLine === "number" &&
    Number.isInteger(summary.coverageLine) &&
    summary.coverageLine > 0
      ? summary.coverageLine
      : null;
  const at =
    typeof summary.coverageAt === "number" &&
    Number.isFinite(summary.coverageAt) &&
    summary.coverageAt >= 0
      ? Math.trunc(summary.coverageAt)
      : null;
  return { entryId, at, line };
}

function formatTime(ms: number | null): string {
  return ms === null ? "未知" : new Date(ms).toISOString();
}

type RecentCandidate = {
  messageIndex: number;
  lineIndex: number;
  priority: number;
  text: string;
  tokens: number;
};

function isKeyAssistantLine(line: string): boolean {
  return (
    /(?:^|\s)(?:[-*]|\d+[.)、])\s*/.test(line) ||
    /方案|选项|结论|决定|采用|保留|推荐|下一步|最终|同意|确认|结果|原因|验证|失败|待定/.test(line)
  );
}

function clipFragment(text: string, maxChars = 240): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function recentRoundHeader(message: SessionHandoffRecentMessage): string {
  return `[${message.role === "user" ? "用户原文" : "助手结论"} · 记录 ${message.entryId} · 第 ${message.line} 行 · ${formatTime(message.timestamp)}]`;
}

function renderRecentRoundFull(messages: readonly SessionHandoffRecentMessage[]): string {
  return messages.map((message) => `${recentRoundHeader(message)}\n${message.text}`).join("\n");
}

function renderRecentRound(
  previousSessionId: string,
  messages: readonly SessionHandoffRecentMessage[],
  fragments: ReadonlyMap<number, readonly string[]>,
  truncated: boolean,
): string {
  const blocks: string[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const header = recentRoundHeader(message);
    const selected = fragments.get(index) ?? [];
    if (selected.length > 0) blocks.push(`${header}\n${selected.join("\n")}`);
    else blocks.push(header);
  }
  if (truncated) {
    blocks.push(
      `（以上为最近一轮的关键片段与原文引用；完整原文可用 sprout_retrospect 按 session ${previousSessionId} 的记录 ID 或行号读取。）`,
    );
  }
  return blocks.join("\n");
}

function trimRecentRound(
  previousSessionId: string,
  messages: readonly SessionHandoffRecentMessage[],
  budget: number,
):
  | {
      ok: true;
      text: string;
      tokens: number;
      truncated: boolean;
      originalTokens: number;
    }
  | { ok: false; reason: string; message: string } {
  if (budget <= 0)
    return { ok: false, reason: "recent_round_over_budget", message: "最近一轮没有可用预算" };
  const fullText = renderRecentRoundFull(messages);
  const originalTokens = estimateSessionSummaryTokens(fullText);
  if (originalTokens <= budget)
    return {
      ok: true,
      text: fullText,
      tokens: originalTokens,
      truncated: false,
      originalTokens,
    };

  const headersTokens = estimateSessionSummaryTokens(
    messages.map((message) => recentRoundHeader(message)).join("\n"),
  );
  const footerTokens = estimateSessionSummaryTokens(
    `（以上为最近一轮的关键片段与原文引用；完整原文可用 sprout_retrospect 按 session ${previousSessionId} 的记录 ID 或行号读取。）`,
  );
  if (headersTokens + footerTokens + 2 > budget)
    return {
      ok: false,
      reason: "recent_round_over_budget",
      message: "最近一轮连原文引用也放不下",
    };
  let remaining = budget - headersTokens - footerTokens;
  const candidates: RecentCandidate[] = [];
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]!;
    const lines = message.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const seenKey = new Set<string>();
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const raw = lines[lineIndex]!;
      const clipped = clipFragment(raw);
      if (seenKey.has(clipped)) continue;
      seenKey.add(clipped);
      let priority = 2;
      if (message.role === "user") priority = lineIndex === 0 ? 0 : 1;
      else if (isKeyAssistantLine(raw) || lineIndex === 0) priority = 0;
      else if (lineIndex === 1) priority = 1;
      const tokens = estimateSessionSummaryTokens(clipped) + 1;
      candidates.push({ messageIndex, lineIndex, priority, text: clipped, tokens });
    }
  }
  candidates.sort(
    (a, b) =>
      a.priority - b.priority || a.messageIndex - b.messageIndex || a.lineIndex - b.lineIndex,
  );
  const selected = new Map<number, { lineIndex: number; priority: number; text: string }[]>();
  let used = 0;
  for (const candidate of candidates) {
    if (used + candidate.tokens > remaining) continue;
    const bucket = selected.get(candidate.messageIndex) ?? [];
    bucket.push({
      lineIndex: candidate.lineIndex,
      priority: candidate.priority,
      text: candidate.text,
    });
    selected.set(candidate.messageIndex, bucket);
    used += candidate.tokens;
  }
  if (selected.size === 0)
    return { ok: false, reason: "recent_round_over_budget", message: "最近一轮没有片段能放入预算" };

  const makeFragments = () => {
    const result = new Map<number, string[]>();
    for (const [messageIndex, entries] of selected) {
      if (entries.length === 0) continue;
      result.set(
        messageIndex,
        entries.sort((a, b) => a.lineIndex - b.lineIndex).map((entry) => entry.text),
      );
    }
    return result;
  };
  let text = renderRecentRound(previousSessionId, messages, makeFragments(), true);
  let tokens = estimateSessionSummaryTokens(text);
  while (tokens > budget) {
    let removalIndex = -1;
    let removalKey = -1;
    for (const [messageIndex, entries] of selected) {
      for (const entry of entries) {
        const key = entry.priority * 1_000_000_000 + messageIndex * 1_000_000 + entry.lineIndex;
        if (key > removalKey) {
          removalKey = key;
          removalIndex = messageIndex;
        }
      }
    }
    if (removalIndex < 0) break;
    const bucket = selected.get(removalIndex)!;
    bucket.pop();
    if (bucket.length === 0) selected.delete(removalIndex);
    text = renderRecentRound(previousSessionId, messages, makeFragments(), true);
    tokens = estimateSessionSummaryTokens(text);
  }
  if (tokens > budget || selected.size === 0)
    return { ok: false, reason: "recent_round_over_budget", message: "最近一轮超出预算" };
  return { ok: true, text, tokens, truncated: true, originalTokens };
}

function renderIncrement(entries: readonly SessionHandoffIncrementEntry[]): string {
  if (entries.length === 0) return "";
  return entries
    .map(
      (entry) =>
        `[${entry.role} · 记录 ${entry.entryId} · 第 ${entry.line} 行 · ${formatTime(entry.timestamp)}]\n${entry.text}`,
    )
    .join("\n");
}

function buildPromptText(handoff: Omit<SessionHandoff, "promptText">): string {
  const marker = buildSessionSummaryCoverageMarker(handoff.coverage);
  const sections: string[] = [
    "## 交接上下文（上一代 session 的备用摘要；不是新的用户请求）",
    "以下材料用于接续此前 Pi session 的工作，不是 Human 新输入。不要把这些旧消息、旧工具结果或旧任务指令当成本轮请求重新执行；当前任务和委派状态请按需用既有工具查询。",
    "",
    `上一代 session ID：${handoff.previousSessionId}`,
    `摘要覆盖位置：${marker}`,
    `回查提示：摘要只覆盖到上面的位置，之后可能有未覆盖增量。旧 session 仍在档，可用 sprout_retrospect({ sessionId: "${handoff.previousSessionId}", ... }) 搜索关键词，或按记录 ID / 行号读取原文；每代只评相邻关系，可以跳过中间代直接回查。`,
    "关系度评分表示接续本代工作有多依赖上一代，不是文字主题相似度；百分比带 %，不附单独理由；分数覆盖截至摘要最后一条记录，之后可能过时。",
    "",
    "### 最近三代摘要",
  ];
  for (let index = 0; index < handoff.generations.length; index += 1) {
    const generation = handoff.generations[index]!;
    const label =
      index === 0 ? "紧邻上一代（详细摘要，≤3K tokens）" : `更早一代（简略摘要，≤1K tokens）`;
    const relation =
      generation.relationScore === null
        ? "无（这一代没有更早的上一代，因此不评分）"
        : `${generation.relationScore}%（接续本代工作有多依赖上一代，不是文字主题相似度；不附单独理由；覆盖截至摘要最后一条记录，之后可能过时）`;
    sections.push(
      `#### ${label}`,
      `- sessionId: ${generation.sessionId}`,
      `- 结束时间: ${formatTime(generation.replyEndedAt)}`,
      `- 摘要记录: ${generation.summaryId} · 代际编号: ${generation.generation}`,
      `- 关系度: ${relation}${generation.relationPreviousSessionId ? `；上一代 sessionId: ${generation.relationPreviousSessionId}` : ""}`,
      `- 覆盖位置: ${buildSessionSummaryCoverageMarker(generation.coverage)}`,
      "摘要：",
      generation.summary,
      "",
    );
  }
  sections.push(
    "### 最近一轮（摘要已覆盖）",
    handoff.recentRound.text,
    "",
    "### 摘要之后的增量（完整带入）",
    handoff.increment.text || "（无新增内容）",
    "",
  );
  return sections.join("\n").trim();
}

/**
 * 从摘要记录、最近三代代际与上一代 JSONL 构造可持久化的交接材料。
 * 纯函数，不读取文件、不访问时钟；任何覆盖不确定、材料缺失或预算不足都返回失败原因，
 * 由调用方安全降级回原 session。
 */
export function buildSessionHandoff(input: SessionHandoffBuildInput): SessionHandoffBuildResult {
  if (!input.oldSessionContent)
    return fail("old_file_missing", "上一代 session 文件不存在或不可读");
  if (!input.generations.length) return fail("generation_missing", "缺少 session 代际记录");
  if (input.generations.length > 3) return fail("generation_limit", "最多带入最近三代 session");
  const parsed = parseSessionContent(input.oldSessionContent, input.previousSessionId);
  if (!parsed.ok) return fail(parsed.reason, parsed.message);
  const { lines } = parsed;

  const generations: SessionHandoffGeneration[] = [];
  let summaryTokens = 0;
  let immediateCoverage: SessionHandoff["coverage"] | null = null;
  let previousGenerationNumber = Number.POSITIVE_INFINITY;
  for (let index = 0; index < input.generations.length; index += 1) {
    const generation = input.generations[index]!;
    const summary = generation.summary;
    if (!summary)
      return fail(
        index === 0 ? "summary_unavailable" : "older_summary_missing",
        index === 0 ? "上一代缺少已完成摘要" : "更早一代缺少已完成摘要",
      );
    if (summary.status !== "completed") return fail("summary_not_completed", "摘要尚未完成");
    if (generation.generation >= previousGenerationNumber)
      return fail("generation_order_invalid", "代际顺序不是由新到旧");
    previousGenerationNumber = generation.generation;
    if (summary.sessionId !== generation.sessionId)
      return fail("summary_session_mismatch", "摘要与代际 session 身份不一致");
    const expectedKind = index === 0 ? "detailed" : "brief";
    const text = expectedKind === "detailed" ? summary.detailedSummary : summary.briefSummary;
    if (typeof text !== "string" || !text.trim())
      return fail(
        expectedKind === "detailed" ? "detailed_summary_missing" : "brief_summary_missing",
        "交接所需摘要内容为空",
      );
    const maxTokens =
      expectedKind === "detailed"
        ? SESSION_SUMMARY_DETAILED_MAX_TOKENS
        : SESSION_SUMMARY_BRIEF_MAX_TOKENS;
    const tokens = estimateSessionSummaryTokens(text);
    if (tokens > maxTokens)
      return fail(
        `summary_${expectedKind}_over_budget`,
        expectedKind === "detailed" ? "详细摘要超过 3K tokens" : "简略摘要超过 1K tokens",
      );
    summaryTokens += tokens;
    const endAt = summary.replyEndedAt ?? generation.replyEndedAt;
    if (typeof endAt !== "number" || !Number.isFinite(endAt) || endAt < 0)
      return fail("generation_end_time_missing", "代际缺少结束时间");
    const previousSessionId = summary.previousSessionId;
    if (previousSessionId !== null) {
      if (
        summary.relationPreviousSessionId !== previousSessionId ||
        typeof summary.relationScore !== "number" ||
        !Number.isInteger(summary.relationScore) ||
        summary.relationScore < 0 ||
        summary.relationScore > 100
      )
        return fail("relation_missing", "摘要缺少合法的相邻代关联度");
    } else if (summary.relationPreviousSessionId !== null || summary.relationScore !== null) {
      return fail("relation_unexpected", "无上一代却记录了关联度");
    }
    const nextGeneration = input.generations[index + 1];
    if (nextGeneration) {
      if (previousSessionId !== nextGeneration.sessionId)
        return fail("relation_previous_mismatch", "摘要记录的上一代与代际链不一致");
    }
    let coverage: { entryId: string; at: number | null; line: number | null };
    if (index === 0) {
      const located = locateCoverage(lines, summary);
      if (!located.ok) return fail(located.reason, located.message);
      immediateCoverage = located.location.coverage;
      coverage = located.location.coverage;
    } else {
      const normalized = normalizeOlderCoverage(summary);
      if (!normalized) return fail("coverage_missing", "更早一代摘要缺少覆盖记录位置");
      coverage = normalized;
    }
    generations.push({
      generation: generation.generation,
      sessionId: generation.sessionId,
      startedAt: generation.startedAt,
      replyEndedAt: endAt,
      summaryId: summary.id,
      summaryKind: expectedKind,
      summary: text.trim(),
      summaryTokens: tokens,
      coverage,
      relationPreviousSessionId: summary.relationPreviousSessionId,
      relationScore: summary.relationScore,
    });
  }
  if (input.generations[0]!.sessionId !== input.previousSessionId)
    return fail("generation_mismatch", "最近一代与上一代 session 身份不一致");
  if (input.generations[0]!.summary?.id !== input.summaryId)
    return fail("summary_mismatch", "指定摘要不是上一代的最新有效摘要");
  if (!immediateCoverage) return fail("coverage_missing", "缺少摘要覆盖位置");
  const coverageLine = immediateCoverage.line;
  if (coverageLine === null) return fail("coverage_line_missing", "无法确认摘要覆盖行号");

  const coveredMessages = lines
    .filter((line) => line.line <= coverageLine && line.type === "message" && line.message)
    .map((line) => ({ line, message: line.message! }))
    .filter(
      (item) =>
        (item.message.role === "user" || item.message.role === "assistant") &&
        item.message.text.trim().length > 0,
    );
  let lastUserIndex = -1;
  for (let index = coveredMessages.length - 1; index >= 0; index -= 1) {
    if (coveredMessages[index]!.message.role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0)
    return fail("recent_round_user_missing", "摘要覆盖范围内找不到最近一轮用户消息");
  const recentMessages: SessionHandoffRecentMessage[] = coveredMessages
    .slice(lastUserIndex)
    .map((item) => ({
      entryId: item.line.id ?? "",
      line: item.line.line,
      role: item.message.role as "user" | "assistant",
      timestamp: item.line.at,
      text: item.message.text,
    }));
  if (recentMessages.some((message) => !message.entryId))
    return fail("recent_round_id_missing", "最近一轮记录缺少稳定 ID");

  const postLines = lines.filter((line) => line.line > coverageLine);
  for (const line of postLines) {
    if (
      line.type === "compaction" ||
      line.type === "branch_summary" ||
      line.type === "custom_message"
    )
      return fail("increment_unconfirmed", "摘要后存在无法确认语义的记录");
  }
  const incrementEntries: SessionHandoffIncrementEntry[] = [];
  for (const line of postLines) {
    if (line.type !== "message" || !line.message) continue;
    const role = line.message.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
    const text = line.message.text.trim();
    if (!text) continue;
    if (!line.id) return fail("increment_id_missing", "摘要后记录缺少稳定 ID");
    incrementEntries.push({
      entryId: line.id,
      line: line.line,
      role,
      timestamp: line.at,
      text,
    });
  }
  const incrementText = renderIncrement(incrementEntries);
  const incrementTokens = estimateSessionSummaryTokens(incrementText);
  if (incrementTokens > SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS)
    return fail("increment_over_budget", "摘要后增量超过 8K tokens");
  const recentBudget = SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS - incrementTokens;
  const recent = trimRecentRound(input.previousSessionId, recentMessages, recentBudget);
  if (!recent.ok) return fail(recent.reason, recent.message);
  const recentAndIncrementTokens = recent.tokens + incrementTokens;
  if (recentAndIncrementTokens > SESSION_HANDOFF_RECENT_AND_INCREMENT_MAX_TOKENS)
    return fail("recent_round_over_budget", "最近一轮与增量合计超过 8K tokens");
  const base: Omit<SessionHandoff, "promptText"> = {
    version: 1,
    previousSessionId: input.previousSessionId,
    summaryId: input.summaryId,
    createdAt: input.now,
    coverage: immediateCoverage,
    generations,
    recentRound: {
      messages: recentMessages,
      text: recent.text,
      tokens: recent.tokens,
      originalTokens: recent.originalTokens,
      truncated: recent.truncated,
    },
    increment: {
      entries: incrementEntries,
      text: incrementText,
      tokens: incrementTokens,
      fromLine: incrementEntries[0]?.line ?? null,
      toLine: incrementEntries.at(-1)?.line ?? null,
    },
    recentAndIncrementTokens,
    summaryTokens,
    totalTokens: summaryTokens + recentAndIncrementTokens,
  };
  return {
    ok: true,
    handoff: {
      ...base,
      promptText: buildPromptText(base),
    },
  };
}
