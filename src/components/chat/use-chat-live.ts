import { useContext, useEffect, useRef, useState } from "react";
import { ChildSessionsFactsContext } from "./child-sessions-live";
import { CHANGE_SAFETY_POLL_MS, chatTopic } from "../../contracts/change-stream";
import { changeSource, onChangeStreamState, type ChangeSource } from "../../lib/change-stream";
import type { AgentRunResult, ChatRunState } from "../../contracts/agent-run";
import { laterMessageCursor } from "../../contracts/chat";
import type { ChatResult, Message, MessageCursor, MessageWindow } from "../../contracts/chat";
import type { ChatDetailLoaderData } from "./chat-loader";
import { listChildSessionsFn } from "../../server/functions/child-sessions";
import type { ChildSessionsRail } from "../../contracts/child-sessions";
import { getChatRunStateFn } from "../../server/functions/agent-run";
import { listMessagesFn } from "../../server/functions/chat";
import type { AppResult } from "../../contracts/result";

/** 活跃 run 的定点刷新节奏：沿用旧全树 invalidate 的 1.2s，不额外加快。 */
export const CHAT_LIVE_INTERVAL_MS = 1_200;

/**
 * 空闲时也要轮询：后台写入可能在页面没有任何活动 run 时启动新 run，
 * 只靠活跃 run 门禁会让 Agent 回帖一直停在旧消息里。放慢到 5 秒，仍随页面隐藏暂停。
 */
export const CHAT_IDLE_INTERVAL_MS = 5_000;

/** 一个 tick 读回的活动事实：会随 run 与 Crew 变化的那几块，其余事实继续来自 loader。 */
export type ChatLiveFacts = {
  messages: ChatResult<Message[]>;
  /** 这批事实对应的 Chat 历史版本；版本变化后旧增量与旧页必须作废。 */
  historyRevision: number;
  runState: AgentRunResult<ChatRunState>;
  childSessions?: AppResult<ChildSessionsRail>;
};

/** 增量读的种子：loader 那批消息、历史版本与它的尾巴游标。 */
export type ChatLiveSeed = {
  messages: Message[];
  historyRevision: number;
  cursor: MessageCursor | null;
};

/** 活跃读的句柄：停止轮询，或在 loader 换了之后重置 overlay 与游标。 */
export type ChatLiveRefresh = {
  stop: () => void;
  reseed: (seed: ChatLiveSeed) => void;
};

type Environment = {
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
};

export function isActiveRunState(runState: AgentRunResult<ChatRunState>): boolean {
  if (!runState.ok) return false;
  const { data } = runState;
  if (data.sides) {
    return data.sides.chat.active.length > 0 || data.sides.working.active.length > 0;
  }
  return data.active.length > 0;
}

/**
 * run 集合与状态的指纹：只要它变了，就有一次值得整树重读的转移
 * （新 run 出现、状态推进、本轮结束）。停止或起跑都要重读会话、
 * 关联 Task 与 inspector 的轮初快照，而这些东西不在 tick 的读取范围内。
 */
function runSignature(runState: AgentRunResult<ChatRunState>): string | null {
  if (!runState.ok) return null;
  const { data } = runState;
  const sides = data.sides
    ? [data.sides.chat, data.sides.working]
    : [{ latest: data.latest, active: data.active }];
  const observed: string[] = [];
  for (const side of sides) {
    const activeIds = new Set(side.active.map((run) => run.id));
    for (const run of side.active) observed.push(`${run.id}:${run.status}`);
    // 收尾那一 tick 只剩 latest 在变，它不在活跃集合里时也要算进指纹。
    // 两侧分别计数：对话侧收尾不能盖掉工作侧的起跑或收尾。
    if (side.latest && !activeIds.has(side.latest.id)) {
      observed.push(`${side.latest.id}:${side.latest.status}`);
    }
  }
  return observed.join(",");
}

