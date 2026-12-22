import * as React from "react";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { cn } from "cn";
import type { ApprovalCardView } from "../../contracts/approval-card";
import { getApprovalHistoryFn } from "../../server/functions/approval-card";
import { Button } from "../ui/button";
import { ResultError } from "../project/result-error";
import { approvalDeadlineLabel, approvalKindLabel, approvalStatusLabel } from "./approval-format";
import { useApprovalLive } from "./approval-live";
import { ApprovalListModeContext, type ApprovalListMode } from "./approval-mode";

function ListGroup({
  title,
  cards,
  selectedId,
  projectId,
}: {
  title: string;
  cards: readonly ApprovalCardView[];
  selectedId: string | null;
  projectId: string;
}) {
  if (cards.length === 0) return null;
  return (
    <section data-testid="approval-group" data-group={title} className="mb-4 last:mb-0">
      <h2 className="mb-1.5 flex items-baseline gap-1.5 px-1.5 text-[12px] font-semibold">
        {title}
        <span className="text-[11px] font-normal text-muted-foreground">{cards.length}</span>
      </h2>
      <ul className="grid gap-1" data-testid="approval-list">
        {cards.map((card) => (
          <ApprovalListRow
            key={card.id}
            card={card}
            selected={card.id === selectedId}
            projectId={projectId}
          />
        ))}
      </ul>
    </section>
  );
}

function ApprovalListRow({
  card,
  selected,
  projectId,
  clock = Date.now,
}: {
  card: ApprovalCardView;
  selected: boolean;
  projectId: string;
  clock?: () => number;
}) {
  const mode = React.useContext(ApprovalListModeContext);
  const unread =
    !card.read && !card.hiddenFromDashboard && card.status !== "archived" && card.status !== "read";
  const meta = approvalDeadlineLabel(card.deadlineAt, clock()) || approvalStatusLabel(card);
  return (
    <li>
      <Link
        to="/projects/$projectId/approvals/$cardId"
        params={{ projectId, cardId: card.id }}
        search={mode === "history" ? { view: "history" } : {}}
        data-testid="approval-list-item"
        data-card-id={card.id}
        data-kind={card.kind}
        data-status={card.status}
        data-selected={selected || undefined}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "block min-w-0 rounded-control border px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
          selected
            ? "border-border bg-selected"
            : "border-transparent hover:border-input hover:bg-hover",
        )}
      >
        <span className="flex items-start gap-1.5">
          <span
            data-testid="approval-list-item-title"
            className="min-w-0 flex-1 text-[12px] leading-[1.45] font-medium break-words"
          >
            {card.title}
          </span>
          {unread ? (
            <span
              data-testid="approval-list-unread-badge"
              data-unread-count="1"
              title="未读卡片"
              aria-label="未读卡片"
              className="inline-flex min-w-[17px] shrink-0 items-center justify-center rounded-full bg-status-warning px-1.5 py-0.5 text-[9px] leading-3 font-medium text-[oklch(0.28_0.06_70)]"
            >
              1
            </span>
          ) : null}
        </span>
        <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1 text-[11px] leading-4 text-muted-foreground">
          <span className="min-w-0 truncate font-medium text-foreground">
            {card.author.profileName}
          </span>
          <span aria-hidden="true">·</span>
          <span>{approvalKindLabel[card.kind]}</span>
          <span aria-hidden="true">·</span>
          <span>{meta}</span>
        </span>
        {card.description ? (
          <span className="mt-1 line-clamp-2 block text-[11px] leading-4 text-muted-foreground">
            {card.description}
          </span>
        ) : null}
      </Link>
    </li>
  );
}

