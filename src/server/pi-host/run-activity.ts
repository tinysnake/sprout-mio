import type { RunActivity, RunActivityStep, RunActivityStatus } from "../../contracts/agent-run";
import { RUN_ACTIVITY_ENTRY_LIMIT } from "../../contracts/agent-run";
import type { PiHostProgress } from "./protocol";

export type RunLatestKind = "response_stream" | "activity";

/** 进程内的 run 活动快照；时间存毫秒，读出时再转 ISO。 */
export type RunActivitySnapshot = {
  current: RunActivityStep | null;
  entries: RunActivityStep[];
  /** 已收口的回复流文本块，逐块清理后以 \n\n 连接。 */
  replyText?: string;
  /** 当前正在流式接收、尚未 text_end 的文本块原始内容。 */
  pendingText?: string;
  latestKind?: RunLatestKind;
  streamUpdatedAt?: number;
  updatedAt: number;
};

const scope = globalThis as typeof globalThis & {
  sproutRunActivity?: Map<string, RunActivitySnapshot>;
};

function activityStore(): Map<string, RunActivitySnapshot> {
  return (scope.sproutRunActivity ??= new Map());
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

const BRAIN_RESULT_DECLARATION = /\n\s*<!-- sprout-brain-results: (\[[^\n]*\]) -->\s*$/;
const BRAIN_RESULT_MARKER_PREFIX = "<!-- sprout-brain-results:";

/** 模型协议标记只供宿主解析，不能进入公开活动记录或最终消息正文。 */
export function stripBrainResultMarker(value: string, streaming = false): string {
  const complete = BRAIN_RESULT_DECLARATION.exec(value);
  if (complete) return value.slice(0, complete.index);
  if (!streaming) return value;
  for (
    let length = Math.min(BRAIN_RESULT_MARKER_PREFIX.length, value.length);
    length > 0;
    length--
  ) {
    if (value.endsWith(BRAIN_RESULT_MARKER_PREFIX.slice(0, length))) return value.slice(0, -length);
  }
  const markerStart = value.lastIndexOf(BRAIN_RESULT_MARKER_PREFIX);
  if (markerStart >= 0) {
    const tail = value.slice(markerStart);
    if (!tail.includes("<!--", 1) && (!tail.includes("-->") || /-->\s*$/.test(tail)))
      return value.slice(0, markerStart);
  }
  return value;
}

/** 单个文本块统一清洗：剥离 brain 结果标记（含流式不完整前缀）后 trim。 */
function cleanTextBlock(value: string): string {
  return stripBrainResultMarker(value, true).trim();
}

function streamTextOf(snapshot: RunActivitySnapshot | undefined): string {
  const pending = snapshot?.pendingText ? cleanTextBlock(snapshot.pendingText) : "";
  return [snapshot?.replyText, pending].filter(Boolean).join("\n\n").trim();
}

function clipDetail(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
}

function finishedStep(
  step: RunActivityStep,
  at: number,
  status: RunActivityStatus,
  durationMs?: number,
): RunActivityStep {
  const started = Date.parse(step.startedAt);
  const measured = durationMs ?? (Number.isFinite(started) ? Math.max(0, at - started) : undefined);
  return {
    ...step,
    status,
    finishedAt: iso(at),
    ...(measured === undefined ? {} : { durationMs: Math.round(measured) }),
  };
}

function prependEntry(entries: RunActivityStep[], step: RunActivityStep): RunActivityStep[] {
  return [step, ...entries].slice(0, RUN_ACTIVITY_ENTRY_LIMIT);
}

/** 只替换已有记录；已被上限挤掉的旧步骤不再回填，避免历史顺序倒错。 */
function replaceEntry(entries: RunActivityStep[], step: RunActivityStep): RunActivityStep[] {
  const index = entries.findIndex((entry) => entry.id === step.id);
  if (index === -1) return entries;
  const next = [...entries];
  next[index] = step;
  return next;
}

function closeCurrent(
  entries: RunActivityStep[],
  current: RunActivityStep | null,
  at: number,
): RunActivityStep[] {
  if (!current) return entries;
  const done = finishedStep(current, at, "done");
  return entries.some((entry) => entry.id === current.id)
    ? replaceEntry(entries, done)
    : prependEntry(entries, done);
}

function fromEvent(event: PiHostProgress, at: number, id: string): RunActivityStep | undefined {
  if (!event.activity) return undefined;
  return {
    id,
    kind: event.activity.kind,
    label: event.activity.label,
    detail: event.activity.detail,
    toolName: event.activity.toolName,
    startedAt: iso(at),
    status: "running",
  };
}

/**
 * 单条 progress 驱动的活动转移。工具调用写工作记录；assistant 文本块聚合成
 * 一条持续更新的回复流，不再向 entries 写入「中间说明」条目。
 */
export function reduceRunActivity(
  previous: RunActivitySnapshot | undefined,
  event: PiHostProgress,
  at: number,
): RunActivitySnapshot | undefined {
  if (event.kind === "text_delta") {
    const delta = event.text ?? "";
    if (!delta) return undefined;
    const snapshot = previous ?? { current: null, entries: [], updatedAt: at };
    const pendingText = `${snapshot.pendingText ?? ""}${delta}`;
    const blockText = cleanTextBlock(pendingText);
    const nextText = [snapshot.replyText, blockText].filter(Boolean).join("\n\n").trim();
    const previousText = streamTextOf(snapshot);
    return {
      ...snapshot,
      pendingText,
      ...(blockText ? { latestKind: "response_stream" as const } : {}),
      ...(nextText !== previousText ? { streamUpdatedAt: at } : {}),
      updatedAt: at,
    };
  }

  if (event.kind === "text_end") {
    const blockText = cleanTextBlock(event.text ?? previous?.pendingText ?? "");
    if (!previous) {
      if (!blockText) return undefined;
      return {
        current: null,
        entries: [],
        replyText: blockText,
        pendingText: undefined,
        latestKind: "response_stream",
        streamUpdatedAt: at,
        updatedAt: at,
      };
    }
    const nextText = [previous.replyText, blockText].filter(Boolean).join("\n\n").trim();
    const previousText = streamTextOf(previous);
    return {
      ...previous,
      replyText: nextText,
      pendingText: undefined,
      ...(blockText ? { latestKind: "response_stream" as const } : {}),
      ...(nextText !== previousText ? { streamUpdatedAt: at } : {}),
      updatedAt: at,
    };
  }

  const entries = previous?.entries ?? [];
  const current = previous?.current ?? null;

  if (event.kind === "mcp_surface_failed") {
    const step: RunActivityStep = {
      id: `mcp_surface:${at}`,
      kind: "mcp",
      label: "MCP 工具面刷新失败",
      ...(event.message ? { detail: clipDetail(event.message) } : {}),
      toolName: "mcp",
      startedAt: iso(at),
      finishedAt: iso(at),
      status: "error",
      durationMs: 0,
    };
    return {
      ...previous,
      current,
      entries: prependEntry(entries, step),
      latestKind: "activity",
      updatedAt: at,
    };
  }

  if (event.kind === "tool_start") {
    if (!event.activity) return undefined;
    const step = fromEvent(event, at, event.toolCallId ?? `${event.activity.toolName}:${at}`);
    if (!step) return undefined;
    if (current?.id === step.id) {
      const same = { ...step, startedAt: current.startedAt };
      return {
        ...previous,
        current: same,
        entries: replaceEntry(entries, same),
        latestKind: "activity",
        updatedAt: at,
      };
    }
    const closed = closeCurrent(entries, current, at);
    return {
      ...previous,
      current: step,
      entries: prependEntry(closed, step),
      latestKind: "activity",
      updatedAt: at,
    };
  }

  const status: RunActivityStatus = event.isError ? "error" : "done";
  const target =
    current && (!event.toolCallId || current.id === event.toolCallId)
      ? current
      : entries.find((entry) => entry.id === event.toolCallId);
  if (target) {
    const step = finishedStep(target, at, status, event.durationMs);
    return {
      ...previous,
      current: current?.id === step.id ? null : current,
      entries: replaceEntry(entries, step),
      latestKind: "activity",
      updatedAt: at,
    };
  }

  // 没看到 start 也要留下 end 的事实：宁可直接给一条已完成记录。
  if (!event.activity) return undefined;
  const step = fromEvent(event, at, event.toolCallId ?? `${event.activity.toolName}:${at}`);
  if (!step) return undefined;
  return {
    ...previous,
    current,
    entries: prependEntry(entries, finishedStep(step, at, status, event.durationMs)),
    latestKind: "activity",
    updatedAt: at,
  };
}

export function recordRunActivity(runId: string, event: PiHostProgress, at: number): void {
  const store = activityStore();
  const next = reduceRunActivity(store.get(runId), event, at);
  if (next) store.set(runId, next);
}

/** 活动只在 run 仍在运行时有意义；run 收尾后由 executeRun 清掉。 */
export function readRunActivity(runId: string): RunActivity | undefined {
  const snapshot = activityStore().get(runId);
  if (!snapshot) return undefined;
  const text = streamTextOf(snapshot);
  if (snapshot.entries.length === 0 && !text) return undefined;
  return {
    current: snapshot.current,
    entries: snapshot.entries,
    updatedAt: iso(snapshot.updatedAt),
    ...(text
      ? {
          responseStream: {
            text,
            updatedAt: iso(snapshot.streamUpdatedAt ?? snapshot.updatedAt),
          },
        }
      : {}),
    ...(snapshot.latestKind ? { latestKind: snapshot.latestKind } : {}),
  };
}

/** 回复流聚合文本；与运行中的 responseStream.text 使用同一套清洗规则。 */
export function readRunReplyText(runId: string): string | undefined {
  const snapshot = activityStore().get(runId);
  const text = streamTextOf(snapshot);
  return text || undefined;
}

export function clearRunActivity(runId: string): void {
  activityStore().delete(runId);
}

/**
 * 收尾快照：把仍在执行的步骤收口成终态，并清掉 current。
 * 这里只取快照、不删内存；写入 run 行成功后由调用方 clearRunActivity，
 * 避免落库失败时把仅存的历史一起丢掉。回复流字段只存在于运行中快照，不落库。
 */
export function settleRunActivity(
  runId: string,
  status: "completed" | "failed" | "aborted" | "interrupted",
  at: number,
): RunActivity | undefined {
  const snapshot = activityStore().get(runId);
  if (!snapshot) return undefined;
  const reply = streamTextOf(snapshot);
  snapshot.replyText = reply || undefined;
  snapshot.pendingText = undefined;
  const history =
    snapshot.current && !snapshot.entries.some((entry) => entry.id === snapshot.current?.id)
      ? prependEntry(snapshot.entries, snapshot.current)
      : snapshot.entries;
  if (history.length === 0) return undefined;
  const stepStatus: RunActivityStatus = status === "completed" ? "done" : "error";
  const entries = history.map((entry) =>
    entry.status === "running" ? finishedStep(entry, at, stepStatus) : entry,
  );
  return { current: null, entries, updatedAt: iso(at) };
}
