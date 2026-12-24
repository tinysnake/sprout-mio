import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "cn";
import type { CrewDelegationCard, CrewDelegationRail } from "../../contracts/delegation";
import type { ChildSessionTopicCard, ChildSessionsRail } from "../../contracts/child-sessions";
import type { Chat, ChatSession } from "../../contracts/chat";
import {
  crewRailActiveTab,
  crewRailExpanded,
  crewRailStorageKey,
  crewVisibleInactiveCount,
  type CrewRailTab,
} from "./crew-rail-state";
import { CHATS_ROUTE_ID } from "./chat-search";
import { chatTimeLabel } from "./format";
import { rememberCrewReturn } from "./crew-return-anchor";

const statuses: Record<CrewDelegationCard["status"], string> = {
  queued: "排队中",
  running: "进行中",
  blocked: "等待输入",
  completed: "已完成",
  failed: "失败",
  canceling: "取消中",
  canceled: "已取消",
};

const statusTones: Record<CrewDelegationCard["status"], string> = {
  queued: "text-status-warning",
  running: "text-status-success",
  blocked: "text-status-warning",
  completed: "text-status-success",
  failed: "text-status-failed",
  canceling: "text-status-warning",
  canceled: "text-muted-foreground",
};

function DelegationCard({
  projectId,
  parentChatId,
  card,
}: {
  projectId: string;
  parentChatId: string;
  card: CrewDelegationCard;
}) {
  const attention = card.attentionReason !== null;
  const running = card.status === "running" && !attention;
  const activity = card.activity;
  return (
    <li data-testid="crew-card" data-delegation-id={card.delegationId} data-status={card.status}>
      <Link
        to="/projects/$projectId/chats/$chatId"
        params={{ projectId, chatId: card.childChatId }}
        search={{ info: undefined }}
        data-testid="crew-card-open"
        onClick={() => rememberCrewReturn(parentChatId)}
        onKeyDown={(event) => {
          if (event.key === " ") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
        className="block rounded-container border border-border bg-card p-2.5 hover:border-ring focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 break-words text-[11px] leading-4 font-medium">
            {card.title}
          </p>
          <span
            data-testid="crew-card-status"
            data-status={card.status}
            data-attention={attention ? "true" : undefined}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 pt-px text-[10px] leading-[14px] font-medium",
              attention && card.status !== "blocked"
                ? "text-status-failed"
                : statusTones[card.status],
            )}
          >
            {running && (
              <span
                data-testid="crew-card-pulse"
                aria-hidden="true"
                className="size-1.5 rounded-full bg-current motion-safe:animate-pulse"
              />
            )}
            {attention ? "需要你" : statuses[card.status]}
          </span>
        </div>
        {activity && (
          <p
            data-testid="crew-card-activity"
            data-activity-status={activity.status}
            className="mt-1 flex min-w-0 items-center gap-1.5 text-[10px] leading-[14px] text-muted-foreground"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full bg-current",
                activity.status === "running" && "text-status-success motion-safe:animate-pulse",
                activity.status === "error" && "text-status-failed",
              )}
            />
            <span className="truncate">
              {activity.label}
              {activity.detail ? ` · ${activity.detail}` : ""}
            </span>
          </p>
        )}
        {(card.attentionReason || card.summary) && (
          <p className="mt-1 line-clamp-2 break-words text-[10px] leading-[15px] text-muted-foreground">
            {card.attentionReason || card.summary}
          </p>
        )}
        <div className="mt-1.5 flex flex-wrap gap-x-3 text-[10px] leading-[14px] text-muted-foreground">
          <span>执行者 {card.workerProfileName}</span>
          <span>
            耗时 {Math.floor(card.elapsedMs / 60000)}分{Math.floor(card.elapsedMs / 1000) % 60}秒
          </span>
          <time dateTime={card.updatedAt} title={card.updatedAt}>
            {chatTimeLabel(card.updatedAt)}
          </time>
        </div>
      </Link>
    </li>
  );
}