/** 子会话卡的指纹：忽略每秒都在变的 elapsedMs，只在卡片事实变化时重读整树。 */
function childSessionsSignature(result: AppResult<ChildSessionsRail> | undefined): string | null {
  if (!result?.ok) return null;
  const { delegations, ...rest } = result.data;
  return JSON.stringify({
    ...rest,
    delegations: {
      ...delegations,
      active: delegations.active.map(({ elapsedMs: _elapsedMs, ...card }) => card),
      inactive: delegations.inactive.map(({ elapsedMs: _elapsedMs, ...card }) => card),
    },
  });
}

/**
 * 可见时每 1.2s 读一次这条 Chat 的消息与 run 状态，页面只把结果叠在 loader 事实之上。
 * 消息只读 loader 那批之后的增量，按 id 去重后追加到 overlay；run 指纹变化时回报一次
 * `onRunChanged`，新消息到达时回报一次 `onMessagesChanged`，由页面做一次整树 invalidate。
 * 每次 tick 只发三个读，不再重跑整棵路由的 loader。
 */
export function createChatLiveRefresh({
  seed,
  reads,
  onFacts,
  onRunChanged,
  onMessagesChanged,
  seedSignature = null,
  seedChildSessions,
  environment,
  intervalMs = CHAT_LIVE_INTERVAL_MS,
  stopWhenIdle = true,
  active = false,
  changes,
}: {
  seed: ChatLiveSeed;
  reads: {
    messages: (after: MessageCursor | null) => Promise<ChatResult<MessageWindow>>;
    runState: () => Promise<AgentRunResult<ChatRunState>>;
    childSessions?: () => Promise<AppResult<ChildSessionsRail>>;
  };
  onFacts: (facts: ChatLiveFacts) => void;
  onRunChanged: () => void;
  /** 新消息到达时回报一次，让 Info Hub 的消息计数与最近消息时间同步。 */
  onMessagesChanged?: () => void;
  /** loader 已经读到过的那份 run 指纹：tick 结果与它一致就不必重读整树。 */
  seedSignature?: string | null;
  seedChildSessions?: AppResult<ChildSessionsRail>;
  environment: Environment;
  intervalMs?: number;
  /** 默认在 run 收尾后停止；页面需要持续发现新 run 时传 false。 */
  stopWhenIdle?: boolean;
  /** 当前是否有活动 run；有推送时活跃 run 仍按 intervalMs 追赶回复流与活动。 */
  active?: boolean;
  /** 有推送时用安全间隔读一次，没有推送退回轮询节奏。 */
  changes?: ChangeSource;
}): ChatLiveRefresh {
  const { document } = environment;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  // 一次只允许一个 tick 在途：服务端挂起时排队重试只会把队列压得更长。
  let inFlight = false;
  let pushPending = false;
  let activeRun = active;
  let signature = seedSignature;
  let childSeen = childSessionsSignature(seedChildSessions);
  // overlay = loader 那批 + 之后 tick 追加的增量；`known` 用来去掉两者重叠的部分。
  let overlay = [...seed.messages];
  let known = new Set(overlay.map((entry) => entry.id));
  let cursor = seed.cursor;
  let revision = seed.historyRevision;
  let messageSignature = overlay.at(-1)?.id ?? null;
  // reseed 后仍在途的旧 tick 结果必须丢弃，不能把旧版本的增量写回来。
  let generation = 0;

  const reseed = (next: ChatLiveSeed) => {
    generation += 1;
    overlay = [...next.messages];
    known = new Set(overlay.map((entry) => entry.id));
    cursor = next.cursor;
    revision = next.historyRevision;
    messageSignature = overlay.at(-1)?.id ?? null;
  };

  const schedule = () => {
    if (stopped) return;
    const interval = activeRun || !changes?.connected() ? intervalMs : CHANGE_SAFETY_POLL_MS.chat;
    timer = setTimeout(() => void tick(), interval);
  };

  /** 推送到达：不必等满轮询间隔；正在读就记一笔，让这一轮结束立刻补读。 */
  const wake = () => {
    if (stopped || document.visibilityState !== "visible") return;
    if (inFlight) {
      pushPending = true;
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    void tick();
  };

  async function tick() {
    clearTimeout(timer);
    timer = undefined;
    if (stopped || inFlight) return;
    if (document.visibilityState !== "visible") {
      schedule();
      return;
    }
    inFlight = true;
    const tickGeneration = generation;
    try {
      const [window, runState, childSessions] = await Promise.all([
        reads.messages(cursor),
        reads.runState(),
        reads.childSessions?.(),
      ]);
      if (stopped || tickGeneration !== generation) return;
      let messages: ChatResult<Message[]>;
      let revisionMoved = false;
      if (window.ok) {
        if (window.data.historyRevision !== revision) {
          // 历史版本变了（例如清除历史）：旧增量、游标与版本整体作废，改成新版本的事实。
          revision = window.data.historyRevision;
          overlay = [...window.data.messages];
          known = new Set(overlay.map((entry) => entry.id));
          cursor = window.data.tailCursor;
          revisionMoved = true;
        } else {
          // loader 与 tick 之间有竞态，同一条消息可能两边都出现；重叠是正常现象。
          for (const entry of window.data.messages) {
            if (known.has(entry.id)) continue;
            known.add(entry.id);
            overlay.push(entry);
          }
          // reseed 可能在本轮在途时把游标推后：取较后者，不回退也不重读。
          cursor = laterMessageCursor(cursor, window.data.tailCursor);
        }
        messages = { ...window, data: overlay };
      } else {
        // 增量读失败照旧把错误交给页面，不回退成 loader 那批旧事实。
        messages = window;
      }
      onFacts({
        messages,
        historyRevision: revision,
        runState,
        ...(childSessions ? { childSessions } : {}),
      });
      const nextChild = childSessionsSignature(childSessions);
      const childMoved = nextChild !== null && nextChild !== childSeen;
      if (nextChild !== null) childSeen = nextChild;
      const next = runSignature(runState);
      const nextActive = isActiveRunState(runState);
      if (runState.ok) activeRun = nextActive;
      const nextMessage = overlay.at(-1)?.id ?? null;
      const messageMoved = nextMessage !== messageSignature;
      messageSignature = nextMessage;
      let runMoved = false;
      if (next !== null) {
        runMoved = next !== signature;
        signature = next;
      }
      // run 或 Crew 变了就整树重读；历史版本变化也必须整树重读。
      // 只有消息变化时也重读一次，让不在 tick 读取范围内的 Info Hub 计数跟上来。
      if (runMoved || childMoved || revisionMoved) onRunChanged();
      else if (messageMoved) onMessagesChanged?.();
      // run 状态读不到时不改门禁：下一 tick 继续读，结束判定只认成功的响应。
      if (runState.ok && !nextActive && stopWhenIdle) {
        stop();
        return;
      }
    } catch {
      // 单次读失败保持门禁不变：下一 tick 重试，不把失败当成本轮结束。
    } finally {
      inFlight = false;
      if (!stopped) {
        if (pushPending) {
          pushPending = false;
          void tick();
        } else schedule();
      }
    }
  }

  // 从后台切回前台立刻补一次读数，而不是等满一个间隔。
  const resume = () => {
    if (stopped || inFlight) return;
    if (document.visibilityState !== "visible") return;
    clearTimeout(timer);
    timer = undefined;
    void tick();
  };
  const unsubscribe = changes?.subscribe(wake);
  // 连接状态一变就按新节奏重排定时器：断开立刻从 15 秒退回原间隔，不用等这一读到点。
  const unsubscribeState = changes
    ? onChangeStreamState(() => {
        if (stopped || inFlight) return;
        clearTimeout(timer);
        timer = undefined;
        schedule();
      })
    : undefined;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", resume);
    unsubscribe?.();
    unsubscribeState?.();
  }
  document.addEventListener("visibilitychange", resume);
  schedule();
  return {
    stop,
    reseed,
  };
}

