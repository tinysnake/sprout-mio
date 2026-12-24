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

export const OBSERVE_EXPOSURE_ENTRY_TYPE = "sprout_observe_exposure";

/** Tool call ids of every successful observe result currently carried by a request. */
export function observeResultIds(messages: unknown[]): string[] {
  const ids: string[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as ObserveResultMessage;
    if (isObserveResult(message)) ids.push(message.toolCallId!);
  }
  return ids;
}

/**
 * Seed per-result exposure counters from persisted session entries on the
 * current branch. New sessions persist one custom exposure entry per model
 * request before the model call, so an interrupted request still counts. Older
 * sessions only have assistant replies: count those after the result until the
 * first per-request exposure record for that result, then use exposure records.
 */
export function initialObserveExposureCounts(entries: unknown[]): Map<string, number> {
  const counts = new Map<
    string,
    { exposures: number; legacyAssistants: number; sawExposure: boolean }
  >();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as {
      type?: string;
      customType?: string;
      data?: { toolCallIds?: unknown };
      message?: ObserveResultMessage;
    };
    if (entry.type === "custom" && entry.customType === OBSERVE_EXPOSURE_ENTRY_TYPE) {
      const ids = entry.data?.toolCallIds;
      if (!Array.isArray(ids)) continue;
      for (const id of ids) {
        if (typeof id !== "string") continue;
        const state = counts.get(id);
        if (!state) continue;
        state.exposures += 1;
        state.sawExposure = true;
      }
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    if (isObserveResult(entry.message)) {
      const id = entry.message.toolCallId!;
      counts.set(id, { exposures: 0, legacyAssistants: 0, sawExposure: false });
    } else if (entry.message.role === "assistant") {
      for (const state of counts.values()) {
        if (!state.sawExposure) state.legacyAssistants += 1;
      }
    }
  }
  return new Map(
    Array.from(counts, ([id, state]) => [id, state.exposures + state.legacyAssistants]),
  );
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
