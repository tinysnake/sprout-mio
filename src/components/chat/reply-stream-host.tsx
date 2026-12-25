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
import { replyStreamView, resolveReplyStreamTarget } from "./reply-stream-state";

const LOOKUP_ATTEMPTS = 4;
const LOOKUP_RETRY_MS = 900;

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
  loadRun,
}: {
  chatId: string;
  messages: ChatResult<Message[]>;
  runState: AgentRunResult<ChatRunState>;
  runActivityByMessage?: ReadonlyMap<string, ChatRunActivity>;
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
  const inFlight = useRef(new Set<string>());
  const sessionForChat = session && session.chatId === chatId ? session : null;
  const sessionRunId = sessionForChat?.runId ?? null;

  useEffect(() => {
    setSession(null);
  }, [chatId]);

  useLayoutEffect(() => {
    if (!runState.ok) return;
    for (const row of runState.data.active) {
      const text = row.activity?.responseStream?.text;
      if (text) remembered.current.set(row.id, text);
    }
  }, [runState]);

  const activeRows = runState.ok ? runState.data.active : [];
  const sessionRow =
    sessionRunId === null ? undefined : activeRows.find((row) => row.id === sessionRunId);
  const liveText = sessionRow?.activity?.responseStream?.text || undefined;
  const settledActivity =
    sessionRunId === null
      ? undefined
      : [...(runActivityByMessage?.values() ?? [])].find((record) => record.runId === sessionRunId);
  const lookedUpMessageId = sessionRunId === null ? undefined : lookedUp.get(sessionRunId);
  const target =
    sessionRunId === null
      ? undefined
      : resolveReplyStreamTarget({
          runId: sessionRunId,
          hasActiveRow: sessionRow !== undefined,
          settledAssistantMessageId: settledActivity?.assistantMessageId,
          latestRun: runState.ok ? runState.data.latest : null,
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
    if (inFlight.current.has(runId)) return;
    inFlight.current.add(runId);
    let alive = true;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (messageId: string) => {
      if (!alive) return;
      setLookedUp((previous) => {
        if (previous.get(runId) === messageId) return previous;
        const next = new Map(previous);
        next.set(runId, messageId);
        return next;
      });
    };
    const lookup = async () => {
      attempts += 1;
      try {
        const result = await (loadRun ?? getChatRunFn)({ data: { chatId, runId } });
        if (!alive) return;
        if (result.ok) {
          if (result.data.assistantMessageId) {
            finish(result.data.assistantMessageId);
            return;
          }
          if (result.data.status === "queued" || result.data.status === "running") {
            if (attempts < LOOKUP_ATTEMPTS) {
              timer = setTimeout(() => void lookup(), LOOKUP_RETRY_MS);
              return;
            }
            finish("");
            return;
          }
          finish("");
          return;
        }
      } catch {
        // 查询失败与轮询错误一样只保留现有正文；后面按退避重试。
      }
      if (!alive) return;
      if (attempts < LOOKUP_ATTEMPTS) timer = setTimeout(() => void lookup(), LOOKUP_RETRY_MS);
      else finish("");
    };
    void lookup();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
      inFlight.current.delete(runId);
    };
  }, [needsRunLookup, sessionRunId, chatId, loadRun]);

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
