import * as React from "react";
import type { ApprovalCardView } from "../../contracts/approval-card";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog";
import { ApprovalCardDetailLive } from "./approval-detail";
import { useApprovalLive } from "./approval-live";

function isWaitingBlocking(card: ApprovalCardView, now: number): boolean {
  if (card.kind !== "blocking" || card.status !== "waiting") return false;
  if (card.deadlineAt) return Date.parse(card.deadlineAt) > now;
  return true;
}

export function ApprovalCapsuleDock({ clock = Date.now }: { clock?: () => number } = {}) {
  const live = useApprovalLive();
  const [now, setNow] = React.useState(clock);
  const [open, setOpen] = React.useState(false);
  const [selectedCardId, setSelectedCardId] = React.useState<string | null>(null);
  const projectId = live?.projectId ?? null;

  React.useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(clock()), 1000);
    return () => window.clearInterval(timer);
  }, [clock, open]);

  React.useEffect(() => {
    setOpen(false);
    setSelectedCardId(null);
  }, [projectId]);

  const items = React.useMemo(
    () => (live?.capsule?.items ?? []).filter((card) => isWaitingBlocking(card, now)),
    [live?.capsule?.items, now],
  );
  const selectedIndex = selectedCardId ? items.findIndex((card) => card.id === selectedCardId) : -1;
  const selectedCard = selectedIndex >= 0 ? items[selectedIndex] : null;
  const unreadCount = items.reduce((count, card) => count + (card.read ? 0 : 1), 0);

  React.useEffect(() => {
    if (!open) return;
    if (items.length === 0 || !selectedCard) {
      setOpen(false);
      setSelectedCardId(null);
    }
  }, [items.length, open, selectedCard]);

  React.useEffect(() => {
    if (!open || !selectedCard || selectedCard.read) return;
    void live?.markRead(selectedCard.id);
  }, [live, open, selectedCard]);

  if (!live?.projectId || items.length === 0) return null;

  function expand() {
    setSelectedCardId(items[0]?.id ?? null);
    setOpen(true);
  }

  function selectAt(index: number) {
    const next = items[index];
    if (next) setSelectedCardId(next.id);
  }

  return (
    <>
      <div className="pointer-events-none fixed inset-x-0 bottom-16 z-40 flex justify-center px-2 desktop:bottom-2">
        <button
          type="button"
          data-testid="approval-capsule"
          aria-label={`展开待答胶囊，${unreadCount} 张未读，${items.length} 张待答`}
          aria-expanded={open}
          onClick={expand}
          className="pointer-events-auto flex min-h-[35px] items-center gap-1.5 rounded-full border border-border bg-popover px-2.5 py-1 text-[11px] font-semibold text-foreground shadow-[0_3px_12px_rgb(0_0_0/0.15)] transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {unreadCount > 0 ? (
            <span
              data-testid="approval-capsule-unread"
              data-unread-count={unreadCount}
              aria-label={`${unreadCount} 张未读卡片`}
              className="inline-flex min-w-[17px] items-center justify-center rounded-full bg-status-warning px-1.5 py-0.5 text-[9px] leading-3 font-semibold text-[oklch(0.28_0.06_70)]"
            >
              {unreadCount}
            </span>
          ) : null}
          <span>阻塞请求</span>
          <span
            data-testid="approval-capsule-pending"
            className="font-normal text-muted-foreground"
          >
            {items.length} 张待答
          </span>
          <span aria-hidden="true" className="text-muted-foreground">
            ⌃
          </span>
        </button>
      </div>

      <Dialog
        open={open && selectedCard !== null}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setSelectedCardId(null);
        }}
      >
        <DialogContent
          showCloseButton={false}
          aria-label="阻塞请求"
          data-testid="approval-sheet"
          className="top-auto bottom-2 left-1/2 flex max-h-[calc(100dvh-16px)] w-[min(475px,calc(100%-1rem))] max-w-none translate-x-[-50%] translate-y-0 flex-col gap-0 overflow-hidden rounded-container border-border bg-background p-0"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-popover px-2.5 py-1.5">
            <DialogClose
              render={<Button type="button" variant="outline" size="xs" />}
              data-testid="approval-sheet-minimize"
            >
              最小化
            </DialogClose>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="上一张阻塞请求"
                data-testid="approval-sheet-prev"
                disabled={selectedIndex <= 0}
                onClick={() => selectAt(selectedIndex - 1)}
              >
                ‹
              </Button>
              <span
                data-testid="approval-sheet-position"
                className="min-w-[34px] text-center text-[11px] text-muted-foreground"
              >
                {selectedIndex + 1} / {items.length}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="下一张阻塞请求"
                data-testid="approval-sheet-next"
                disabled={selectedIndex < 0 || selectedIndex >= items.length - 1}
                onClick={() => selectAt(selectedIndex + 1)}
              >
                ›
              </Button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {selectedCard ? (
              <ApprovalCardDetailLive
                key={selectedCard.id}
                cardId={selectedCard.id}
                variant="sheet"
                onClose={() => {
                  setOpen(false);
                  setSelectedCardId(null);
                }}
              />
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
