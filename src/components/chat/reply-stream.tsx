import { cn } from "cn";
import { ChevronUp, MessageSquareText } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { MessageMarkdown } from "./message-markdown";

export type ReplySession = { runId: string; text: string; trigger: HTMLButtonElement };

export function ReplyStream({
  text,
  onOpen,
}: {
  text: string;
  onOpen?: (trigger: HTMLButtonElement) => void;
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  const clickable = overflow && !!onOpen;

  useLayoutEffect(() => {
    const body = textRef.current;
    if (!body) return;
    const measure = () => {
      // details 收起时没有排版尺寸。再次展开时由 ResizeObserver 重新测量。
      if (!body.clientWidth) return;
      const lineHeight = Number.parseFloat(getComputedStyle(body).lineHeight);
      setOverflow(body.offsetHeight > 5 * lineHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [text, clickable]);

  const content = (
    <>
      <Icon as={MessageSquareText} size={12} className="mt-1 shrink-0 text-muted-foreground" />
      <span
        className={cn(
          "flex max-h-[5lh] min-w-0 flex-1 flex-col justify-end overflow-hidden",
          clickable && "[mask-image:linear-gradient(transparent,black_1lh)]",
        )}
      >
        <span ref={textRef} className="shrink-0 wrap-anywhere whitespace-pre-wrap">
          {text}
        </span>
      </span>
      {clickable && (
        <span className="absolute top-0 left-1/2 grid h-4 w-6 -translate-x-1/2 place-items-center rounded-full bg-card text-muted-foreground">
          <Icon as={ChevronUp} size={16} />
        </span>
      )}
    </>
  );
  const layout =
    "relative flex w-full items-start gap-2 rounded-control text-left text-xs leading-5 text-foreground";
  return (
    <div className="mx-3 border-b border-border py-2">
      {clickable ? (
        <button
          data-testid="reply-stream"
          type="button"
          aria-haspopup="dialog"
          aria-label="查看回复流全文"
          onClick={(event) => onOpen(event.currentTarget)}
          className={cn(
            layout,
            "cursor-pointer hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          )}
        >
          {content}
        </button>
      ) : (
        <div data-testid="reply-stream" className={layout}>
          {content}
        </div>
      )}
    </div>
  );
}

export function ReplyStreamDialog({
  session,
  onClose,
}: {
  session: ReplySession;
  onClose: () => void;
}) {
  const following = useRef(true);
  // Dialog 的 Portal 可能晚于父组件挂载，正文就绪后再定位到末尾。
  const followLatest = useCallback((body: HTMLDivElement | null) => {
    const viewport = body?.parentElement;
    if (!body || !viewport) return;
    const scrollToEnd = () => {
      if (following.current) viewport.scrollTop = viewport.scrollHeight;
    };
    scrollToEnd();
    const observer = new ResizeObserver(scrollToEnd);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        finalFocus={() => (session.trigger.isConnected ? session.trigger : undefined)}
        className="max-h-[76dvh] w-[560px] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 max-desktop:max-h-[78dvh] max-desktop:p-0"
      >
        <DialogHeader className="h-14 justify-center pl-6 max-desktop:pl-5">
          <DialogTitle>回复流</DialogTitle>
        </DialogHeader>
        <div
          className="min-w-0 overflow-y-auto overscroll-contain [overflow-anchor:none] px-6 pb-6 text-sm wrap-anywhere select-text max-desktop:px-5 max-desktop:pb-5"
          onScroll={({ currentTarget }) => {
            const { scrollTop, clientHeight, scrollHeight } = currentTarget;
            following.current = scrollHeight - clientHeight - scrollTop <= 2;
          }}
        >
          <div ref={followLatest}>
            <MessageMarkdown body={session.text} mentions={[]} skills={[]} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
