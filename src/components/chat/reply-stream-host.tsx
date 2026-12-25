import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  AgentRunResult,
  ChatRunActivity,
  ChatRunState,
  ChatRunSummary,
} from "../../contracts/agent-run";
import type { ChatResult, Message } from "../../contracts/chat";
import { getChatRunFn } from "../../server/functions/agent-run";
import { ReplyStreamDialog, type ReplySession } from "./reply-stream";
import { allActiveRunRows } from "./chat-run-display";
import {
  createReplyStreamRunLookup,
  replyStreamView,
  resolveReplyStreamTarget,
  type ReplyStreamRunLookup,
} from "./reply-stream-state";

type OpenReplySession = ReplySession & { chatId: string };

type RunLookup = (input: {
  data: { chatId: string; runId: string };
}) => Promise<AgentRunResult<ChatRunSummary>>;

/**
 * 回复流弹窗的宿主状态。它挂在不随 messages / runState 读取错误分支切换的组件里：
 * 单次轮询失败、终态先到或最终消息延迟到达，都只会更新正文，不会把弹窗卸载掉。
 */
export function useReplyStreamOverlay({
  chatId,
  messages,
  runState,
  runActivityByMessage,
  settledRunsByRun,
  loadRun,
}: {
  chatId: string;
  messages: ChatResult<Message[]>;
  runState: AgentRunResult<ChatRunState>;
  runActivityByMessage?: ReadonlyMap<string, ChatRunActivity>;
  /** 全部已结束记录按 runId 索引，包含没有最终消息的工作侧记录。 */
  settledRunsByRun?: ReadonlyMap<string, ChatRunActivity>;
  /** 生产环境默认查询 run 摘要；演示场景传 null 可禁用（不调用任何服务）。 */
  loadRun?: RunLookup | null;
}): {
  openReplyStream: (runId: string, text: string, trigger: HTMLButtonElement) => void;
  replyDialog: ReactNode;
} {
  const [session, setSession] = useState<OpenReplySession | null>(null);
  // runId → 最终消息 ID；空字符串表示已确认该 run 没有最终消息，不再重复查询。
  const [lookedUp, setLookedUp] = useState<ReadonlyMap<string, string>>(() => new Map());
  const remembered = useRef(new Map<string, string>());
  const lookupRef = useRef<ReplyStreamRunLookup | null>(null);
  const sessionForChat = session && session.chatId === chatId ? session : null;
  const sessionRunId = sessionForChat?.runId ?? null;

  useEffect(() => {
    setSession(null);
  }, [chatId]);

  const allSettledRuns = settledRunsByRun ?? runActivityByMessage;

  useLayoutEffect(() => {
    if (!runState.ok) return;
    for (const row of allActiveRunRows(runState.data)) {
      const text = row.activity?.responseStream?.text;
      if (text) remembered.current.set(row.id, text);
    }
  }, [runState]);

  const activeRows = runState.ok ? allActiveRunRows(runState.data) : [];
  const sessionRow =
    sessionRunId === null ? undefined : activeRows.find((row) => row.id === sessionRunId);
  const liveText = sessionRow?.activity?.responseStream?.text || undefined;
  const settledRecord = sessionRunId === null ? undefined : allSettledRuns?.get(sessionRunId);
  const settledReplyText =
    settledRecord && !settledRecord.assistantMessageId
      ? settledRecord.activity.responseStream?.text
      : undefined;
  const lookedUpMessageId = sessionRunId === null ? undefined : lookedUp.get(sessionRunId);
  const latestCandidates = runState.ok
    ? [runState.data.latest, runState.data.sides?.chat.latest, runState.data.sides?.working.latest]
    : [];
  const latestRun =
    (sessionRunId === null
      ? undefined
      : latestCandidates.find((candidate) => candidate?.id === sessionRunId)) ??
    (runState.ok ? runState.data.latest : null);
  const target =
    sessionRunId === null
      ? undefined
      : resolveReplyStreamTarget({
          runId: sessionRunId,
          hasActiveRow: sessionRow !== undefined,
          settledAssistantMessageId: settledRecord?.assistantMessageId,
          settledReplyText,
          hasSettledRecord: settledRecord !== undefined,
          latestRun,
          lookedUpMessageId,
          messages: messages.ok ? messages.data : undefined,
        });
  const finalText = target?.finalText;

  useLayoutEffect(() => {
    if (sessionRunId !== null && finalText) remembered.current.set(sessionRunId, finalText);
  }, [sessionRunId, finalText]);

  const needsRunLookup =
    sessionForChat !== null &&
    loadRun !== null &&
    runState.ok &&
    lookedUpMessageId === undefined &&
    target?.needsRunLookup === true;

  useEffect(() => {
    if (!needsRunLookup || sessionRunId === null) return;
    const runId = sessionRunId;
    const lookup = createReplyStreamRunLookup({
      load: async () => {
        try {
          const result = await (loadRun ?? getChatRunFn)({ data: { chatId, runId } });
          if (!result.ok) return { ok: false };
          return {
            ok: true,
            status: result.data.status,
            assistantMessageId: result.data.assistantMessageId ?? null,
          };
        } catch {
          return { ok: false };
        }
      },
      onResolved: (messageId) => {
        setLookedUp((previous) => {
          if (previous.get(runId) === messageId) return previous;
          const next = new Map(previous);
          next.set(runId, messageId);
          return next;
        });
      },
    });
    lookupRef.current = lookup;
    lookup.start();
    return () => {
      lookup.dispose();
      if (lookupRef.current === lookup) lookupRef.current = null;
    };
  }, [needsRunLookup, sessionRunId, chatId, loadRun]);

  useEffect(() => {
    if (!needsRunLookup) return;
    lookupRef.current?.poll();
  }, [needsRunLookup, runState]);

  const openReplyStream = useCallback(
    (runId: string, text: string, trigger: HTMLButtonElement) => {
      if (text) remembered.current.set(runId, text);
      setSession({ chatId, runId, text, trigger });
    },
    [chatId],
  );
  const closeReplyStream = useCallback(() => setSession(null), []);
  const rememberedText = sessionRunId === null ? undefined : remembered.current.get(sessionRunId);
  const view = sessionForChat
    ? replyStreamView({
        liveText,
        finalText,
        rememberedText,
        initialText: sessionForChat.text,
        streaming: sessionRow?.status === "running" && Boolean(liveText),
      })
    : null;
  const replyDialog =
    sessionForChat && view ? (
      <ReplyStreamDialog
        session={{ ...sessionForChat, text: view.text, streaming: view.streaming }}
        onClose={closeReplyStream}
      />
    ) : null;

  return { openReplyStream, replyDialog };
}
