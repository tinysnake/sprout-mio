import type { AgentProfile, AgentResult } from "../../contracts/agent";
import type { AgentSide } from "../../contracts/agent-execution";
import type {
  AgentRunStatus,
  ChatRunActiveRun,
  ChatRunActivity,
  ChatRunSideState,
  ChatRunState,
  RunActivity,
} from "../../contracts/agent-run";
import type { ChatKind } from "../../contracts/chat";

/** 工作侧交办 run 在来源 chat-side 回复底部的一次独立展示。 */
export type WorkingRunView = {
  runId: string;
  originRunId: string;
  status: AgentRunStatus;
  activity: RunActivity;
  queuedAt?: string;
};

/**
 * 取某一运行侧的事实；没有 sides 的旧夹具按顶层单侧返回。
 * 传入 side 时始终优先该侧，避免对话侧与工作侧互相覆盖。
 */
export function sideRunState(state: ChatRunState, side?: AgentSide): ChatRunSideState {
  if (side && state.sides) return state.sides[side];
  return { latest: state.latest, active: state.active, inputs: state.inputs };
}

/** 当前会话主侧的运行侧：只有启用 chatSide 的小助理自身 DM 才是 chat。 */
export function conversationRunSide(
  profile: AgentResult<AgentProfile> | null,
  kind?: ChatKind,
): AgentSide {
  return kind === "dm" && profile?.ok && profile.data.chatSideEnabled ? "chat" : "working";
}

/** 两个运行侧的全部活动行；回复流弹窗按 runId 找活动快照时不能只看主侧。 */
export function allActiveRunRows(state: ChatRunState): readonly ChatRunActiveRun[] {
  if (!state.sides) return state.active;
  return [...state.sides.chat.active, ...state.sides.working.active];
}

function queuedOrder(value: string | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/**
 * 把没有最终消息的工作侧 settled 记录与正在运行的活动快照合并，按来源 runId 分组。
 * 同一个工作 run 同时出现在活动和历史里时只挂一次，活动快照优先；
 * 同来源的多次交办按 queuedAt 依次排列，后续在回复底部逐段展示。
 */
export function workingRunsByOrigin(
  state: ChatRunState | null,
  activities: readonly ChatRunActivity[],
): Map<string, WorkingRunView[]> {
  const byRun = new Map<string, WorkingRunView>();
  for (const record of activities) {
    if (record.side !== "working") continue;
    // 有最终消息的工作侧记录仍按消息归属展示，不走来源交办挂载。
    if (record.assistantMessageId) continue;
    if (!record.originRunId || !record.activity) continue;
    byRun.set(record.runId, {
      runId: record.runId,
      originRunId: record.originRunId,
      status: record.status,
      activity: record.activity,
      ...(record.queuedAt ? { queuedAt: record.queuedAt } : {}),
    });
  }
  if (state) {
    const working = sideRunState(state, "working");
    // 收尾这一 tick 的摘要已带出无消息工作 run 的 activity；历史查询刷新前先用它接上。
    const latest = working.latest;
    if (
      latest &&
      latest.side === "working" &&
      !latest.assistantMessageId &&
      latest.originRunId &&
      latest.activity
    ) {
      byRun.set(latest.id, {
        runId: latest.id,
        originRunId: latest.originRunId,
        status: latest.status,
        activity: latest.activity,
        ...(latest.queuedAt ? { queuedAt: latest.queuedAt } : {}),
      });
    }
    for (const row of working.active) {
      if (row.side !== "working") continue;
      if (!row.originRunId || !row.activity) continue;
      byRun.set(row.id, {
        runId: row.id,
        originRunId: row.originRunId,
        status: row.status,
        activity: row.activity,
        ...(row.queuedAt ? { queuedAt: row.queuedAt } : {}),
      });
    }
  }
  const grouped = new Map<string, WorkingRunView[]>();
  let index = 0;
  for (const view of byRun.values()) {
    const list = grouped.get(view.originRunId) ?? [];
    list.push(view);
    grouped.set(view.originRunId, list);
    index += 1;
  }
  for (const list of grouped.values()) {
    const order = new Map(list.map((view, position) => [view.runId, position] as const));
    list.sort((a, b) => {
      const ao = queuedOrder(a.queuedAt);
      const bo = queuedOrder(b.queuedAt);
      if (Number.isFinite(ao) && Number.isFinite(bo) && ao !== bo) return ao - bo;
      if (Number.isFinite(ao) !== Number.isFinite(bo)) return Number.isFinite(ao) ? -1 : 1;
      return (order.get(a.runId) ?? index) - (order.get(b.runId) ?? index);
    });
  }
  return grouped;
}

/** 来源消息属于哪个 chat-side run：优先已结束记录，其次 InfoHub 关联，绝不按时间猜。 */
export function sourceRunIdForMessage(
  activityRecord: ChatRunActivity | undefined,
  links: readonly { runId: string }[] | undefined,
): string | undefined {
  return activityRecord?.runId ?? links?.[0]?.runId;
}
