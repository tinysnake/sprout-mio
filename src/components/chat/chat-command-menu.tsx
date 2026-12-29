import { useEffect, useRef, useState } from "react";
import {
  ChevronUp,
  LoaderCircle,
  MessageSquarePlus,
  Minimize2,
  MoreHorizontal,
  Trash2,
} from "lucide-react";
import type { ChatCommandKind } from "../../contracts/chat-command";
import type { Chat } from "../../contracts/chat";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { useChatCommand } from "./chat-command-context";

const COMMAND_COPY: Record<
  ChatCommandKind,
  { title: string; description: string[]; icon: typeof Minimize2; danger?: boolean }
> = {
  compress: {
    title: "压缩",
    description: [
      "立即触发闲置时的 session 切换。成功后进入新的 session，保留 Chat 聊天记录。",
      "最长等待 2 分钟，期间暂停发送消息。超时后当前 session 保持不变。",
    ],
    icon: Minimize2,
  },
  new_session: {
    title: "开启新会话",
    description: [
      "切换到全新空 session。Chat 聊天记录与本地旧 session 文件保留，新 session 从空上下文开始。",
    ],
    icon: MessageSquarePlus,
  },
  clear_history: {
    title: "清除所有历史",
    description: [
      "清除当前 Chat 的全部聊天记录，保留 Chat，并切换到全新空 session。附件、图片、生成文件和 session 文件会保留。",
    ],
    icon: Trash2,
    danger: true,
  },
};

const REASON_COPY = {
  unsupported: "此 Chat 不支持命令。",
  new_chat: "暂无消息或 session。",
  empty_session: "当前 session 尚无可压缩内容。",
  active_run: "Run 执行中，结束后可用。",
  command_running: "正在压缩，最长 2 分钟。完成前暂停发送消息。",
  auto_summary_running: "自动摘要进行中，请稍候。",
} as const;

export function isCommandMenuChat(chat: Pick<Chat, "kind" | "collabKind">): boolean {
  if (chat.kind === "dm" || chat.kind === "crew") return true;
  return chat.kind === "collab" && chat.collabKind !== "system";
}

