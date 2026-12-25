import { clearCrewReturn, crewReturnAnchor } from "./crew-return-anchor";
import { useApprovalLive } from "../approvals/approval-live";
import { MessageSquarePlus } from "lucide-react";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, Ref } from "react";
import type { AgentProfile, AgentResult } from "../../contracts/agent";
import type { AgentRunResult, ChatRunActivity, ChatRunState } from "../../contracts/agent-run";
import type { AutomationSource } from "../../contracts/automation";
import type { Chat, ChatKind, ChatResult, Message } from "../../contracts/chat";
import type { FieldErrors } from "../../contracts/project";
import type { InfoHubRunSummary } from "../../contracts/info-hub";
import type { AppError } from "../../contracts/result";
import { InspectorButtons } from "./inspector-buttons";
import { ChatErrorNotice } from "./chat-error-notice";
import { MessageComposer } from "./message-composer";
import type { ComposerEditorHandle } from "./composer-editor";
import type { ComposerAttachment } from "./attachment-bar";
import type { MentionMember } from "./mention-picker";
import { MessageList } from "./message-list";
import { chatDisplayName } from "./chat-display";
import { RunStatusPanel, isRunActive, runStatusLabel } from "./run-status";

/** 顶部自动加载更早消息的触发距离（像素）。 */
const LOAD_OLDER_PX = 900;
/** 视口顶端那条消息与它的偏移，用来把插页后的位置钉回去。 */
const MESSAGE_ITEM = '[data-testid="message-item"]';
/** 插页后既有行的高度可能重排（表头归并、字体落定）；钉位置最多盯这么久。 */
const PIN_FRAMES = 16;
const PIN_RETRY_MS = 250;

type ViewportAnchor = {
  /** scrollHeight - scrollTop：视口顶端到内容底边的距离，插入内容时保持不变。 */
  delta: number;
  /** 视口顶端那条消息；消息被卸载或为空时为 null。 */
  id: string | null;
  /** 那条消息相对容器内容起点的偏移。 */
  offset: number | null;
};

function messageItem(element: HTMLElement, id: string): HTMLElement | null {
  return element.querySelector<HTMLElement>(`${MESSAGE_ITEM}[data-message-id="${CSS.escape(id)}"]`);
}

/** 视口顶端落在第几页：页就是渲染与卸载的单位，报页号就够了。 */
function visiblePage(element: HTMLElement): number | null {
  const top = element.getBoundingClientRect().top;
  for (const block of element.querySelectorAll<HTMLElement>("[data-message-page]")) {
    if (block.getBoundingClientRect().bottom <= top) continue;
    return Number(block.dataset.messagePage ?? 0);
  }
  return null;
}

/**
 * 视口里最后一条可见消息：与滚动容器可见框相交的最后一条。
 * 滚在中间时它是视口底边那条，不是真尾巴——已读游标只该推到这里。
 * 露出一部分就算看到，不要求整条都露出来。
 */
export function lastVisibleMessageId(element: HTMLElement): string | null {
  const view = element.getBoundingClientRect();
  let last: string | null = null;
  for (const item of element.querySelectorAll<HTMLElement>(MESSAGE_ITEM)) {
    const box = item.getBoundingClientRect();
    if (box.bottom <= view.top || box.top >= view.bottom) continue;
    last = item.dataset.messageId ?? null;
  }
  return last;
}

/** 量当前视口：delta 用于插页后第一次还原，锚点消息用于随后几帧的重排纠正。 */
function measureViewport(element: HTMLElement): ViewportAnchor {
  const top = element.getBoundingClientRect().top;
  const item = [...element.querySelectorAll<HTMLElement>(MESSAGE_ITEM)].find(
    (candidate) => candidate.getBoundingClientRect().bottom > top,
  );
  return {
    delta: element.scrollHeight - element.scrollTop,
    id: item?.dataset.messageId ?? null,
    offset: item === undefined ? null : item.getBoundingClientRect().top - top,
  };
}

/**
 * 分页窗口交给呈现层的部分：页切分点、还能不能往前翻、以及视口所在页。
 * 消息本身仍走 `messages`，这里只管"翻页、卸载、滚动位置"这三件事。
 */
