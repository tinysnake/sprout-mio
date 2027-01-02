import { cn } from "cn";
import { ChevronUp, MessageSquareText } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { MessageMarkdown } from "./message-markdown";
import "./reply-stream.css";

export type ReplySession = {
  runId: string;
  text: string;
  trigger: HTMLButtonElement;
  streaming?: boolean;
};

export const ReplyStream = memo(function ReplyStream({
  text,
  onOpen,
  align = "end",
}: {
  text: string;
  onOpen?: (trigger: HTMLButtonElement) => void;
  /** end：跟随运行末尾；start：从顶部阅读（工作 run 的历史回复流）。 */
  align?: "end" | "start";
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
          "flex max-h-[5lh] min-w-0 flex-1 flex-col overflow-hidden",
          align === "start" ? "justify-start" : "justify-end",
          clickable && (align === "start" ? "reply-stream-fade-bottom" : "reply-stream-fade-top"),
        )}
      >
        <span ref={textRef} className="shrink-0 wrap-anywhere whitespace-pre-wrap">
          {text}
        </span>
      </span>
      {clickable && (
        <span
          className={cn(
            "absolute left-1/2 grid h-4 w-6 -translate-x-1/2 place-items-center rounded-full bg-card text-muted-foreground group-hover:bg-hover group-hover:text-foreground",
            align === "start" ? "bottom-0" : "top-0",
          )}
        >
          <Icon as={ChevronUp} size={16} />
        </span>
      )}
    </>
  );
  const layout =
    "relative flex w-full items-start gap-2 rounded-control text-left text-xs leading-5 text-foreground";
  return (
    <div className="mx-3 border-b border-border py-2" data-reply-align={align}>
      {clickable ? (
        <button
          data-testid="reply-stream"
          data-reply-align={align}
          type="button"
          aria-haspopup="dialog"
          aria-label="查看回复流全文"
          onClick={(event) => onOpen(event.currentTarget)}
          className={cn(
            layout,
            "group cursor-pointer hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          )}
        >
          {content}
        </button>
      ) : (
        <div data-testid="reply-stream" data-reply-align={align} className={layout}>
          {content}
        </div>
      )}
    </div>
  );
});

export function ReplyStreamDialog({
  session,
  onClose,
}: {
  session: ReplySession;
  onClose: () => void;
}) {
  const following = useRef(true);
  // Dialog 的 portal 内容晚于本组件挂载，用 callback ref 保证拿到真实节点后再观察尺寸。
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [body, setBody] = useState<HTMLDivElement | null>(null);

  // 每个 run 重新从跟随状态开始；正文变高时贴住末尾，用户上滚后停止跟随。
  useLayoutEffect(() => {
    following.current = true;
    if (!viewport || !body) return;
    let frame: number | null = null;
    const scrollToEnd = () => {
      if (following.current) viewport.scrollTop = viewport.scrollHeight;
    };
    scrollToEnd();
    const observer = new ResizeObserver(() => {
      scrollToEnd();
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        scrollToEnd();
      });
    });
    observer.observe(viewport);
    observer.observe(body);
    return () => {
      observer.disconnect();
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    };
  }, [session.runId, viewport, body]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        finalFocus={() => (session.trigger.isConnected ? session.trigger : undefined)}
        className="max-h-[76dvh] w-[560px] max-w-[calc(100%-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 max-desktop:max-h-[78dvh] max-desktop:max-w-[calc(100%-2rem)] max-desktop:p-0"
      >
        <DialogHeader className="h-14 justify-center pl-6 max-desktop:pl-5">
          <DialogTitle>回复流</DialogTitle>
        </DialogHeader>
        <div
          ref={setViewport}
          className={cn(
            "min-w-0 overflow-y-auto overscroll-contain [overflow-anchor:none] px-6 pb-6 text-sm wrap-anywhere select-text max-desktop:px-5 max-desktop:pb-5",
            session.streaming && "reply-stream-live",
          )}
          onScroll={({ currentTarget }) => {
            const { scrollTop, clientHeight, scrollHeight } = currentTarget;
            following.current = scrollHeight - clientHeight - scrollTop <= 2;
          }}
        >
          <div ref={setBody}>
            <MessageMarkdown body={session.text} mentions={[]} skills={[]} />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