export function ChatCommandNotice({ onRetry }: { onRetry?: () => void }) {
  const command = useChatCommand();
  if (!command) return null;
  const { feedback, waiting, retry } = command;
  if (waiting) {
    return (
      <div
        role="status"
        data-testid="chat-command-notice"
        className="flex shrink-0 items-center gap-2 border-t border-border bg-secondary px-6 py-2 text-[11px] text-muted-foreground max-desktop:px-3"
      >
        <Icon as={LoaderCircle} size={13} className="animate-spin" />
        正在压缩，最长 2 分钟。完成前暂停发送消息。
      </div>
    );
  }
  if (!feedback) return null;
  return (
    <div
      role={feedback.kind === "error" ? "alert" : "status"}
      data-testid="chat-command-notice"
      className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-6 py-2 text-[11px] max-desktop:px-3 ${
        feedback.kind === "error"
          ? "bg-destructive-soft text-destructive"
          : "bg-secondary text-muted-foreground"
      }`}
    >
      <span>{feedback.message}</span>
      {feedback.retryable && (
        <button
          type="button"
          data-testid="retry-compress"
          className="font-medium text-primary underline underline-offset-3"
          onClick={() => (onRetry ?? retry)()}
        >
          重试压缩
        </button>
      )}
    </div>
  );
}

export function ChatCommandMenu({ chat }: { chat: Pick<Chat, "id" | "kind" | "collabKind"> }) {
  const command = useChatCommand();
  const [open, setOpen] = useState(false);
  const [confirmKind, setConfirmKind] = useState<ChatCommandKind | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !confirmKind) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, confirmKind]);

  if (!command || !isCommandMenuChat(chat)) return null;
  const state = command.state;
  const disabledReasons = state
    ? (
        Object.values(state.commands) as {
          enabled: boolean;
          disabledReason: keyof typeof REASON_COPY | null;
        }[]
      )
        .map((item) => item.disabledReason)
        .filter((reason): reason is keyof typeof REASON_COPY => Boolean(reason))
    : [];
  const reason = disabledReasons[0] ?? null;
  const operation = state?.operation ?? null;
  const menuNote = command.waiting
    ? REASON_COPY.command_running
    : operation?.state === "failed"
      ? null
      : reason
        ? REASON_COPY[reason]
        : null;

  const disabled = !state || !state.supported || command.submitting;
  const confirm = confirmKind ? COMMAND_COPY[confirmKind] : null;
  const collabClear = chat.kind === "collab";

  const choose = (kind: ChatCommandKind) => {
    if (!state || !state.commands[kind].enabled || command.submitting) return;
    setOpen(false);
    setConfirmKind(kind);
  };

  return (
    <div
      ref={root}
      data-testid="chat-command-menu"
      className="relative z-10 shrink-0 border-t border-border bg-secondary px-3 py-2 max-desktop:min-h-14.25 max-desktop:px-3"
    >
      <div className="flex justify-end">
        <button
          type="button"
          data-testid="chat-command-trigger"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls="chat-command-group"
          disabled={disabled}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-8 items-center gap-1.75 rounded-control border border-transparent px-1.5 text-[11px] text-foreground hover:border-input aria-expanded:border-border aria-expanded:bg-selected disabled:opacity-45 max-desktop:min-h-11"
        >
          <Icon as={MoreHorizontal} size={14} />
          命令菜单
          <Icon as={ChevronUp} size={14} className={open ? "rotate-180" : ""} />
        </button>
      </div>
      {open && (
        <div
          id="chat-command-group"
          role="menu"
          aria-label="命令菜单"
          className="absolute right-2 bottom-[calc(100%-3px)] z-30 w-[min(204px,calc(100%-16px))] rounded-container border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {(["compress", "new_session", "clear_history"] as const).map((kind, index) => {
            const copy = COMMAND_COPY[kind];
            const availability = state?.commands[kind];
            const isDisabled = !availability?.enabled || command.submitting;
            return (
              <div key={kind}>
                {index === 2 && <div className="mx-1.5 my-0.5 border-t border-border" />}
                <button
                  type="button"
                  role="menuitem"
                  data-testid={`chat-command-${kind}`}
                  aria-describedby="chat-command-note"
                  disabled={isDisabled}
                  onClick={() => choose(kind)}
                  className={`flex min-h-7.75 w-full items-center gap-2 rounded-control px-1.75 py-1 text-left text-xs hover:bg-hover disabled:pointer-events-none disabled:opacity-45 max-desktop:min-h-10.5 ${
                    copy.danger ? "text-destructive hover:bg-destructive-soft" : "text-foreground"
                  }`}
                >
                  <Icon as={copy.icon} size={14} />
                  {copy.title}
                </button>
              </div>
            );
          })}
          {menuNote && (
            <p
              id="chat-command-note"
              data-testid="chat-command-reason"
              className="px-1.5 pt-1 pb-0.5 text-[11px] leading-4 text-muted-foreground"
            >
              {menuNote}
            </p>
          )}
        </div>
      )}
      <Dialog
        open={confirmKind !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmKind(null);
        }}
      >
        {confirm && confirmKind && (
          <DialogContent showCloseButton={false} data-testid="chat-command-confirm">
            <DialogHeader>
              <DialogTitle>确认{confirm.title}？</DialogTitle>
              <DialogDescription data-testid="chat-command-description" className="space-y-2">
                {confirm.description.map((line) => (
                  <span key={line} className="block">
                    {line}
                  </span>
                ))}
                {confirmKind === "clear_history" && (
                  <span className="block text-destructive" data-testid="chat-command-warning">
                    {collabClear
                      ? "此操作不可恢复。协作 Chat 双方的共享记录会一起清空。"
                      : "此操作不可恢复。"}
                  </span>
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                data-testid="chat-command-cancel"
                autoFocus
                onClick={() => setConfirmKind(null)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant={confirm.danger ? "destructive" : "default"}
                data-testid="chat-command-confirm-button"
                loading={command.submitting}
                onClick={() => {
                  const kind = confirmKind;
                  setConfirmKind(null);
                  void command.run(kind);
                }}
              >
                {confirm.title}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