/** 生产接法：一次 tick 并发读消息增量与 run 状态，每个读各自保留自己的错误语义。 */
export function chatLiveReads(chatId: string, projectId: string, childSessions = false) {
  return {
    ...(childSessions
      ? {
          childSessions: () => listChildSessionsFn({ data: { projectId, chatId } }),
        }
      : {}),
    messages: (after: MessageCursor | null) =>
      listMessagesFn({ data: { chatId, ...(after === null ? {} : { after }) } }),
    runState: () => getChatRunStateFn({ data: { chatId } }),
  };
}

/** loader 那批是首屏与重置锚点：tick 只读它之后的增量，叠在它上面。 */
function loaderSeed(loader: ChatDetailLoaderData): ChatLiveSeed {
  if (!loader.ok || !loader.messages.ok) return { messages: [], historyRevision: -1, cursor: null };
  return {
    messages: loader.messages.data.messages,
    historyRevision: loader.messages.data.historyRevision,
    cursor: loader.messages.data.tailCursor,
  };
}

/**
 * 页面的活跃读数。`loader` 同时是种子（已读到的 run 指纹）与重置锚点：
 * loader 一换（invalidate 之后）就丢掉 overlay，游标回到 loader 的尾巴，
 * 让更晚的 loader 事实优先，不让一次早于 loader 的 tick 覆盖它。换 Chat 时旧 tick 的结果按 chatId 丢弃。
 * 可见时始终轮询：有活动 run 用 1.2s，空闲用 5s，确保后台后来启动的 run 也能被发现。
 */