export type ChatHistory = {
  breaks: readonly number[];
  hasOlder: boolean;
  loadingOlder: boolean;
  /** 窗口的下界不挨着真尾巴时为 true：往下翻要重新取页，不能就地追加。 */
  hasNewer: boolean;
  loadingNewer: boolean;
  /** 视口上方内容变化的次数：变了就得把滚动位置按不变量还原。 */
  aboveShift: number;
  onLoadOlder: () => void;
  /** 恢复阅读位置专用：保留窗口往前读，不按当前视口淘汰旧页。 */
  onLoadOlderForRestore: () => void;
  onEndRestore: () => void;
  onLoadNewer: () => void;
  /** 整体换回最新一页：丢过尾巴之后靠它回到真尾巴。 */
  onResetToLatest: () => void;
  /** 回到最新这次的失败：窗口没换、尾巴仍是卸载过的状态。 */
  resetError: AppError | null;
  /** 往前或往后读一页失败：窗口不动，按原游标再试一次就行。 */
  loadError: AppError | null;
  /** 窗口里出现过的消息正文，卸载后仍能给运行状态还原未投递的输入。 */
  bodies: ReadonlyMap<string, string>;
  reportAnchor: (pageIndex: number) => void;
};

/**
 * Chat 中栏的呈现层：头部上下文、消息记录与输入区。所有数据与操作都由
 * props 给出，因此同一份组件既驱动正式路由（服务调用在 chat-pane.tsx），
 * 也驱动开发演示（fixture 与本地回调）。
 */
