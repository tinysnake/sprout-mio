import * as React from "react";
import { useNavigate } from "@tanstack/react-router";
import type {
  ApprovalCapsule,
  ApprovalCardView,
  ApprovalDashboard,
} from "../../contracts/approval-card";
import { CHANGE_SAFETY_POLL_MS, projectTopic } from "../../contracts/change-stream";
import type { AppError } from "../../contracts/result";
import { changeSource } from "../../lib/change-stream";
import {
  getApprovalCapsuleFn,
  getApprovalDashboardFn,
  markApprovalCardReadFn,
} from "../../server/functions/approval-card";
import { useToast } from "../ui/toast";

type ApprovalLiveValue = {
  projectId: string;
  dashboard: ApprovalDashboard | null;
  capsule: ApprovalCapsule | null;
  /** 每次成功刷新递增：详情与列表据此对齐服务端事实。 */
  revision: number;
  loading: boolean;
  error: AppError | null;
  refresh: () => Promise<void>;
  markRead: (cardId: string) => Promise<void>;
};

const ApprovalLiveContext = React.createContext<ApprovalLiveValue | null>(null);

export function useApprovalLive(): ApprovalLiveValue | null {
  return React.useContext(ApprovalLiveContext);
}

/** 列表中所有未读卡（含阻塞与非阻塞），按 chatId 聚合供 Chat 列表显示黄色角标。 */
export function approvalUnreadByChat(
  dashboard: ApprovalDashboard | null,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  if (!dashboard) return counts;
  for (const card of [...dashboard.blocking, ...dashboard.nonBlocking]) {
    if (card.read || card.hiddenFromDashboard) continue;
    if (card.status === "archived" || card.status === "read") continue;
    counts.set(card.chatId, (counts.get(card.chatId) ?? 0) + 1);
  }
  return counts;
}

/** 审批卡片在 Chat 列表上共用一份 Project 级 live 数据；没有 Provider 时返回空。 */
export function useChatApprovalUnread(): ReadonlyMap<string, number> {
  const live = useApprovalLive();
  return React.useMemo(() => approvalUnreadByChat(live?.dashboard ?? null), [live?.dashboard]);
}

export function ApprovalLiveProvider({
  projectId,
  enabled = true,
  children,
}: {
  projectId: string | undefined;
  enabled?: boolean;
  children: React.ReactNode;
}) {
  if (!projectId) return <>{children}</>;
  return (
    <ApprovalLive projectId={projectId} enabled={enabled}>
      {children}
    </ApprovalLive>
  );
}

function ApprovalLive({
  projectId,
  enabled,
  children,
}: {
  projectId: string;
  enabled: boolean;
  children: React.ReactNode;
}) {
  const toast = useToast();
  const navigate = useNavigate();
  const [dashboard, setDashboard] = React.useState<ApprovalDashboard | null>(null);
  const [capsule, setCapsule] = React.useState<ApprovalCapsule | null>(null);
  const [revision, setRevision] = React.useState(0);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<AppError | null>(null);
  const generation = React.useRef(0);
  // null 表示还没建立基线：首屏已有的非阻塞卡只展示，不补一轮 toast。
  const knownNonBlocking = React.useRef<Set<string> | null>(null);

  const refresh = React.useCallback(async () => {
    if (!enabled) return;
    const current = ++generation.current;
    const [dashboardResult, capsuleResult] = await Promise.all([
      getApprovalDashboardFn({ data: { projectId } }),
      getApprovalCapsuleFn({ data: { projectId } }),
    ]);
    if (current !== generation.current) return;
    setLoading(false);
    if (!dashboardResult.ok) {
      setError(dashboardResult.error);
      return;
    }
    setError(null);
    setDashboard(dashboardResult.data);
    setCapsule(capsuleResult.ok ? capsuleResult.data : null);
    setRevision((value) => value + 1);

    const currentIds = new Set(dashboardResult.data.nonBlocking.map((card) => card.id));
    const known = knownNonBlocking.current;
    if (known === null) {
      knownNonBlocking.current = currentIds;
    } else {
      for (const card of dashboardResult.data.nonBlocking) {
        if (known.has(card.id)) continue;
        // 只有新进入待处理状态的非阻塞卡才提醒；自己刚提交后的 answered 不提醒。
        if (card.status !== "pending" && card.status !== "unread") continue;
        toast.show({
          title: card.kind === "report" ? "收到只读报告" : "收到非阻塞请求",
          description: `${card.author.profileName} · ${card.title}`,
          action: {
            label: "查看",
            onClick: () => {
              void navigate({
                to: "/projects/$projectId/approvals/$cardId",
                params: { projectId, cardId: card.id },
              });
            },
          },
        });
      }
      knownNonBlocking.current = currentIds;
    }
  }, [enabled, navigate, projectId, toast]);

  const markRead = React.useCallback(
    async (cardId: string) => {
      const result = await markApprovalCardReadFn({ data: { cardId } });
      if (!result.ok) {
        setError(result.error);
      }
      await refresh();
    },
    [refresh],
  );

  React.useEffect(() => {
    knownNonBlocking.current = null;
    generation.current += 1;
    void refresh();
    return () => {
      generation.current += 1;
    };
  }, [refresh]);

  React.useEffect(() => {
    if (!enabled) return;
    const source = changeSource([projectTopic(projectId)]);
    const unsubscribe = source.subscribe(() => {
      void refresh();
    });
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onVisibility);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, CHANGE_SAFETY_POLL_MS.project);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onVisibility);
      window.clearInterval(timer);
    };
  }, [enabled, projectId, refresh]);

  const value = React.useMemo<ApprovalLiveValue>(
    () => ({
      projectId,
      dashboard: dashboard?.projectId === projectId ? dashboard : null,
      capsule: capsule?.projectId === projectId ? capsule : null,
      revision,
      loading,
      error,
      refresh,
      markRead,
    }),
    [capsule, dashboard, error, loading, markRead, projectId, refresh, revision],
  );

  return (
    <ApprovalLiveContext.Provider value={enabled ? value : null}>
      {children}
    </ApprovalLiveContext.Provider>
  );
}

/** 把一张卡在本地标记为已读，供点击/可见立即反馈；随后仍由服务端刷新校准。 */
export function markCardReadLocally(
  dashboard: ApprovalDashboard | null,
  cardId: string,
): ApprovalDashboard | null {
  if (!dashboard) return dashboard;
  const card = [...dashboard.blocking, ...dashboard.nonBlocking].find(
    (entry) => entry.id === cardId,
  );
  if (!card || card.read) return dashboard;
  const update = (entry: ApprovalCardView) =>
    entry.id === cardId ? { ...entry, read: true } : entry;
  return {
    ...dashboard,
    blocking: dashboard.blocking.map(update),
    nonBlocking: dashboard.nonBlocking.map(update),
    counts: { ...dashboard.counts, unreadCards: Math.max(0, dashboard.counts.unreadCards - 1) },
  };
}
