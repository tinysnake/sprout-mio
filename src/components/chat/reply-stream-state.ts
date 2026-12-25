export type ReplyStreamViewInput = {
  liveText?: string;
  finalText?: string;
  rememberedText?: string;
  initialText: string;
  streaming: boolean;
};

export type ReplyStreamView = {
  text: string;
  streaming: boolean;
};

/**
 * 弹窗正文的取值顺序：已经落库的最终消息 > 当前活动快照 > 以前见过的正文。
 * 终态先到、最终消息晚到或读取短暂失败时，不回退到打开弹窗那一刻的旧文本。
 */
export function replyStreamView({
  liveText,
  finalText,
  rememberedText,
  initialText,
  streaming,
}: ReplyStreamViewInput): ReplyStreamView {
  return {
    text: finalText || liveText || rememberedText || initialText,
    streaming: streaming && !finalText,
  };
}

export const REPLY_STREAM_LOOKUP_ATTEMPTS = 4;
export const REPLY_STREAM_LOOKUP_RETRY_MS = 900;

export type ReplyStreamLookupResponse =
  | { ok: true; status: string; assistantMessageId?: string | null }
  | { ok: false };

export type ReplyStreamRunLookup = {
  /** 立即尝试一次；失败或 run 尚未进入终态时在预算内定时重试。 */
  start: () => void;
  /** 宿主每次成功轮询后调用；预算耗尽后仍可按冷却时间重新查询。 */
  poll: () => void;
  dispose: () => void;
};

/**
 * 按 runId 查询最终消息的调度器。查询失败或仍处于 queued/running 时不缓存结果，
 * 只保留重试资格；只有拿到 assistantMessageId，或服务端确认终态且没有消息，
 * 才调用 onResolved（空字符串表示确认没有最终消息）。
 */
export function createReplyStreamRunLookup({
  load,
  onResolved,
  now = Date.now,
  schedule = (task, delayMs) => setTimeout(task, delayMs),
  cancel = (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
}: {
  load: () => Promise<ReplyStreamLookupResponse>;
  onResolved: (messageId: string) => void;
  now?: () => number;
  schedule?: (task: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
}): ReplyStreamRunLookup {
  let attempts = 0;
  let inFlight = false;
  let disposed = false;
  let timer: unknown;
  let lastAttemptAt = -Infinity;

  const clearTimer = () => {
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
  };

  const settle = (fromPoll: boolean, result: ReplyStreamLookupResponse | null) => {
    inFlight = false;
    if (disposed) return;
    if (result?.ok) {
      if (result.assistantMessageId) {
        clearTimer();
        onResolved(result.assistantMessageId);
        return;
      }
      if (result.status !== "queued" && result.status !== "running") {
        clearTimer();
        onResolved("");
        return;
      }
    }
    if (!fromPoll && attempts < REPLY_STREAM_LOOKUP_ATTEMPTS) {
      timer = schedule(() => {
        timer = undefined;
        attempt(false);
      }, REPLY_STREAM_LOOKUP_RETRY_MS);
    }
  };

  const attempt = (fromPoll: boolean) => {
    if (disposed || inFlight) return;
    const at = now();
    if (fromPoll && at - lastAttemptAt < REPLY_STREAM_LOOKUP_RETRY_MS) return;
    clearTimer();
    inFlight = true;
    lastAttemptAt = at;
    attempts += 1;
    let task: Promise<ReplyStreamLookupResponse>;
    try {
      task = load();
    } catch {
      settle(fromPoll, null);
      return;
    }
    void task.then(
      (result) => settle(fromPoll, result),
      () => settle(fromPoll, null),
    );
  };

  return {
    start() {
      attempt(false);
    },
    poll() {
      attempt(true);
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}

export type ReplyStreamTargetInput = {
  runId: string;
  /** 这个 run 是否还在运行中的活动列表里。 */
  hasActiveRow: boolean;
  /** 已结束 run 落库的工具记录带出的产出消息；只取 runId 匹配的那条。 */
  settledAssistantMessageId?: string;
  /** 已结束工作侧记录自带的独立回复流（没有最终消息）。 */
  settledReplyText?: string;
  /** 是否已有按 runId 匹配的已结束记录：没有消息的工作侧记录据此免去最终消息查询。 */
  hasSettledRecord?: boolean;
  /** 轮询里最新的 run 摘要；仅当它就是本次 run 时采用。 */
  latestRun?: { id: string; assistantMessageId?: string | null } | null;
  /** run 摘要查询结果：undefined 表示尚未查询，空字符串表示已确认没有最终消息。 */
  lookedUpMessageId?: string;
  /** 当前消息列表；读取失败或未到达时传 undefined。 */
  messages?: readonly { id: string; body: string }[];
};

export type ReplyStreamTarget = {
  assistantMessageId?: string;
  finalText?: string;
  needsRunLookup: boolean;
};

/**
 * 定位本次 run 的最终聊天消息。群聊里并发 run 的 latest 可能已经指向别的 run，
 * 所以只认 runId 匹配的已结束记录或按 runId 查询到的摘要，不借用 latest 的消息。
 */
export function resolveReplyStreamTarget({
  runId,
  hasActiveRow,
  settledAssistantMessageId,
  settledReplyText,
  hasSettledRecord,
  latestRun,
  lookedUpMessageId,
  messages,
}: ReplyStreamTargetInput): ReplyStreamTarget {
  const latestAssistantMessageId =
    latestRun?.id === runId ? (latestRun.assistantMessageId ?? undefined) : undefined;
  const assistantMessageId =
    settledAssistantMessageId ||
    latestAssistantMessageId ||
    (lookedUpMessageId ? lookedUpMessageId : undefined);
  const finalText = assistantMessageId
    ? messages?.find((message) => message.id === assistantMessageId)?.body
    : settledReplyText;
  const settled = hasSettledRecord ?? settledReplyText !== undefined;
  const needsRunLookup =
    !hasActiveRow &&
    !settledAssistantMessageId &&
    !latestAssistantMessageId &&
    !settled &&
    lookedUpMessageId === undefined;
  return {
    ...(assistantMessageId ? { assistantMessageId } : {}),
    ...(finalText !== undefined ? { finalText } : {}),
    needsRunLookup,
  };
}
