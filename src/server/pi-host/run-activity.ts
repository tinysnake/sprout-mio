import type { RunActivity, RunActivityStep, RunActivityStatus } from "../../contracts/agent-run";
import { RUN_ACTIVITY_ENTRY_LIMIT } from "../../contracts/agent-run";
import type { PiHostProgress } from "./protocol";

/** 进程内的 run 活动快照；时间存毫秒，读出时再转 ISO。 */
export type RunActivitySnapshot = {
  current: RunActivityStep | null;
  entries: RunActivityStep[];
  /** 正在流式接收的 assistant 文本；只在进程内聚合，不进入对外快照。 */
  pendingText?: string;
  replyText?: string;
  updatedAt: number;
};

const ASSISTANT_LABEL = "中间说明";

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

/** 模型协议标记只供宿主解析，不能进入公开活动记录或中断时的兜底回复。 */
function withoutBrainResultMarker(value: string, streaming = false): string {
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
 * 单条 progress 驱动的活动转移。工具调用照旧写工作记录；每个 assistant 文本块
 * 在 `text_end` 时落一条独立的「中间说明」，全文留在内存供服务器停止时收尾。
 */
export function reduceRunActivity(
  previous: RunActivitySnapshot | undefined,
  event: PiHostProgress,
  at: number,
): RunActivitySnapshot | undefined {
  if (event.kind === "text_delta") {
    const delta = event.text ?? "";
    if (!delta) return undefined;
    const previousEntries = previous?.entries ?? [];
    const current = previous?.current ?? null;
    const pendingText = `${previous?.pendingText ?? ""}${delta}`;
    const detail = clipDetail(withoutBrainResultMarker(pendingText, true));
    if (current?.kind === "assistant") {
      const step = { ...current, detail };
      return {
        ...previous,
        current: step,
        entries: replaceEntry(previousEntries, step),
        pendingText,
        updatedAt: at,
      };
    }
    const entries = closeCurrent(previousEntries, current, at);
    const step: RunActivityStep = {
      id: `assistant:${at}:${entries.length}`,
      kind: "assistant",
      label: ASSISTANT_LABEL,
      detail,
      toolName: "assistant",
      startedAt: iso(at),
      status: "running",
    };
    return {
      ...previous,
      current: step,
      entries,
      pendingText,
      updatedAt: at,
    };
  }

  if (event.kind === "text_end") {
    const text = withoutBrainResultMarker(event.text ?? previous?.pendingText ?? "", true).trim();
    const entries = previous?.entries ?? [];
    const current = previous?.current ?? null;
    if (!text) {
      return current?.kind === "assistant"
        ? { ...previous, current: null, entries, pendingText: undefined, updatedAt: at }
        : undefined;
    }
    const step: RunActivityStep = {
      ...finishedStep(
        current?.kind === "assistant"
          ? current
          : {
              id: `assistant:${at}:${entries.length}`,
              kind: "assistant",
              label: ASSISTANT_LABEL,
              detail: clipDetail(text),
              toolName: "assistant",
              startedAt: iso(at),
              status: "running",
            },
        at,
        "done",
      ),
      detail: clipDetail(text),
    };
    return {
      ...previous,
      replyText: [previous?.replyText, text].filter(Boolean).join("\n\n"),
      current: null,
      entries: entries.some((entry) => entry.id === step.id)
        ? replaceEntry(entries, step)
        : prependEntry(entries, step),
      pendingText: undefined,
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
      updatedAt: at,
    };
  }

  if (event.kind === "tool_start") {
    if (!event.activity) return undefined;
    const step = fromEvent(event, at, event.toolCallId ?? `${event.activity.toolName}:${at}`);
    if (!step) return undefined;
    if (current?.id === step.id) {
      const same = { ...step, startedAt: current.startedAt };
      return { ...previous, current: same, entries: replaceEntry(entries, same), updatedAt: at };
    }
    const closed = closeCurrent(entries, current, at);
    return {
      ...previous,
      current: step,
      entries: prependEntry(closed, step),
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
  if (!snapshot || snapshot.entries.length === 0) return undefined;
  return {
    current: snapshot.current,
    entries: snapshot.entries,
    updatedAt: iso(snapshot.updatedAt),
  };
}

export function readRunReplyText(runId: string): string | undefined {
  const snapshot = activityStore().get(runId);
  const text = [snapshot?.replyText, snapshot?.pendingText?.trim()]
    .filter(Boolean)
    .map((part) => withoutBrainResultMarker(part!, true).trim())
    .filter(Boolean)
    .join("\n\n");
  return text || undefined;
}

export function clearRunActivity(runId: string): void {
  activityStore().delete(runId);
}

/**
 * 收尾快照：把仍在执行的步骤收口成终态，并清掉 current。
 * 这里只取快照、不删内存；写入 run 行成功后由调用方 clearRunActivity，
 * 避免落库失败时把仅存的历史一起丢掉。
 */
export function settleRunActivity(
  runId: string,
  status: "completed" | "failed" | "aborted" | "interrupted",
  at: number,
): RunActivity | undefined {
  const snapshot = activityStore().get(runId);
  if (!snapshot) return undefined;
  snapshot.replyText = readRunReplyText(runId);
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