function TopicCard({
  projectId,
  parentChatId,
  card,
}: {
  projectId: string;
  parentChatId: string;
  card: ChildSessionTopicCard;
}) {
  const archived = card.archivedAt !== null;
  return (
    <li
      data-testid="topic-card"
      data-chat-id={card.chatId}
      data-archived={archived ? "true" : undefined}
    >
      <Link
        to="/projects/$projectId/chats/$chatId"
        params={{ projectId, chatId: card.chatId }}
        search={{ info: undefined }}
        data-testid="topic-card-open"
        onClick={() => rememberCrewReturn(parentChatId)}
        className="block rounded-container border border-border bg-card p-2.5 hover:border-ring focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 break-words text-[11px] leading-4 font-medium">
            {card.title}
          </p>
          <span
            data-testid="topic-card-status"
            className={cn(
              "shrink-0 pt-px text-[10px] leading-[14px] font-medium",
              archived ? "text-muted-foreground" : "text-status-success",
            )}
          >
            {archived ? "已归档" : "进行中"}
          </span>
        </div>
        {card.anchorPreview && (
          <p className="mt-1 line-clamp-2 break-words text-[10px] leading-[15px] text-muted-foreground">
            {card.anchorPreview}
          </p>
        )}
        <div className="mt-1.5 text-[10px] leading-[14px] text-muted-foreground">
          <time dateTime={card.lastActivityAt} title={card.lastActivityAt}>
            {chatTimeLabel(card.lastActivityAt)}
          </time>
        </div>
      </Link>
    </li>
  );
}

type RailTab = CrewRailTab;

const COLLAB_RAIL_STATUS: Record<string, string> = {
  recorded: "仅记录",
  queued: "排队中",
  waiting_lead: "未投递",
  invalid: "未投递",
  cancelled: "已取消",
};

