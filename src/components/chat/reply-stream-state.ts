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

export type ReplyStreamTargetInput = {
  runId: string;
  /** 这个 run 是否还在运行中的活动列表里。 */
  hasActiveRow: boolean;
  /** 已结束 run 落库的工具记录带出的产出消息；只取 runId 匹配的那条。 */
  settledAssistantMessageId?: string;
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
    : undefined;
  const needsRunLookup =
    !hasActiveRow &&
    !settledAssistantMessageId &&
    !latestAssistantMessageId &&
    lookedUpMessageId === undefined;
  return {
    ...(assistantMessageId ? { assistantMessageId } : {}),
    ...(finalText !== undefined ? { finalText } : {}),
    needsRunLookup,
  };
}