export function ApprovalWorkspace({
  projectId,
  view,
}: {
  projectId: string;
  view: ApprovalListMode;
}) {
  const navigate = useNavigate();
  const live = useApprovalLive();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const detailMatch = pathname.match(/\/projects\/[^/]+\/approvals\/([^/]+)$/);
  const selectedId = detailMatch?.[1] ?? null;
  const detailOpen = selectedId !== null;
  const mode = view;
  const [historyItems, setHistoryItems] = React.useState<ApprovalCardView[]>([]);
  const [historyCursor, setHistoryCursor] = React.useState<string | null>(null);
  const [historyLoaded, setHistoryLoaded] = React.useState(false);
  const [historyLoading, setHistoryLoading] = React.useState(false);
  const [historyError, setHistoryError] = React.useState<
    import("../../contracts/result").AppError | null
  >(null);
  const historyGeneration = React.useRef(0);

  React.useEffect(() => {
    setHistoryItems([]);
    setHistoryCursor(null);
    setHistoryLoaded(false);
    setHistoryError(null);
    historyGeneration.current += 1;
  }, [projectId]);

  const loadHistory = React.useCallback(
    async (cursor?: string) => {
      const current = ++historyGeneration.current;
      setHistoryLoading(true);
      setHistoryError(null);
      try {
        const result = await getApprovalHistoryFn({
          data: { projectId, ...(cursor ? { cursor } : {}) },
        });
        if (current !== historyGeneration.current) return;
        if (!result.ok) {
          setHistoryError(result.error);
          return;
        }
        setHistoryItems((previous) =>
          cursor ? [...previous, ...result.data.items] : result.data.items,
        );
        setHistoryCursor(result.data.nextCursor);
        setHistoryLoaded(true);
      } finally {
        if (current === historyGeneration.current) setHistoryLoading(false);
      }
    },
    [projectId],
  );

  React.useEffect(() => {
    if (mode !== "history") return;
    void loadHistory();
  }, [loadHistory, mode]);

  function toggleMode() {
    const next: ApprovalListMode = mode === "current" ? "history" : "current";
    void navigate({
      to: "/projects/$projectId/approvals",
      params: { projectId },
      search: next === "history" ? { view: "history" } : {},
      replace: !detailOpen,
    });
  }

  const dashboard = live?.dashboard ?? null;
  return (
    <ApprovalListModeContext.Provider value={mode}>
      <div
        data-testid="approvals-page"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 desktop:px-5">
          <div className="flex min-w-0 items-center gap-1">
            {detailOpen ? (
              <Link
                to="/projects/$projectId/approvals"
                params={{ projectId }}
                search={mode === "history" ? { view: "history" } : {}}
                activeOptions={{ exact: true }}
                aria-label={mode === "history" ? "返回历史列表" : "返回 Cards 列表"}
                data-testid="approval-back"
                className="hidden size-8.5 shrink-0 place-items-center rounded-control border border-transparent text-foreground hover:border-input max-desktop:grid max-desktop:size-11"
              >
                <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              </Link>
            ) : null}
            <div className="min-w-0">
              <h1 className="text-[18px] leading-tight font-semibold tracking-[-0.02em]">Cards</h1>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {mode === "current"
                  ? "等待答复优先 · 人类决定后 Agent 继续"
                  : "已归档卡片 · 按归档时间倒序"}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="approval-mode-toggle"
            onClick={toggleMode}
          >
            {mode === "current" ? "历史" : "当前审批"}
          </Button>
        </header>
        <div
          data-testid="approval-workspace"
          data-detail-open={detailOpen || undefined}
          data-mode={mode}
          className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          <aside
            data-testid="approval-list-pane"
            className={cn(
              "min-h-0 min-w-0 flex-1 overflow-y-auto px-2.5 pt-3 pb-20 desktop:w-[272px] desktop:flex-none desktop:border-r desktop:border-border desktop:px-3 wide:w-[312px]",
              detailOpen && "max-desktop:hidden",
            )}
          >
            {mode === "current" ? (
              <>
                {!dashboard && live?.loading ? (
                  <p
                    data-testid="approval-list-loading"
                    aria-busy="true"
                    className="px-1.5 text-xs text-muted-foreground"
                  >
                    正在读取审批卡片…
                  </p>
                ) : null}
                {live?.error && !dashboard ? (
                  <ResultError error={live.error} testId="approval-list-error" />
                ) : null}
                {dashboard ? (
                  <>
                    <ListGroup
                      title="等待答复"
                      cards={dashboard.blocking}
                      selectedId={selectedId}
                      projectId={projectId}
                    />
                    <ListGroup
                      title="非阻塞"
                      cards={dashboard.nonBlocking}
                      selectedId={selectedId}
                      projectId={projectId}
                    />
                    <ListGroup
                      title="最近处理"
                      cards={dashboard.recent}
                      selectedId={selectedId}
                      projectId={projectId}
                    />
                    {dashboard.blocking.length === 0 &&
                    dashboard.nonBlocking.length === 0 &&
                    dashboard.recent.length === 0 ? (
                      <p
                        data-testid="approval-list-empty"
                        className="px-1.5 py-2 text-[12px] text-muted-foreground"
                      >
                        当前 Project 没有待处理的审批卡片。
                      </p>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : (
              <>
                {historyError ? (
                  <ResultError error={historyError} testId="approval-history-error" />
                ) : null}
                {historyItems.length === 0 && historyLoaded && !historyLoading ? (
                  <p
                    data-testid="approval-history-empty"
                    className="px-1.5 py-2 text-[12px] text-muted-foreground"
                  >
                    还没有归档卡片。
                  </p>
                ) : (
                  <ListGroup
                    title="已归档"
                    cards={historyItems}
                    selectedId={selectedId}
                    projectId={projectId}
                  />
                )}
                {historyCursor ? (
                  <div className="mt-3 flex justify-center">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="approval-history-more"
                      loading={historyLoading}
                      disabled={historyLoading}
                      onClick={() => void loadHistory(historyCursor)}
                    >
                      加载更多
                    </Button>
                  </div>
                ) : null}
                {historyLoading && historyItems.length === 0 ? (
                  <p
                    data-testid="approval-history-loading"
                    aria-busy="true"
                    className="px-1.5 text-xs text-muted-foreground"
                  >
                    正在读取历史…
                  </p>
                ) : null}
              </>
            )}
          </aside>
          <section
            data-testid="approval-detail-pane"
            className={cn(
              "min-h-0 min-w-0 flex-1 overflow-y-auto",
              detailOpen ? "flex" : "hidden desktop:flex",
            )}
          >
            <div className="min-h-0 min-w-0 flex-1">
              <Outlet />
            </div>
          </section>
        </div>
      </div>
    </ApprovalListModeContext.Provider>
  );
}