export function useChatLive({
  chatId,
  projectId,
  active,
  loader,
  onRunChanged,
}: {
  chatId: string;
  projectId: string;
  active: boolean;
  loader: ChatDetailLoaderData;
  onRunChanged: () => void;
}): ChatLiveFacts | null {
  const publishChildFacts = useContext(ChildSessionsFactsContext);
  const [state, setState] = useState<{ chatId: string; facts: ChatLiveFacts } | null>(null);
  const changed = useRef(onRunChanged);
  changed.current = onRunChanged;
  const seed = loaderSeed(loader);
  const seedRef = useRef(seed);
  seedRef.current = seed;
  const refresh = useRef<ChatLiveRefresh | null>(null);
  const seedSignature = loader.ok ? runSignature(loader.runState) : null;
  const hasChildSessions = loader.ok && loader.session.chat.kind !== "thread";
  const childSeed = useRef(loader.ok ? loader.childSessions : undefined);
  childSeed.current = loader.ok ? loader.childSessions : undefined;
  useEffect(() => {
    const chat = chatId;
    const instance = createChatLiveRefresh({
      seed: seedRef.current,
      reads: chatLiveReads(chat, projectId, hasChildSessions),
      seedChildSessions: childSeed.current,
      onFacts: (facts) => {
        setState({ chatId: chat, facts });
        if (facts.childSessions) publishChildFacts?.({ chatId: chat, result: facts.childSessions });
      },
      onRunChanged: () => changed.current(),
      onMessagesChanged: () => changed.current(),
      seedSignature,
      intervalMs: active ? CHAT_LIVE_INTERVAL_MS : CHAT_IDLE_INTERVAL_MS,
      stopWhenIdle: false,
      active,
      changes: changeSource([chatTopic(chat)]),
      environment: { document },
    });
    refresh.current = instance;
    return () => {
      if (refresh.current === instance) refresh.current = null;
      instance.stop();
    };
  }, [active, chatId, projectId, seedSignature, hasChildSessions, publishChildFacts]);
  useEffect(() => {
    setState(null);
    refresh.current?.reseed(seedRef.current);
  }, [loader]);
  if (!state || state.chatId !== chatId) return null;
  if (seed.historyRevision >= 0 && state.facts.historyRevision !== seed.historyRevision)
    return null;
  return state.facts;
}
