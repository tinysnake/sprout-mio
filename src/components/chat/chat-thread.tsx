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
import { conversationRunSide, sideRunState, type WorkingRunView } from "./chat-run-display";
import { chatDisplayName } from "./chat-display";
import { RunStatusPanel, isRunActive, runStatusLabel } from "./run-status";
import { useReplyStreamOverlay } from "./reply-stream-host";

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
  commandNotice,
  commandBlockedReason,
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
  settledRunsByRun,
  workingRunsByOrigin,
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
  /** 命令菜单等待/结果提示，放在输入区上方。 */
  commandNotice?: ReactNode;
  /** 压缩等待期间禁止编辑与发送，占位文案说明原因。 */
  commandBlockedReason?: string | null;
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
  /** 全部已结束记录按 runId 索引，供回复流弹窗定位无消息的工作侧记录。 */
  settledRunsByRun?: ReadonlyMap<string, ChatRunActivity>;
  /** 工作侧交办 run 按来源 chat-side runId 分组挂载。 */
  workingRunsByOrigin?: ReadonlyMap<string, readonly WorkingRunView[]>;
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
  const effectiveKind = kind ?? chat.kind;
  const runSide = conversationRunSide(profile, effectiveKind);
  const active = runState.ok ? isRunActive(runState.data, runSide) : false;
  const primaryRuns = runState.ok ? sideRunState(runState.data, runSide) : null;
  const { openReplyStream, replyDialog } = useReplyStreamOverlay({
    chatId: chat.id,
    messages,
    runState,
    runActivityByMessage,
    settledRunsByRun,
  });
  const composerStatusLabel = runState.ok
    ? effectiveKind !== "dm" && (primaryRuns?.active.length ?? 0) > 0
      ? `${primaryRuns?.active.length ?? 0} 个 Agent 进行中`
      : runStatusLabel(runState.data, runSide)
    : "";
  const first = useRef(crewReturnAnchor(chat.id) === undefined);
  const oldestId = messages.ok ? (messages.data[0]?.id ?? null) : null;
  const newestId = messages.ok ? (messages.data.at(-1)?.id ?? null) : null;
  // 已读游标只认「真正看到」的消息；报过的最后一条记在这，同一条不重复报。
  const reportedId = useRef<string | null>(null);
  const readThroughFrame = useRef<number | null>(null);
  const onReadThroughRef = useRef(onReadThrough);
  onReadThroughRef.current = onReadThrough;
  // 滚动一帧会触发多次，合并成一次报告；标签页隐藏时屏幕上没有内容，不能标已读。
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
        // 取消后必须清空：StrictMode 会在挂载后立刻模拟一次卸载再挂载，
        // 若只 cancel 不清 ref，这一次的报告就永久卡在 pending 上。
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
      // 贴底后视口底边就是真尾巴，顺手把游标推到位。依赖 tail id 是因为换窗口后
      // 长度可能不变，只有 id 变了也要重新贴底并补报。
      reportReadThrough();
    }
  }, [count, atBottom, oldestId, newestId, reportReadThrough]);

  // 新消息落定后检查是否已有审批锚点进入 Chat 可视区域。
  useEffect(() => {
    reportApprovalVisibility();
  }, [count, oldestId, newestId, reportApprovalVisibility]);

  // 从隐藏回到可见时补报一次：隐藏期间游标没有跟着视口走。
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
  // 钉位置期间要能被用户的真实手势打断：手势由输入事件表达，不靠算 scrollTop 差值。
  const cancelPin = useRef<() => void>(() => {});
  const historyRef = useRef(history);
  historyRef.current = history;
  const releasePin = () => {
    if (!pinning.current) return;
    cancelPin.current();
    const element = scroll.current;
    if (element !== null) viewport.current = measureViewport(element);
  };

  // 上方内容变了：按锚点消息的实际位置把视口钉回去，而不是靠"高度差"。
  // 同一个提交里也可能丢掉视口下方的页，高度差就不再等于上方的变化量；
  // 按元素位置纠正只依赖"这条消息在屏幕上待过哪儿"，两头怎么变都对。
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
    // 上方内容变了，页号也跟着平移：这里记的旧页号对新数组不再成立，落定后必须重报。
    anchorPage.current = -1;

    // 锚点还在就按它的位置纠偏；被卸载了就退回高度不变量（那时变化的都在视口上方）。
    const drift = () => {
      const item = id === null ? null : messageItem(element, id);
      if (item !== null && offset !== null)
        return item.getBoundingClientRect().top - element.getBoundingClientRect().top - offset;
      return element.scrollHeight - delta - element.scrollTop;
    };
    // 收手只解自己的锁：cleanup 里不能重新量视口，那一刻测到的是"变完之后"的样子，
    // 拿它当基准会让下一次还原原地不动。
    const cleanup = () => {
      pinning.current = false;
      cancelAnimationFrame(frame);
      if (timer !== null) clearTimeout(timer);
    };
    // 钉稳之后要主动收手：`pinning` 一直为真会吞掉后续的滚动手势与翻页检查。
    const finish = () => {
      cleanup();
      // 记下落定后的视口：下一次（用户没再滚动就再来一次）还原才有真值。
      viewport.current = measureViewport(element);
      // 落定之后视口停在哪一页就报哪一页。不报的话，程序化还原的滚动不会更新锚点，
      // 锚点就会一直停在插页前的位置，最后把刚插进来的那页当成"离得太远"丢掉。
      const page = visiblePage(element);
      if (page === null) return;
      anchorPage.current = page;
      historyRef.current?.reportAnchor(page);
    };
    const pin = () => {
      // 用户自己滚动了就放手，不跟人抢（scrollTop 会被取整，差不超过半像素算没动）。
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
    // 此刻布局已刷新，量到的就是真值；之后几帧只是等既有行重排落定。
    pin();
    frame = requestAnimationFrame(pin);
    cancelPin.current = cleanup;
    return () => {
      cleanup();
      cancelPin.current = () => {};
    };
  }, [aboveShift]);

  // 返回锚点可能落在窗口之外：往前读到它为止。每读一页都必须让首条消息前进，
  // 否则（没有更早、读取失败、服务端返回重复页）立即退回保存的 scrollTop，绝不空转。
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
      // 首页加载与新消息可能和恢复请求交错；同一游标允许重试两轮，仍无进展就回退。
      if (history?.hasOlder && (attempt?.pages ?? 0) < 20 && stalled < 3) {
        restoreLoad.current = { key, oldest, pages: (attempt?.pages ?? 0) + 1, stalled };
        history.onLoadOlderForRestore();
        return;
      }
    }
    restoreLoad.current = null;
    history?.onEndRestore();
    if (urlAnchor) {
      // 直接链接只消费一次；不然新消息到来时会再次把视口拽回旧消息。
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
    // 程序化设 scrollTop 不一定触发 scroll 事件；主动报告目标所在页，
    // 否则窗口 anchor 仍停在最新页，下一次 live/loader 更新会把刚恢复的页裁掉。
    const page = visiblePage(element);
    if (page !== null) {
      viewport.current = measureViewport(element);
      anchorPage.current = page;
      history?.reportAnchor(page);
    }
    // 程序化定位不会触发 scroll 事件，主动报一次避免恢复到的位置不算已读。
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
          // 还原滚动位置的那几帧里别重量视口：量到的可能是还没落定的中间态。
          if (!pinning.current) viewport.current = measureViewport(element);
          // 接近顶部就再往前要一页；滚到真顶部反而不如提前一屏，滚动手感更连续。
          if (element.scrollTop < LOAD_OLDER_PX && history.hasOlder && !history.loadingOlder) {
            history.onLoadOlder();
          }
          // 接近底部同理往后再要一页：只在尾巴被卸载后才可能，挨着真尾巴时按增量读走。
          if (
            element.scrollHeight - element.scrollTop - element.clientHeight < LOAD_OLDER_PX &&
            history.hasNewer &&
            !history.loadingNewer
          ) {
            history.onLoadNewer();
          }
          // 还原中的位置不算用户的选择，不然半路丢掉页会让还原基准失效。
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
              workingRunsByOrigin={workingRunsByOrigin}
              onOpenReplyStream={openReplyStream}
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
              workingRunsByOrigin={workingRunsByOrigin}
              onOpenReplyStream={openReplyStream}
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
              onOpenReplyStream={openReplyStream}
              side={runSide}
              workingRunsByOrigin={workingRunsByOrigin}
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
              // 尾巴被卸载过就先整体换回最新一页，否则只是把当前窗口滚到底（贴底由 atBottom 的 effect 完成）。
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
      {commandNotice}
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
          blockedReason={commandBlockedReason}
        />
      )}
      {replyDialog}
    </section>
  );
}