export function ChatThread({
  back,
  chat,
  agentName,
  members,
  profile,
  humanName,
  messages,
  runState,
  inspectorOpen,
  onToggleInspector,
  filesOpen = false,
  onToggleFiles,
  draft,
  onDraftChange,
  onSend,
  onSendWithAttachments,
  sendPending,
  sendError,
  fieldErrors,
  onStop,
  stopPending,
  stopError,
  onStopRun,
  stoppingRunId,
  runAgentNames,
  onRestoreDraft,
  inputRef,
  titleEditor,
  assistantWatch,
  assistantPending,
  displayTitle,
  subtitle,
  kind,
  senderNames,
  knownSenders,
  runFacts,
  runActivityByMessage,
  runActivitiesError,
  automationRuleLink,
  skills = { state: "unavailable", items: [] },
  onSkillsRefresh,
  archived = false,
  onStartThread,
  history,
  unreadCount = 0,
  onReadThrough,
  anchorMessageId,
  beforeMessages,
  afterMessages,
  readOnlyNotice,
}: {
  /** 返回列表入口：正式路由传 Link，演示传按钮。 */
  back?: ReactNode;
  chat: Chat;
  agentName: string;
  /** 输入区 @ 成员候选；由容器从成员视图算出名字，不在这里重算。 */
  members: readonly MentionMember[];
  profile: AgentResult<AgentProfile> | null;
  humanName: string;
  messages: ChatResult<Message[]>;
  runState: AgentRunResult<ChatRunState>;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  /** 右栏停在「文件」页签时为真，按钮据此呈现按下态。 */
  filesOpen?: boolean;
  /** 工作区文件的独立入口：右栏收起后也从这里一键回来。 */
  onToggleFiles?: () => void;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  /**
   * 有附件时的投递入口：正文与附件交给容器组 FormData 走附件路由；
   * 回 true（已送达）输入区才清空。未注入时带附件的发送退回 onSend。
   */
  onSendWithAttachments?: (
    body: string,
    attachments: readonly ComposerAttachment[],
  ) => Promise<boolean>;
  sendPending: boolean;
  sendError: AppError | null;
  fieldErrors: FieldErrors;
  onStop?: () => void;
  stopPending: boolean;
  stopError: AppError | null;
  /** 群组里按行停止具体 run；DM 继续用输入区的全局停止。 */
  onStopRun?: (runId: string) => void;
  stoppingRunId?: string | null;
  /** instanceId → 分身名，群组运行状态分行时使用。 */
  runAgentNames?: ReadonlyMap<string, string>;
  onRestoreDraft: (body: string) => void;
  inputRef?: Ref<ComposerEditorHandle>;
  /** 重命名入口由容器注入：正式路由接 server function，演示接本地回调。 */
  titleEditor?: ReactNode;
  /** 会话头部的关注入口；无活跃关注时由组件自己返回 null。 */
  assistantWatch?: ReactNode;
  /** 输入区上方的待处理条；组件自身负责边框与内边距，无内容时不渲染。 */
  assistantPending?: ReactNode;
  displayTitle?: string;
  subtitle?: ReactNode;
  kind?: ChatKind;
  senderNames?: ReadonlyMap<string, string>;
  knownSenders?: ReadonlySet<string>;
  runFacts?: Map<string, readonly InfoHubRunSummary[]>;
  /** 已结束 run 的完整工作记录：键是产出该记录的 assistant 消息。 */
  runActivityByMessage?: ReadonlyMap<string, ChatRunActivity>;
  runActivitiesError?: string;
  skills?: import("../../contracts/skill").ChatSkillChoices;
  onSkillsRefresh?: () => void;
  archived?: boolean;
  onStartThread?: (message?: Message) => void;
  /** 自动化消息的来源规则入口由容器注入，演示场景不传即不渲染。 */
  automationRuleLink?: (source: AutomationSource) => ReactNode;
  /** 消息分页窗口；缺省时按单页全量渲染，演示场景不需要它。 */
  history?: ChatHistory;
  /** 服务端未读数：决定「有新消息 · 回到最新」是否出现以及用什么文案。 */
  unreadCount?: number;
  /** 视口里最后一条可见消息变化时上报，容器据此推进已读游标。 */
  onReadThrough?: (messageId: string) => void;
  /** 从审批来源直达的历史消息；加载旧页并滚动到位后消费一次。 */
  anchorMessageId?: string;
  /** 消息列表前的协作上下文（例如系统事件详情）。 */
  beforeMessages?: ReactNode;
  /** 消息列表后的协作投递事实。 */
  afterMessages?: ReactNode;
  /** 协作会话的只读说明：替代输入区，不宣称 Human 可以直接发消息。 */
  readOnlyNotice?: ReactNode;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  /** 上一次落定后的视口：上方内容变化时据此把位置还原回去。 */
  const viewport = useRef<ViewportAnchor | null>(null);
  const anchorPage = useRef(-1);
  const [atBottom, setAtBottom] = useState(() => crewReturnAnchor(chat.id) === undefined);
  const count = messages.ok ? messages.data.length : 0;
  const active = runState.ok ? isRunActive(runState.data) : false;
  const effectiveKind = kind ?? chat.kind;
  const composerStatusLabel = runState.ok
    ? effectiveKind !== "dm" && runState.data.active.length > 0
      ? `${runState.data.active.length} 个 Agent 进行中`
      : runStatusLabel(runState.data)
    : "";
  const first = useRef(crewReturnAnchor(chat.id) === undefined);
  const oldestId = messages.ok ? (messages.data[0]?.id ?? null) : null;
  const newestId = messages.ok ? (messages.data.at(-1)?.id ?? null) : null;
  const reportedId = useRef<string | null>(null);
  const readThroughFrame = useRef<number | null>(null);
  const onReadThroughRef = useRef(onReadThrough);
  onReadThroughRef.current = onReadThrough;
  const reportReadThrough = useCallback(() => {
    if (document.visibilityState !== "visible") return;
    if (readThroughFrame.current !== null) return;
    readThroughFrame.current = requestAnimationFrame(() => {
      readThroughFrame.current = null;
      const element = scroll.current;
      if (element === null) return;
      const id = lastVisibleMessageId(element);
      if (id === null || id === reportedId.current) return;
      reportedId.current = id;
      onReadThroughRef.current?.(id);
    });
  }, []);
  useEffect(
    () => () => {
      if (readThroughFrame.current !== null) {
        cancelAnimationFrame(readThroughFrame.current);
        readThroughFrame.current = null;
      }
    },
    [],
  );

  const approvalLive = useApprovalLive();
  const approvalLiveRef = useRef(approvalLive);
  approvalLiveRef.current = approvalLive;
  const seenApprovalCards = useRef<Set<string>>(new Set());
  const approvalFrame = useRef<number | null>(null);
  const reportApprovalVisibility = useCallback(() => {
    if (document.visibilityState !== "visible") return;
    if (approvalFrame.current !== null) return;
    approvalFrame.current = requestAnimationFrame(() => {
      approvalFrame.current = null;
      const container = scroll.current;
      const current = approvalLiveRef.current;
      if (!container || !current) return;
      const view = container.getBoundingClientRect();
      for (const node of container.querySelectorAll<HTMLElement>("[data-approval-card-id]")) {
        const cardId = node.dataset.approvalCardId;
        if (!cardId || seenApprovalCards.current.has(cardId)) continue;
        const rect = node.getBoundingClientRect();
        const visible = Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top);
        if (visible <= 0) continue;
        const threshold = Math.min(rect.height, view.height) * 0.5;
        if (visible + 0.5 < threshold) continue;
        seenApprovalCards.current.add(cardId);
        void current.markRead(cardId);
      }
    });
  }, []);
  useEffect(
    () => () => {
      if (approvalFrame.current !== null) {
        cancelAnimationFrame(approvalFrame.current);
        approvalFrame.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    if (first.current || atBottom) {
      element.scrollTop = element.scrollHeight;
      first.current = false;
      reportReadThrough();
    }
  }, [count, atBottom, oldestId, newestId, reportReadThrough]);

  useEffect(() => {
    reportApprovalVisibility();
  }, [count, oldestId, newestId, reportApprovalVisibility]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        reportReadThrough();
        reportApprovalVisibility();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reportApprovalVisibility, reportReadThrough]);

  const aboveShift = history?.aboveShift ?? 0;
  const pinning = useRef(false);
  const cancelPin = useRef<() => void>(() => {});
  const historyRef = useRef(history);
  historyRef.current = history;
  const releasePin = () => {
    if (!pinning.current) return;
    cancelPin.current();
    const element = scroll.current;
    if (element !== null) viewport.current = measureViewport(element);
  };

  useLayoutEffect(() => {
    const element = scroll.current;
    const anchor = viewport.current;
    if (element === null || anchor === null) return;
    const { id, offset, delta } = anchor;
    let expected = element.scrollTop;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frames = 0;
    pinning.current = true;
    anchorPage.current = -1;

    const drift = () => {
      const item = id === null ? null : messageItem(element, id);
      if (item !== null && offset !== null)
        return item.getBoundingClientRect().top - element.getBoundingClientRect().top - offset;
      return element.scrollHeight - delta - element.scrollTop;
    };
    const cleanup = () => {
      pinning.current = false;
      cancelAnimationFrame(frame);
      if (timer !== null) clearTimeout(timer);
    };
    const finish = () => {
      cleanup();
      viewport.current = measureViewport(element);
      const page = visiblePage(element);
      if (page === null) return;
      anchorPage.current = page;
      historyRef.current?.reportAnchor(page);
    };
    const pin = () => {
      if (Math.abs(element.scrollTop - expected) > 0.5) return finish();
      const gap = drift();
      if (Math.abs(gap) >= 1) {
        element.scrollTop += gap;
        expected = element.scrollTop;
      }
      if (++frames < PIN_FRAMES) frame = requestAnimationFrame(pin);
      else if (timer === null) timer = setTimeout(pin, PIN_RETRY_MS);
      else finish();
    };
    pin();
    frame = requestAnimationFrame(pin);
    cancelPin.current = cleanup;
    return () => {
      cleanup();
      cancelPin.current = () => {};
    };
  }, [aboveShift]);

  const restoreLoad = useRef<{
    key: string;
    oldest: string | null;
    pages: number;
    stalled: number;
  } | null>(null);
  const consumedUrlAnchor = useRef<string | null>(null);
  useLayoutEffect(() => {
    const urlAnchorKey = anchorMessageId ? `${chat.id}:${anchorMessageId}` : null;
    const urlAnchor =
      urlAnchorKey && consumedUrlAnchor.current !== urlAnchorKey ? anchorMessageId : undefined;
    const saved = crewReturnAnchor(chat.id);
    const targetId = urlAnchor ?? saved?.messageId ?? null;
    const element = scroll.current;
    if (!element || (!urlAnchor && !saved)) return;
    const target = targetId
      ? Array.from(element.querySelectorAll<HTMLElement>("[data-message-id]")).find(
          (item) => item.dataset.messageId === targetId,
        )
      : undefined;
    const oldest = messages.ok ? (messages.data[0]?.id ?? null) : null;
    if (targetId && !target) {
      const key = urlAnchor ? `url:${urlAnchorKey}` : `${chat.id}:${targetId}`;
      const attempt = restoreLoad.current?.key === key ? restoreLoad.current : null;
      if (history?.loadingOlder) return;
      const stalled = attempt !== null && oldest === attempt.oldest ? attempt.stalled + 1 : 0;
      if (history?.hasOlder && (attempt?.pages ?? 0) < 20 && stalled < 3) {
        restoreLoad.current = { key, oldest, pages: (attempt?.pages ?? 0) + 1, stalled };
        history.onLoadOlderForRestore();
        return;
      }
    }
    restoreLoad.current = null;
    history?.onEndRestore();
    if (urlAnchor) {
      consumedUrlAnchor.current = urlAnchorKey;
      if (target) {
        const containerRect = element.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const targetTop = targetRect.top - containerRect.top + element.scrollTop;
        const centered = targetTop - Math.max(0, (element.clientHeight - targetRect.height) / 2);
        element.scrollTop = Math.max(
          0,
          Math.min(centered, element.scrollHeight - element.clientHeight),
        );
      }
    } else if (saved) {
      element.scrollTop = target
        ? element.scrollTop +
          target.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          saved.offset
        : saved.scrollTop;
    }
    setAtBottom(false);
    const page = visiblePage(element);
    if (page !== null) {
      viewport.current = measureViewport(element);
      anchorPage.current = page;
      history?.reportAnchor(page);
    }
    reportReadThrough();
    reportApprovalVisibility();
    clearCrewReturn(chat.id);
  }, [
    anchorMessageId,
    chat.id,
    messages,
    history,
    history?.loadingOlder,
    history?.hasOlder,
    reportApprovalVisibility,
    reportReadThrough,
  ]);

  const title = displayTitle ?? chatDisplayName(chat, agentName);
  const subline = subtitle ?? (effectiveKind === "crew" ? "Crew" : `DM · 你与${agentName}`);

  return (
    <section data-testid="chat-pane" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-20.75 items-center gap-3 border-b border-border px-6.75 py-4.5 max-desktop:min-h-19 max-desktop:gap-1 max-desktop:px-3 max-desktop:py-3.5">
        {back}
        <div className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <h2 data-testid="chat-title" className="min-w-0 truncate text-[17px] tracking-[-0.4px]">
              {title}
            </h2>
            {titleEditor}
          </span>
          <p className="mt-1 flex items-center gap-1.5 text-[10px] whitespace-nowrap text-muted-foreground">
            <span>{subline}</span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {assistantWatch}
          {onStartThread && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="start-thread"
              aria-label="开启新话题"
              title="开启新话题"
              onClick={() => onStartThread()}
            >
              <Icon as={MessageSquarePlus} />
            </Button>
          )}
          <InspectorButtons
            inspectorOpen={inspectorOpen}
            onToggleInspector={onToggleInspector}
            filesOpen={filesOpen}
            onToggleFiles={onToggleFiles}
          />
        </div>
      </header>
      <div
        ref={scroll}
        role="log"
        aria-label="Chat 消息记录"
        data-testid="message-history"
        onWheel={releasePin}
        onTouchStart={releasePin}
        onPointerDown={releasePin}
        onKeyDown={releasePin}
        onScroll={(event) => {
          const element = event.currentTarget;
          const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
          setAtBottom(bottom);
          reportReadThrough();
          reportApprovalVisibility();
          if (history === undefined) return;
          if (!pinning.current) viewport.current = measureViewport(element);
          if (element.scrollTop < LOAD_OLDER_PX && history.hasOlder && !history.loadingOlder) {
            history.onLoadOlder();
          }
          if (
            element.scrollHeight - element.scrollTop - element.clientHeight < LOAD_OLDER_PX &&
            history.hasNewer &&
            !history.loadingNewer
          ) {
            history.onLoadNewer();
          }
          if (pinning.current) return;
          const page = visiblePage(element);
          if (page === null || page === anchorPage.current) return;
          anchorPage.current = page;
          history.reportAnchor(page);
        }}
        className="min-h-0 flex-1 overflow-y-auto px-7 pt-5.75 pb-4.5 max-desktop:px-3.75 max-desktop:py-5 [overflow-anchor:none]"
      >
        {beforeMessages}
        {runActivitiesError && (
          <p
            role="status"
            data-testid="run-activities-error"
            className="mb-3 rounded-control border border-border bg-muted px-3 py-2 text-[11px] text-muted-foreground"
          >
            历史 run 工作记录暂时无法读取：{runActivitiesError}
          </p>
        )}
        {history !== undefined && history.hasOlder && (
          <div className="mb-3 flex justify-center">
            <button
              type="button"
              data-testid="load-older-messages"
              disabled={history.loadingOlder}
              onClick={() => history.onLoadOlder()}
              className="rounded-control border border-border bg-background px-3 py-1.5 text-[11px] text-foreground disabled:opacity-60"
            >
              {history.loadingOlder ? "正在加载更早的消息…" : "加载更早的消息"}
            </button>
          </div>
        )}
        {!messages.ok ? (
          <ChatErrorNotice error={messages.error} testId="messages-load-error" />
        ) : !runState.ok ? (
          <>
            <MessageList
              projectId={chat.projectId}
              messages={messages.data}
              breaks={history?.breaks}
              profile={profile}
              humanName={humanName}
              senderNames={senderNames}
              knownSenders={knownSenders}
              runFacts={runFacts}
              runActivityByMessage={runActivityByMessage}
              automationRuleLink={automationRuleLink}
              onStartThread={onStartThread}
            />
            <ChatErrorNotice error={runState.error} testId="run-state-load-error" />
          </>
        ) : (
          <>
            <MessageList
              projectId={chat.projectId}
              messages={messages.data}
              breaks={history?.breaks}
              profile={profile}
              humanName={humanName}
              senderNames={senderNames}
              knownSenders={knownSenders}
              runFacts={runFacts}
              runActivityByMessage={runActivityByMessage}
              automationRuleLink={automationRuleLink}
              onStartThread={onStartThread}
            />
            <RunStatusPanel
              state={runState.data}
              messages={messages.data}
              bodies={history?.bodies}
              onRestoreDraft={onRestoreDraft}
              chatKind={effectiveKind}
              agentNames={runAgentNames}
              onStopRun={onStopRun}
              stoppingRunId={stoppingRunId}
            />
          </>
        )}
        {afterMessages}
        {history !== undefined && history.hasNewer && (
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              data-testid="load-newer-messages"
              disabled={history.loadingNewer}
              onClick={() => history.onLoadNewer()}
              className="rounded-control border border-border bg-background px-3 py-1.5 text-[11px] text-foreground disabled:opacity-60"
            >
              {history.loadingNewer ? "正在加载更新的消息…" : "加载更新的消息"}
            </button>
          </div>
        )}
        {history?.loadError != null && (
          <p
            role="status"
            data-testid="paging-error"
            className="mt-2 text-center text-[11px] text-muted-foreground"
          >
            加载失败，稍后再试。
          </p>
        )}
        {((unreadCount > 0 && !atBottom) || (history !== undefined && history.hasNewer)) && (
          <button
            type="button"
            data-testid="new-messages-jump"
            onClick={() => {
              if (history !== undefined && history.hasNewer) history.onResetToLatest();
              setAtBottom(true);
            }}
            className="sticky bottom-2 mx-auto mt-3 block rounded-control border border-border bg-background px-3 py-2 text-[11px] text-foreground shadow-sm"
          >
            {unreadCount > 0 && !atBottom ? "有新消息 · 回到最新" : "回到最新"}
          </button>
        )}
        {history?.resetError != null && (
          <p
            role="status"
            data-testid="reset-latest-error"
            className="mt-2 text-center text-[11px] text-muted-foreground"
          >
            回到最新失败，稍后再试。
          </p>
        )}
      </div>
      {assistantPending}
      {archived ? (
        <p
          data-testid="archived-notice"
          className="shrink-0 border-t border-border bg-secondary px-6 py-4 text-[11px] text-muted-foreground max-desktop:px-3"
        >
          这是已归档会话，仅可阅读消息与运行记录。
        </p>
      ) : readOnlyNotice ? (
        readOnlyNotice
      ) : (
        <MessageComposer
          skills={skills}
          onSkillsRefresh={onSkillsRefresh}
          agentName={title}
          members={members}
          draft={draft}
          onDraftChange={onDraftChange}
          onSubmit={onSend}
          onSubmitWithAttachments={
            onSendWithAttachments
              ? (input) => onSendWithAttachments(input.body, input.attachments)
              : undefined
          }
          pending={sendPending}
          error={sendError}
          fieldErrors={fieldErrors}
          runActive={active}
          runStatusLabel={composerStatusLabel}
          stopping={stopPending}
          stopError={stopError}
          onStop={onStop}
          inputRef={inputRef}
        />
      )}
    </section>
  );
}
