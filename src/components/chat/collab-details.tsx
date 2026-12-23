import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { Message } from "../../contracts/chat";
import type {
  CollabSummary,
  CollabSummaryDelivery,
  SystemEvent,
  SystemEventCategory,
  SystemEventDelivery,
} from "../../contracts/collab";
import { senderKey } from "./chat-session-display";
import { chatTimeLabel } from "./format";

const CATEGORY_LABELS: Record<SystemEventCategory, string> = {
  lease_contention: "Machine 租约争用",
  worker_network: "Worker 连接异常",
  model_upstream: "模型上游不可用",
};

const EVENT_STATUS_LABELS: Record<SystemEvent["status"], string> = {
  open: "待处理",
  acknowledged: "已确认",
  resolved: "已恢复",
};

const WAKE_REASON_LABELS: Record<string, string> = {
  opened: "首次发现",
  expanded: "范围扩大",
  recovery_pending: "恢复观察中",
  recovery_unknown: "恢复状态未知",
  lead_failed: "Lead 处理失败",
};

const DELIVERY_ERROR_LABELS: Record<string, string> = {
  target_unavailable: "目标不可用",
  delivery_failed: "投递失败",
  project_lead_missing: "项目尚未有 Project Lead",
  project_lead_unavailable: "Project Lead 暂时不可用",
  lead_wake_failed: "Project Lead 唤醒失败",
  fact_message_missing: "事件事实消息缺失",
  agent_not_participating: "目标 Agent 不再是协作参与方",
  crew_lead_missing: "Crew 还没有 Lead",
  crew_lead_not_participating: "Crew Lead 不是协作参与方",
  collab_chat_missing: "协作会话不存在",
};

function errorLabel(error: string): string {
  return DELIVERY_ERROR_LABELS[error] ?? error;
}

function systemDeliveryState(
  delivery: SystemEventDelivery | null | undefined,
): { label: string; result: string } {
  if (!delivery) return { label: "尚未投递", result: "事件事实已保存。" };
  if (delivery.state === "waiting_lead") {
    return {
      label:
        delivery.lastError === "project_lead_missing"
          ? "等待首位 Agent"
          : "等待 Project Lead",
      result:
        delivery.lastError === "project_lead_missing"
          ? "事件事实已保存，首位 Agent 加入并成为 Project Lead 后继续投递。"
          : `事件事实已保存，等待 Project Lead 接手。${delivery.lastError ? `（${errorLabel(delivery.lastError)}）` : ""}`,
    };
  }
  if (delivery.state === "delivered") {
    return {
      label: "已交给 Project Lead",
      result: `事件事实已写入，已向 Project Lead 投递（第 ${delivery.attempts} 次尝试）。`,
    };
  }
  return {
    label: delivery.lastError ? "待重试" : "待投递",
    result: delivery.lastError
      ? `事件事实已保存，上次尝试失败：${errorLabel(delivery.lastError)}。将在下次重试时继续投递。`
      : "事件事实已保存，等待投递。",
  };
}

function formatDeliveryTime(iso: string | null): string {
  if (!iso) return "无";
  const label = chatTimeLabel(iso);
  return label || iso;
}