export function CrewRail({
  projectId,
  session,
  data,
}: {
  projectId: string;
  session: Pick<ChatSession, "kind"> & {
    chat: Chat;
  };
  data: ChildSessionsRail;
}) {
  const [expanded, setExpanded] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [topicHistoryExpanded, setTopicHistoryExpanded] = useState(false);
  const hasTopics = data.topics.length > 0;
  const hasDelegations = data.delegations.active.length > 0 || data.delegations.inactive.length > 0;
  const collabs = data.collabs ?? [];
  const hasCollabs = collabs.length > 0;
  const railTab = useSearch({ from: CHATS_ROUTE_ID, select: (search) => search.railTab });
  const navigate = useNavigate();
  const activeTab = crewRailActiveTab(railTab, {
    topic: hasTopics,
    delegation: hasDelegations,
    collab: hasCollabs,
  });
  function setTab(tab: RailTab) {
    void navigate({
      to: "/projects/$projectId/chats/$chatId",
      params: { projectId, chatId: session.chat.id },
      search: (previous) => ({ ...previous, railTab: tab }),
      replace: true,
    });
  }
  // 用户显式选择优先于宽度默认；storage 读写失败时也保留在内存里，直到切 Project。
  const chosen = useRef<boolean | null>(null);
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    const update = () => {
      if (loadedFor.current !== projectId) {
        loadedFor.current = projectId;
        chosen.current = null;
        setHistoryExpanded(false);
        setTopicHistoryExpanded(false);
        try {
          const stored = localStorage.getItem(crewRailStorageKey(projectId));
          if (stored !== null) chosen.current = stored === "expanded";
        } catch {
          /* Storage may be disabled; keep no explicit choice. */
        }
      }
      setExpanded(chosen.current ?? crewRailExpanded(null, window.innerWidth));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [projectId]);
  if (session.chat.kind === "thread" || activeTab === null) return null;
  const activeTopics = data.topics.filter((card) => card.archivedAt === null);
  const archivedTopics = data.topics.filter((card) => card.archivedAt !== null);
  const delegationData: CrewDelegationRail = data.delegations;
  const visibleInactive = crewVisibleInactiveCount(
    delegationData.active.length,
    delegationData.inactive.length,
  );
  const recentInactive = delegationData.inactive.slice(0, visibleInactive);
  const historicalInactive = delegationData.inactive.slice(visibleInactive);
  const contentId = `crew-rail-${session.chat.id}`;
  return (
    <aside aria-label="子会话" data-testid="crew-rail" className="shrink-0 border-b border-border">
      <button
        type="button"
        data-testid="crew-rail-toggle"
        aria-expanded={expanded}
        aria-controls={contentId}
        className="flex w-full items-center gap-2 px-5 py-3 text-left text-xs hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => {
          const next = !expanded;
          chosen.current = next;
          setExpanded(next);
          try {
            localStorage.setItem(crewRailStorageKey(projectId), next ? "expanded" : "collapsed");
          } catch {
            /* Keep the in-memory choice. */
          }
        }}
      >
        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        <span className="flex-1 font-medium">子会话</span>
        {activeTab === "delegation" ? (
          <>
            <span className="text-muted-foreground">进行中 {delegationData.counts.active}</span>
            {delegationData.counts.needsYou > 0 && (
              <span className="text-status-warning">需处理 {delegationData.counts.needsYou}</span>
            )}
          </>
        ) : activeTab === "topic" ? (
          <span className="text-muted-foreground">话题 {data.topics.length}</span>
        ) : (
          <span className="text-muted-foreground">协作 {collabs.length}</span>
        )}
      </button>
      <div id={contentId} hidden={!expanded} className="max-h-[min(30rem,50dvh)] overflow-y-auto">
        <div className="px-5 pt-[3px]">
          <div role="tablist" aria-label="子会话类型" className="flex items-center gap-1">
            {hasTopics && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "topic"}
                data-testid="child-sessions-tab-topic"
                className={cn(
                  "rounded-[var(--control-radius)] px-2 py-1 text-[12px] text-muted-foreground hover:bg-hover hover:text-foreground",
                  activeTab === "topic" && "bg-selected font-medium text-foreground",
                )}
                onClick={() => setTab("topic")}
              >
                话题 {data.topics.length}
              </button>
            )}
            {hasDelegations && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "delegation"}
                data-testid="child-sessions-tab-delegation"
                className={cn(
                  "rounded-[var(--control-radius)] px-2 py-1 text-[12px] text-muted-foreground hover:bg-hover hover:text-foreground",
                  activeTab === "delegation" && "bg-selected font-medium text-foreground",
                )}
                onClick={() => setTab("delegation")}
              >
                委派 {delegationData.active.length + delegationData.inactive.length}
              </button>
            )}
            {hasCollabs && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "collab"}
                data-testid="child-sessions-tab-collab"
                className={cn(
                  "rounded-[var(--control-radius)] px-2 py-1 text-[12px] text-muted-foreground hover:bg-hover hover:text-foreground",
                  activeTab === "collab" && "bg-selected font-medium text-foreground",
                )}
                onClick={() => setTab("collab")}
              >
                协作 {collabs.length}
              </button>
            )}
          </div>
        </div>
        {activeTab === "collab" ? (
          <div className="px-5 pb-4 pt-2">
            {collabs.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">暂无协作</p>
            ) : (
              <ul aria-label="协作" className="space-y-1">
                {collabs.map((card) => {
                  const statusLabel = card.lastDeliveryStatus
                    ? COLLAB_RAIL_STATUS[card.lastDeliveryStatus]
                    : undefined;
                  return (
                    <li key={card.chatId}>
                      <Link
                        to="/projects/$projectId/chats/$chatId"
                        params={{ projectId, chatId: card.chatId }}
                        search={{ info: undefined, from: session.chat.id }}
                        data-testid="collab-rail-row"
                        data-chat-id={card.chatId}
                        data-collab-kind={card.kind}
                        className="flex items-center gap-2 rounded-control px-1 py-1.5 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <span className="min-w-0 flex-1 truncate text-[11px] font-medium">
                          {card.title}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {card.counterpartLabel}
                        </span>
                        {card.kind !== "system" && statusLabel && (
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {statusLabel}
                          </span>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : activeTab === "topic" ? (
          <>
            {!hasTopics && (
              <p className="px-5 pb-4 pt-2 text-[11px] text-muted-foreground">暂无话题</p>
            )}
            {activeTopics.length > 0 && (
              <ul
                aria-label="话题"
                className={cn("space-y-2 px-5 pt-2", archivedTopics.length === 0 ? "pb-4" : "pb-3")}
              >
                {activeTopics.map((card) => (
                  <TopicCard
                    key={card.chatId}
                    projectId={projectId}
                    parentChatId={session.chat.id}
                    card={card}
                  />
                ))}
              </ul>
            )}
            {archivedTopics.length > 0 && (
              <section aria-label="已归档话题" className={cn(activeTopics.length === 0 && "pt-2")}>
                <button
                  type="button"
                  data-testid="topic-history-toggle"
                  aria-expanded={topicHistoryExpanded}
                  aria-controls={`${contentId}-topics-archived`}
                  className={cn(
                    "flex w-full items-center gap-2 px-5 py-2.5 text-left text-[11px] text-muted-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring",
                    topicHistoryExpanded && "border-b border-border",
                  )}
                  onClick={() => setTopicHistoryExpanded((current) => !current)}
                >
                  {topicHistoryExpanded ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                  <span className="flex-1">
                    {topicHistoryExpanded ? "收起已归档话题" : "已归档话题"}
                  </span>
                  <span>{archivedTopics.length}</span>
                </button>
                <ul
                  id={`${contentId}-topics-archived`}
                  hidden={!topicHistoryExpanded}
                  className="space-y-2 px-5 pt-2 pb-4"
                >
                  {archivedTopics.map((card) => (
                    <TopicCard
                      key={card.chatId}
                      projectId={projectId}
                      parentChatId={session.chat.id}
                      card={card}
                    />
                  ))}
                </ul>
              </section>
            )}
          </>
        ) : (
          <>
            {!hasDelegations && (
              <p className="px-5 pb-4 pt-2 text-[11px] text-muted-foreground">暂无委托</p>
            )}
            {[...delegationData.active, ...recentInactive].length > 0 && (
              <ul
                aria-label="委派"
                className={cn(
                  "space-y-2 px-5 pt-2",
                  historicalInactive.length === 0 ? "pb-4" : "pb-3",
                )}
              >
                {[...delegationData.active, ...recentInactive].map((card) => (
                  <DelegationCard
                    key={card.delegationId}
                    projectId={projectId}
                    parentChatId={session.chat.id}
                    card={card}
                  />
                ))}
              </ul>
            )}
            {historicalInactive.length > 0 && (
              <section
                aria-label="历史委派"
                className={cn(delegationData.active.length + recentInactive.length === 0 && "pt-2")}
              >
                <button
                  type="button"
                  data-testid="crew-history-toggle"
                  aria-expanded={historyExpanded}
                  aria-controls={`${contentId}-history`}
                  className={cn(
                    "flex w-full items-center gap-2 px-5 py-2.5 text-left text-[11px] text-muted-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring",
                    historyExpanded && "border-b border-border",
                  )}
                  onClick={() => setHistoryExpanded((current) => !current)}
                >
                  {historyExpanded ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                  <span className="flex-1">{historyExpanded ? "收起历史委派" : "历史委派"}</span>
                  <span>{historicalInactive.length}</span>
                </button>
                <ul
                  id={`${contentId}-history`}
                  hidden={!historyExpanded}
                  className="space-y-2 px-5 pt-2 pb-4"
                >
                  {historicalInactive.map((card) => (
                    <DelegationCard
                      key={card.delegationId}
                      projectId={projectId}
                      parentChatId={session.chat.id}
                      card={card}
                    />
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
