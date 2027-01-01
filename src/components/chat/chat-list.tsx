import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { MessageSquare, Search } from "lucide-react";
import { cn } from "cn";
import type { AgentProfile } from "../../contracts/agent";
import type { Chat } from "../../contracts/chat";
import type { ChatRunAggregate } from "../../contracts/info-hub";
import { Icon } from "../ui/icon";
import { useChatApprovalUnread } from "../approvals/approval-live";
import { isNarrowList, useChatWorkspace } from "../layout/chat-workspace";
import { ChatAvatar } from "./chat-avatar";
import { CHAT_AGENT_FALLBACK, chatDisplayName, chatSubtitleLabel } from "./chat-display";
import type { ChatAgent } from "./chat-loader";

export type { ChatAgent };

const CHAT_TYPES = [
  { id: "all", label: "全部" },
  { id: "dm", label: "DM" },
  { id: "crew", label: "Crew" },
] as const;
type ChatFilter = (typeof CHAT_TYPES)[number]["id"];

/** 列表时间用固定格式而不是本地化模板，避免服务端与浏览器渲染出不同文案。 */
export function chatTimeLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 列表行该显示的时刻。Info Hub 的 run 聚合只带 `latestRunAt`，`chat.updatedAt` 不会随
 * 活跃 run 往前跑；取较新的一条，列表页不轮询 loader 时时间戳才不会滞在后面。
 */
export function latestActivityAt(updatedAt: string, latestRunAt?: string): string {
  if (!latestRunAt) return updatedAt;
  return Date.parse(latestRunAt) > Date.parse(updatedAt) ? latestRunAt : updatedAt;
}

export function chatAgentName(
  chatId: string,
  chatAgents: ChatAgent[],
  names: Map<string, string>,
): string {
  const profileId = chatAgents.find((entry) => entry.chatId === chatId)?.agentProfileId;
  if (!profileId) return CHAT_AGENT_FALLBACK;
  // profile 名缺失时退回通用名，不把裸 profile id 当人类可读文案。
  return names.get(profileId) ?? CHAT_AGENT_FALLBACK;
}

export function chatListName(
  chat: Chat,
  chatAgents: ChatAgent[],
  names: Map<string, string>,
  aggregates?: ReadonlyMap<string, ChatRunAggregate>,
): string {
  const aggregate = aggregates?.get(chat.id);
  if (aggregate) return aggregate.displayTitle;
  return chatDisplayName(chat, chatAgentName(chat.id, chatAgents, names));
}

export function filterChats(
  chats: Chat[],
  chatAgents: ChatAgent[],
  names: Map<string, string>,
  query: string,
  aggregates?: ReadonlyMap<string, ChatRunAggregate>,
): Chat[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return chats;
  return chats.filter((chat) => {
    const name = chatListName(chat, chatAgents, names, aggregates);
    return (
      // id 不作可见文案，但粘贴 id 仍能定位到对话，保留既有搜索能力。
      chat.id.toLowerCase().includes(needle) ||
      name.toLowerCase().includes(needle) ||
      Boolean(chat.title?.toLowerCase().includes(needle))
    );
  });
}

/** 左栏只列顶层 DM 与 Crew；话题、委派和协作从所属会话的右栏进入。 */
export function chatListChats(chats: Chat[]): Chat[] {
  return chats.filter((chat) => chat.kind === "dm" || chat.kind === "crew");
}

/** 列表项相对可见框的纵向位置；调用方按列表显示顺序（按最近活动排序）传入。 */
export type ChatListVisibilityItem = {
  chatId: string;
  top: number;
  bottom: number;
  unread: boolean;
};

/**
 * 总体未读提示的目标：显示顺序里第一条「完全落在可见框外」的未读项。
 * 列表按最近活动排序，所以这条就是最近活动的不可见未读；用户点提示想看的是新消息本身，
 * 而不是离视口最近的那条（那个可能只是个更早的未读）。
 * 部分露出（`top < viewport.bottom` 且 `bottom > viewport.top`）算在区域内，
 * `block: "nearest"` 也能把它带进可见框，不值得为它弹提示。
 */
export function mostRecentOutOfViewUnread(
  items: readonly ChatListVisibilityItem[],
  viewport: { top: number; bottom: number },
): string | null {
  for (const item of items) {
    if (!item.unread) continue;
    if (item.bottom <= viewport.top || item.top >= viewport.bottom) return item.chatId;
  }
  return null;
}