function SystemEventCard({
  event,
  focused,
}: {
  event: SystemEvent;
  focused: boolean;
}) {
  const [open, setOpen] = useState(focused);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    ref.current?.scrollIntoView?.({ block: "nearest" });
    ref.current?.focus?.({ preventScroll: true });
  }, [focused]);
  const delivery = systemDeliveryState(event.delivery);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={`${CATEGORY_LABELS[event.category]}事件`}
      data-testid="system-event-card"
      data-event-id={event.id}
      data-focused={focused ? "true" : undefined}
      className="rounded-container border border-border bg-card/60 p-3 outline-none focus-visible:outline-2 focus-visible:outline-ring"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-xs font-semibold">{CATEGORY_LABELS[event.category]}</h4>
        <span
          data-testid="system-event-status"
          className="rounded-[3px] border border-border px-1 text-[10px] text-muted-foreground"
        >
          {EVENT_STATUS_LABELS[event.status]}
        </span>
        <span
          data-testid="system-event-handoff"
          className="text-[10px] text-muted-foreground"
        >
          {delivery.label}
        </span>
        <time
          className="ml-auto text-[10px] text-muted-foreground"
          dateTime={event.lastSeenAt}
        >
          {chatTimeLabel(event.lastSeenAt)}
        </time>
      </div>
      <p className="mt-2 text-xs leading-5">{event.summary}</p>
      <p className="mt-1 text-[11px] leading-5 text-muted-foreground">影响：{event.impact}</p>
      <details
        data-event-details
        open={open}
        onToggle={(toggleEvent) => setOpen(toggleEvent.currentTarget.open)}
        className="mt-2 text-[11px] text-muted-foreground"
      >
        <summary className="w-fit cursor-pointer text-xs text-foreground">事件详情</summary>
        <dl className="mt-2 grid gap-x-3 gap-y-1 text-[11px] leading-5 sm:grid-cols-[6rem_minmax(0,1fr)]">
          <dt>事实状态</dt>
          <dd>{EVENT_STATUS_LABELS[event.status]}</dd>
          <dt>投递状态</dt>
          <dd>
            {delivery.label} · {delivery.result}
          </dd>
          {event.delivery && (
            <>
              <dt>尝试次数</dt>
              <dd>{event.delivery.attempts}</dd>
              <dt>下次重试</dt>
              <dd>{formatDeliveryTime(event.delivery.nextAttemptAt)}</dd>
              <dt>最近唤醒</dt>
              <dd>
                {WAKE_REASON_LABELS[event.delivery.reason] ?? event.delivery.reason}
              </dd>
              {event.delivery.lastError && (
                <>
                  <dt>最近错误</dt>
                  <dd>{errorLabel(event.delivery.lastError)}</dd>
                </>
              )}
            </>
          )}
          <dt>首次发现</dt>
          <dd>{formatDeliveryTime(event.firstSeenAt)}</dd>
          <dt>最近更新</dt>
          <dd>{formatDeliveryTime(event.updatedAt)}</dd>
          {event.resolvedAt && (
            <>
              <dt>恢复时间</dt>
              <dd>{formatDeliveryTime(event.resolvedAt)}</dd>
            </>
          )}
        </dl>
        {Object.keys(event.detail).length > 0 && (
          <pre className="mt-2 overflow-x-auto rounded-control bg-muted p-2 text-[10px] leading-4 whitespace-pre-wrap break-words">
            {JSON.stringify(event.detail, null, 2)}
          </pre>
        )}
        {event.status === "resolved" && (
          <p className="mt-2 text-[11px]">
            <Link
              to="/projects/$projectId/inbox"
              params={{ projectId: event.projectId }}
              className="underline underline-offset-2"
            >
              查看 Inbox 答复请求
            </Link>
          </p>
        )}
      </details>
    </section>
  );
}

/** 系统事件页头部：每条事件一个卡片，详情按需展开，只有 URL 指向的事件默认打开。 */
export function SystemEventPanel({
  events,
  focusEventId,
}: {
  events: SystemEvent[];
  focusEventId?: string;
}) {
  if (events.length === 0) return null;
  return (
    <div data-testid="system-event-list" className="mb-4 space-y-2">
      {events.map((event) => (
        <SystemEventCard
          key={event.id}
          event={event}
          focused={focusEventId === event.id}
        />
      ))}
    </div>
  );
}

