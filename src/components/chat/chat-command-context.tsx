import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ChatCommandKind,
  ChatCommandOperationView,
  ChatCommandState,
} from "../../contracts/chat-command";
import { getChatCommandStateFn, runChatCommandFn } from "../../server/functions/chat-command";

export type ChatCommandFeedback = {
  kind: "success" | "error";
  message: string;
  retryable: boolean;
} | null;

type ChatCommandContextValue = {
  state: ChatCommandState | null;
  loading: boolean;
  submitting: boolean;
  feedback: ChatCommandFeedback;
  waiting: boolean;
  run: (kind: ChatCommandKind) => Promise<void>;
  retry: () => Promise<void>;
  refresh: () => Promise<void>;
  dismissFeedback: () => void;
};

const ChatCommandContext = createContext<ChatCommandContextValue | null>(null);

const FAILURE_COPY: Record<ChatCommandKind, (timeout: boolean) => string> = {
  compress: (timeout) =>
    timeout
      ? "压缩超时。当前 session 保持不变，可重试。"
      : "压缩失败。当前 session 保持不变，可重试。",
  new_session: () => "开启新会话失败，请重试。",
  clear_history: () => "清除历史失败，请重试。",
};

const SUCCESS_COPY: Record<ChatCommandKind, string> = {
  compress: "压缩完成，已切换 session。",
  new_session: "已开启新会话。",
  clear_history: "已清除所有历史并开启新会话。",
};

function failureFor(operation: ChatCommandOperationView): ChatCommandFeedback {
  return {
    kind: "error",
    message: FAILURE_COPY[operation.kind](Boolean(operation.errorCode?.includes("timeout"))),
    retryable: operation.kind === "compress",
  };
}

function newRequestKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function ChatCommandProvider({
  chatId,
  eligible,
  onChanged,
  children,
}: {
  chatId: string | null;
  eligible: boolean;
  onChanged: () => void;
  children: ReactNode;
}) {
  const [state, setState] = useState<ChatCommandState | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<ChatCommandFeedback>(null);
  const [pollToken, setPollToken] = useState(0);
  const generation = useRef(0);
  const lastOperation = useRef<string | null>(null);
  const lastKind = useRef<ChatCommandKind>("compress");
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    generation.current += 1;
    lastOperation.current = null;
    setState(null);
    setFeedback(null);
    setSubmitting(false);
    setLoading(false);
  }, [chatId, eligible]);

  const refresh = useCallback(async () => {
    if (!chatId || !eligible) return;
    const token = ++generation.current;
    setLoading(true);
    try {
      const result = await getChatCommandStateFn({ data: { chatId } });
      if (!alive.current || token !== generation.current) return;
      if (result.ok) {
        setState(result.data);
        if (result.data.operation) {
          const op = result.data.operation;
          lastKind.current = op.kind;
          if (op.state === "failed" && lastOperation.current !== op.id) {
            lastOperation.current = op.id;
            setFeedback(failureFor(op));
          } else if (op.state === "running") {
            lastKind.current = op.kind;
            lastOperation.current = op.id;
          }
        }
      }
    } catch {
      // 状态读取失败不阻塞页面；下次操作或轮询仍会重新读取。
    } finally {
      if (alive.current && token === generation.current) setLoading(false);
    }
  }, [chatId, eligible]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const operation = state?.operation ?? null;
  const running = operation?.state === "running";
  const runningKind = running ? operation.kind : null;

  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => {
      void refresh();
    }, 600);
    return () => window.clearTimeout(timer);
  }, [running, state, pollToken, refresh]);

  const previous = useRef<{ id: string; state: string } | null>(null);
  useEffect(() => {
    if (!operation) {
      previous.current = null;
      return;
    }
    const prev = previous.current;
    if (
      prev &&
      prev.id === operation.id &&
      prev.state === "running" &&
      operation.state !== "running"
    ) {
      if (operation.state === "succeeded") {
        setFeedback({
          kind: "success",
          message: SUCCESS_COPY[operation.kind],
          retryable: false,
        });
        onChanged();
      } else if (operation.state === "failed") {
        setFeedback(failureFor(operation));
      }
    }
    previous.current = { id: operation.id, state: operation.state };
  }, [operation, onChanged]);

  const run = useCallback(
    async (kind: ChatCommandKind) => {
      if (!chatId || !eligible || submitting) return;
      setSubmitting(true);
      setFeedback(null);
      lastKind.current = kind;
      try {
        const result = await runChatCommandFn({
          data: { chatId, kind, requestKey: newRequestKey() },
        });
        if (!alive.current) return;
        if (!result.ok) {
          setFeedback({
            kind: "error",
            message:
              result.error.message ||
              (kind === "compress"
                ? "压缩失败。当前 session 保持不变，可重试。"
                : "命令执行失败，请重试。"),
            retryable: kind === "compress",
          });
          return;
        }
        const next = result.data.operation;
        lastOperation.current = next.id;
        setState(result.data.state);
        if (next.state === "succeeded") {
          setFeedback({
            kind: "success",
            message: SUCCESS_COPY[next.kind],
            retryable: false,
          });
          onChanged();
        } else if (next.state === "failed") {
          setFeedback(failureFor(next));
        }
        setPollToken((value) => value + 1);
      } catch {
        if (!alive.current) return;
        setFeedback({
          kind: "error",
          message:
            kind === "compress"
              ? "压缩失败。当前 session 保持不变，可重试。"
              : "命令执行失败，请重试。",
          retryable: kind === "compress",
        });
      } finally {
        if (alive.current) setSubmitting(false);
      }
    },
    [chatId, eligible, submitting, onChanged],
  );

  const retry = useCallback(async () => {
    await run(lastKind.current);
  }, [run]);

  const dismissFeedback = useCallback(() => setFeedback(null), []);

  const value = useMemo<ChatCommandContextValue>(
    () => ({
      state,
      loading,
      submitting,
      feedback,
      waiting: runningKind === "compress",
      run,
      retry,
      refresh,
      dismissFeedback,
    }),
    [state, loading, submitting, feedback, runningKind, run, retry, refresh, dismissFeedback],
  );

  return <ChatCommandContext.Provider value={value}>{children}</ChatCommandContext.Provider>;
}

export function useChatCommand(): ChatCommandContextValue | null {
  return useContext(ChatCommandContext);
}