/**
 * 总体未读提示：只在有未读项完全落在列表可见框外时出现，文案只说有新消息、不带数量。
 * 宽布局挂在类型筛选行右端（用户选的 B 位）；窄布局类型行隐藏，父级让它单独占那一档并居中
 * （窄列搜索行放不下：铃铛与新建各 24px，加间距之后再塞提示就会溢出）。
 */
function ChatListUnreadHint({ className, onJump }: { className?: string; onJump: () => void }) {
  return (
    <button
      type="button"
      data-testid="chat-list-unread-hint"
      onClick={onJump}
      className={cn(
        "shrink-0 rounded-full bg-primary px-2 text-[10px] leading-5 font-medium text-primary-foreground",
        className,
      )}
    >
      有新消息
    </button>
  );
}

/**
 * Chat 列表：搜索、新建入口与类型呈现。类型没有可选项时不做任何过滤，
 * 因此窄列表隐藏类型行不会留下用户无法解除的隐形筛选。
 */
export function ChatListPanel({
  projectId,
  chats,
  chatAgents,
  profiles,
  selectedChatId,
  newChatAction,
  notificationAction,
  unreadCounts,
  aggregates,
}: {
  projectId: string;
  chats: Chat[];
  chatAgents: ChatAgent[];
  profiles: AgentProfile[];
  selectedChatId?: string;
  /** Info Hub 的会话聚合提供标题与活动摘要；缺失时退回参与分身名。 */
  aggregates?: readonly ChatRunAggregate[];
  /** 新建 DM 的触发入口由容器提供，列表本身不调用服务。 */
  newChatAction?: ReactNode;
  /** 浏览器提醒开关等与搜索同排的入口，同样由容器提供。 */
  notificationAction?: ReactNode;
  /** 未读角标数据；没有 Provider 时不传，列表不显示角标。 */
  unreadCounts?: ReadonlyMap<string, number>;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ChatFilter>("all");
  const [pendingOnly, setPendingOnly] = useState(false);
  const { listWidth } = useChatWorkspace();
  const narrow = isNarrowList(listWidth);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [outOfViewUnreadId, setOutOfViewUnreadId] = useState<string | null>(null);
  const approvalUnread = useChatApprovalUnread();
  // 每次渲染后重算：筛选、搜索、未读集合或列表顺序变了，框外的未读也就变了。
  const refreshOutOfViewUnread = useCallback(() => {
    const container = scrollRef.current;
    if (!container || !unreadCounts) {
      setOutOfViewUnreadId(null);
      return;
    }
    const viewport = container.getBoundingClientRect();
    const items: ChatListVisibilityItem[] = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="chat-item"][data-chat-id]'),
    ).map((element) => {
      const rect = element.getBoundingClientRect();
      const chatId = element.dataset.chatId ?? "";
      return {
        chatId,
        top: rect.top,
        bottom: rect.bottom,
        unread: (unreadCounts.get(chatId) ?? 0) > 0,
      };
    });
    setOutOfViewUnreadId(
      mostRecentOutOfViewUnread(items, { top: viewport.top, bottom: viewport.bottom }),
    );
  }, [unreadCounts]);
  useEffect(refreshOutOfViewUnread);
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const onViewportChange = () => refreshOutOfViewUnread();
    container.addEventListener("scroll", onViewportChange, { passive: true });
    // 列表宽度或窗口尺寸变化都会换掉可见框；容器自身尺寸由 ResizeObserver 覆盖。
    const observer = new ResizeObserver(onViewportChange);
    observer.observe(container);
    window.addEventListener("resize", onViewportChange);
    return () => {
      container.removeEventListener("scroll", onViewportChange);
      observer.disconnect();
      window.removeEventListener("resize", onViewportChange);
    };
  }, [refreshOutOfViewUnread]);
  const jumpToOutOfViewUnread = () => {
    if (!outOfViewUnreadId) return;
    scrollRef.current
      ?.querySelector<HTMLElement>(
        `[data-testid="chat-item"][data-chat-id="${CSS.escape(outOfViewUnreadId)}"]`,
      )
      ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  const names = useMemo(
    () => new Map(profiles.map((profile) => [profile.id, profile.name])),
    [profiles],
  );
  const aggregateMap = useMemo(
    () => new Map((aggregates ?? []).map((entry) => [entry.chatId, entry])),
    [aggregates],
  );
  const listed = chatListChats(chats);
  const searched = filterChats(listed, chatAgents, names, query, aggregateMap);
  const typed = filter === "all" ? searched : searched.filter((chat) => chat.kind === filter);
  const visibleIds = new Set(listed.map((chat) => chat.id));
  const pending = (aggregates ?? []).filter(
    (entry) => visibleIds.has(entry.chatId) && entry.activeRunIds.length > 0,
  );
  const shown = pendingOnly
    ? typed.filter((chat) => (aggregateMap.get(chat.id)?.activeRunIds.length ?? 0) > 0)
    : typed;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-list-content">
      <div className="px-4 pt-4 pb-3">
        <div className="flex h-8.5 items-center gap-2 rounded-control border border-border bg-background pl-2.5 text-muted-foreground focus-within:border-ring focus-within:outline-1 focus-within:outline-ring max-desktop:h-11">
          <Icon as={Search} size={14} />
          <input
            aria-label="搜索 Chat"
            data-testid="chat-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索 Chat…"
            className="h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-[11px] text-foreground outline-none placeholder:text-muted-foreground max-desktop:min-h-11"
          />
          {notificationAction}
          {newChatAction}
        </div>
        <div
          role="group"
          aria-label="Chat 类型"
          data-testid="chat-type-filters"
          hidden={narrow}
          className="mt-3 flex items-stretch gap-0.75 border-b border-border"
        >
          {CHAT_TYPES.map((type) => (
            <button
              key={type.id}
              type="button"
              data-testid={`filter-${type.id}`}
              aria-pressed={filter === type.id}
              onClick={() => setFilter(type.id)}
              className={cn(
                "border-b-2 px-2 py-2 text-[10px]",
                filter === type.id
                  ? "border-foreground font-semibold text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {type.label}
            </button>
          ))}
          {!narrow && outOfViewUnreadId && (
            <ChatListUnreadHint className="ml-auto self-center" onJump={jumpToOutOfViewUnread} />
          )}
        </div>
        {/*
          窄列表列宽只有 160–199px，搜索行要同时放搜索框、提醒铃铛与新建入口；再塞一个
          提示就会溢出（铃铛与新建各 24px 加间距 8px，提示本身 64px）。所以窄布局让提示
          占类型行空出来的那一档并居中。
        */}
        {narrow && outOfViewUnreadId && (
          <div className="mt-3 flex">
            <ChatListUnreadHint className="mx-auto" onJump={jumpToOutOfViewUnread} />
          </div>
        )}
      </div>
      {/* 浏览器验收脚本按这个 testid 定位列表滚动容器。 */}
      <div
        ref={scrollRef}
        data-testid="chat-list-scroll"
        className="min-h-0 flex-1 overflow-y-auto px-2.25"
      >
        <p className="flex items-center justify-between gap-2 px-2 pt-3 pb-2.25 text-[10px] text-muted-foreground">
          {/* 行尾时间是最近活动，不是最后消息时间：排序口径写在这里，免得两处时间看起来矛盾。 */}
          <span>按最近活动排序</span>
          {/* 待处理不再是第二个列表，而是同一份列表上的筛选（页面反馈：同一 Chat 不该列两次）。 */}
          {pending.length > 0 && (
            <button
              type="button"
              data-testid="filter-pending"
              aria-pressed={pendingOnly}
              onClick={() => setPendingOnly((value) => !value)}
              className={cn(
                "rounded-control border border-border px-1.5 py-0.5 text-[10px] hover:text-foreground",
                pendingOnly && "border-foreground font-semibold text-foreground",
              )}
            >
              仅看待处理
            </button>
          )}
        </p>
        {listed.length === 0 ? (
          <p
            data-testid="chats-empty"
            className="px-2 py-3 text-xs leading-6 text-muted-foreground"
          >
            这个 Project 还没有对话。新建 Project 不再自动建 Crew；可以从下面的 Agent 成员发起
            DM，或点上方「新建对话」（＋）选择「新建 Crew」建一条 Crew。
          </p>
        ) : shown.length === 0 ? (
          <p
            data-testid="chat-search-empty"
            className="px-2 py-3 text-xs leading-6 text-muted-foreground"
          >
            {pendingOnly ? "当前没有待处理的对话。" : "没有匹配的对话，试试更短的关键词。"}
          </p>
        ) : (
          <ul data-testid="chat-list">
            {shown.map((chat) => {
              const selected = chat.id === selectedChatId;
              const agentName = chatAgentName(chat.id, chatAgents, names);
              const name = chatListName(chat, chatAgents, names, aggregateMap);
              const aggregate = aggregateMap.get(chat.id);
              const unreadCount = unreadCounts?.get(chat.id) ?? 0;
              const approvalUnreadCount = approvalUnread.get(chat.id) ?? 0;
              // 最近活动取 Chat 更新与最新 run 时间的较晚者，不等于右栏的最后消息时间。
              const shownAt = latestActivityAt(chat.updatedAt, aggregate?.latestRunAt);
              // 同一 Project 可以有多条 Crew：只写 "Crew" 分不出来，副行补上 lead 名。
              const leadName = chat.leadProfileId ? names.get(chat.leadProfileId) : undefined;
              const kindLabel =
                chat.kind === "crew"
                  ? leadName
                    ? `Crew · lead ${leadName}`
                    : "Crew"
                  : chatSubtitleLabel(chat, agentName);
              const subtitle =
                !selected && aggregate?.activeRunIds.length
                  ? `${kindLabel} · ${aggregate.activeRunIds.length} 个活动 run`
                  : kindLabel;
              return (
                <li key={chat.id}>
                  <Link
                    to="/projects/$projectId/chats/$chatId"
                    params={{ projectId, chatId: chat.id }}
                    search={(previous) => previous}
                    data-testid="chat-item"
                    data-chat-id={chat.id}
                    data-chat-kind={chat.kind}
                    aria-current={selected ? "page" : undefined}
                    className={cn(
                      "mb-1 block rounded-lg border px-2.75 py-3.25 text-left",
                      selected
                        ? "border-border bg-selected"
                        : "border-transparent hover:border-input hover:bg-hover",
                    )}
                  >
                    <span className="mb-1.75 flex items-center gap-2">
                      <span
                        data-testid="chat-item-name"
                        className="min-w-0 flex-1 truncate text-xs font-medium"
                      >
                        {name}
                      </span>
                      {/* 未读角标只在真的未读时占位，读完后行不跳动。 */}
                      {unreadCount > 0 && (
                        <span
                          data-testid="chat-unread-badge"
                          data-unread-count={unreadCount}
                          title={`${unreadCount} 条未读`}
                          aria-label={`${unreadCount} 条未读`}
                          className="shrink-0 rounded-full bg-primary px-1.5 text-[9px] leading-4 font-medium text-primary-foreground"
                        >
                          {unreadCount > 99 ? "99+" : unreadCount}
                        </span>
                      )}
                      {approvalUnreadCount > 0 && (
                        <span
                          data-testid="chat-approval-unread-badge"
                          data-unread-count={approvalUnreadCount}
                          title={`${approvalUnreadCount} 条未读条目`}
                          aria-label={`${approvalUnreadCount} 条未读条目`}
                          className="shrink-0 rounded-full bg-status-warning px-1.5 text-[9px] leading-4 font-semibold text-[oklch(0.28_0.06_70)]"
                        >
                          {approvalUnreadCount > 99 ? "99+" : approvalUnreadCount}
                        </span>
                      )}
                      <time
                        dateTime={shownAt}
                        title={`最近活动 ${chatTimeLabel(shownAt)}`}
                        aria-label={`最近活动 ${chatTimeLabel(shownAt)}`}
                        className="shrink-0 text-[9px] text-muted-foreground"
                      >
                        {chatTimeLabel(shownAt)}
                      </time>
                    </span>
                    <span className="flex items-center gap-1.75 text-[11px] text-muted-foreground">
                      <ChatAvatar small name={agentName} />
                      {/* 副行给出对话对象，裸 chat id 只进 title 属性，不作可见文案。 */}
                      <span data-testid="chat-item-id" title={chat.id} className="min-w-0 truncate">
                        {subtitle}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/** 列表页与空对话页共用的提示图形。 */
export function ChatEmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body?: string;
  action?: ReactNode;
}) {
  return (
    <div
      data-testid="chat-empty-state"
      className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <span className="grid size-12 place-items-center rounded-container border border-border bg-secondary text-muted-foreground">
        <Icon as={MessageSquare} size={22} />
      </span>
      <h2 className="text-lg">{title}</h2>
      {body && <p className="max-w-[30ch] text-xs leading-6 text-muted-foreground">{body}</p>}
      {action}
    </div>
  );
}