function deliveryState(
  delivery: CollabSummaryDelivery,
): { label: string; result: string } {
  if (delivery.status === "recorded")
    return { label: "仅记录", result: "仅写入共享消息，未请求唤醒目标。" };
  if (delivery.status === "queued")
    return delivery.lastError
      ? {
          label: "唤醒失败",
          result: `消息已写入，唤醒 ${delivery.targetName ?? "目标"} 失败：${errorLabel(delivery.lastError)}。已排队等待重试。`,
        }
      : {
          label: "已排队",
          result: `唤醒已排队，等待 ${delivery.targetName ?? "目标"} 接手。`,
        };
  if (delivery.status === "waiting_lead")
    return {
      label: "等待 Lead",
      result: delivery.lastError === "project_lead_missing"
        ? "等待项目首位 Agent 成为 Project Lead 后继续。"
        : "等待目标 Lead 接手。",
    };
  if (delivery.status === "invalid")
    return {
      label: "未投递",
      result: `消息已写入，但无法投递${delivery.lastError ? `：${errorLabel(delivery.lastError)}` : "。"}`,
    };
  if (delivery.status === "cancelled")
    return { label: "已取消", result: "投递已取消。" };
  if (delivery.runStatus === "running")
    return { label: "运行中", result: `${delivery.targetName ?? "目标 Lead"} 已开始本轮。` };
  if (delivery.runStatus === "queued")
    return { label: "已排队运行", result: `${delivery.targetName ?? "目标 Lead"} 的 run 已排队。` };
  if (delivery.runStatus === "failed" || delivery.runStatus === "interrupted" || delivery.runStatus === "canceled") {
    return {
      label: "运行未完成",
      result: `消息已写入。${delivery.runError ? `运行失败：${delivery.runError}` : `run 状态：${delivery.runStatus}`}`,
    };
  }
  if (delivery.runStatus === "completed")
    return { label: "已送达", result: `${delivery.targetName ?? "目标 Lead"} 已收到消息并完成本轮。` };
  return { label: "已送达", result: "消息已写入并交给目标。" };
}

function messageSenderLabel(
  message: Message | undefined,
  senderNames: ReadonlyMap<string, string> | undefined,
): string {
  if (!message) return "消息";
  if (message.senderKind === "human") return senderNames?.get(senderKey("human", message.senderId)) ?? "Human";
  if (message.senderKind === "agent")
    return senderNames?.get(senderKey("agent", message.senderId)) ?? "Agent";
  if (message.senderKind === "system_event") return "系统";
  if (message.senderKind === "assistant_work") return "Human 已确认的工作提案";
  if (message.senderKind === "assistant_event") return "Assistant 通知";
  return "消息";
}

/** 普通协作的共享记录与分端投递状态：只显示服务端投影，不推测 run 状态。 */
export function CollabDeliveryDetails({
  summary,
  messages,
  senderNames,
}: {
  summary: CollabSummary;
  messages: readonly Message[];
  senderNames?: ReadonlyMap<string, string>;
}) {
  const byMessage = new Map(messages.map((message) => [message.id, message]));
  const deliveries = summary.deliveries;
  return (
    <details data-run-details data-testid="collab-delivery-details" className="mt-4 rounded-container border border-border bg-card/50 p-3 text-xs">
      <summary className="w-fit cursor-pointer font-medium">投递与运行</summary>
      {deliveries.length === 0 ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          这份协作还没有记录到投递状态。
        </p>
      ) : (
        <ul className="mt-2 space-y-3">
          {deliveries.map((delivery) => {
            const message = byMessage.get(delivery.messageId);
            const state = deliveryState(delivery);
            return (
              <li
                key={`${delivery.messageId}:${delivery.targetSide}`}
                data-testid="collab-delivery-row"
                data-status={delivery.status}
                className="space-y-1 border-t border-border pt-2 first:border-t-0 first:pt-0"
              >
                <p className="text-[11px] font-medium">
                  {messageSenderLabel(message, senderNames)} · 已写入消息
                </p>
                <p className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span
                    data-testid="collab-delivery-status"
                    className="rounded-[3px] border border-border px-1 text-[10px] text-muted-foreground"
                  >
                    {state.label}
                  </span>
                  <span className="text-muted-foreground">
                    目标：{delivery.targetName ?? "未知"} · {state.result}
                  </span>
                </p>
                <p className="text-[10px] text-muted-foreground">
                  尝试 {delivery.attempts} 次 · 更新 {formatDeliveryTime(delivery.updatedAt)}
                  {delivery.nextAttemptAt ? ` · 下次重试 ${formatDeliveryTime(delivery.nextAttemptAt)}` : ""}
                </p>
                {delivery.lastError && (
                  <p className="text-[10px] text-muted-foreground">
                    最近错误：{errorLabel(delivery.lastError)}
                  </p>
                )}
                {delivery.runId && (
                  <p className="text-[10px] text-muted-foreground">
                    运行：<code className="font-mono">{delivery.runId}</code>
                    {delivery.runStatus ? ` · ${delivery.runStatus}` : ""}
                    {delivery.runError ? ` · ${delivery.runError}` : ""}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
