export const OBSERVE_STALE_TEXT = "此观察结果已过时。如仍需该信息，请重新调用 `sprout_observe`。";

type ObserveResultMessage = {
  role?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
};

function isObserveResult(message: ObserveResultMessage): boolean {
  return (
    message.role === "toolResult" &&
    message.toolName === "sprout_observe" &&
    !message.isError &&
    typeof message.toolCallId === "string"
  );
}

/**
 * Seed per-result exposure counters from persisted session entries. For every
 * successful sprout_observe tool result, count assistant entries after it: each
 * prior model request that carried the result produced one assistant entry.
 */
export function initialObserveExposureCounts(entries: unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: string; message?: ObserveResultMessage };
    if (entry.type !== "message" || !entry.message) continue;
    if (isObserveResult(entry.message)) {
      counts.set(entry.message.toolCallId!, counts.get(entry.message.toolCallId!) ?? 0);
    } else if (entry.message.role === "assistant") {
      for (const [id, count] of counts) counts.set(id, count + 1);
    }
  }
  return counts;
}

/**
 * Model-facing context hook: count each request carrying an observe result and
 * replace the body with the fixed stale hint from the third request onward.
 * The returned list is a model-facing copy; session entries are untouched.
 */
export function applyObserveStaleness<T>(messages: T[], counts: Map<string, number>): T[] {
  let changed = false;
  const next = messages.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const message = raw as ObserveResultMessage;
    if (!isObserveResult(message)) return raw;
    const id = message.toolCallId!;
    const seen = (counts.get(id) ?? 0) + 1;
    counts.set(id, seen);
    if (seen <= 2) return raw;
    changed = true;
    return {
      ...(raw as Record<string, unknown>),
      content: [{ type: "text", text: OBSERVE_STALE_TEXT }],
      details: undefined,
    } as T;
  });
  return changed ? next : messages;
}
