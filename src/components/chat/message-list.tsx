import { memo, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ContextMenu } from "@base-ui/react/context-menu";
import type { AgentProfile, AgentResult } from "../../contracts/agent";
import type { ChatRunActivity } from "../../contracts/agent-run";
import type { AutomationSource } from "../../contracts/automation";
import type { Attachment } from "../../contracts/attachment";
import type { MentionSpan, Message, MessageAttachmentSpan } from "../../contracts/chat";
import type { InfoHubRunSummary } from "../../contracts/info-hub";
import { ChatAvatar } from "./chat-avatar";
import { clockLabel } from "./format";
import { sourceRunIdForMessage, type WorkingRunView } from "./chat-run-display";
import { RunActivityGroup } from "./run-activity";
import { RUN_STATUS_LABELS } from "./run-status";
import { senderKey } from "./chat-session-display";
import { LEASE_TIMEOUT_SENDER_NAME, isLeaseTimeoutSender } from "./lease-timeout-message";
import { MessageMarkdown } from "./message-markdown";
import type { MessageSkillSpan } from "../../contracts/skill";
import { runAttentionSenderLabel } from "../../contracts/run-attention";
import { RunAttentionNotice } from "./run-attention";
import { rememberCrewReturn } from "./crew-return-anchor";
import {
  approvalKindLabel,
  approvalKindTone,
  approvalStatusLabel,
} from "../approvals/approval-format";

const GROUPING_WINDOW_MS = 5 * 60 * 1000;
const EMPTY_LINKS: readonly InfoHubRunSummary[] = [];
const EMPTY_WORKING_RUNS: readonly WorkingRunView[] = [];

function cnPill(className: string) {
  return `inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${className}`;
}

type MessageRunFacts = Map<string, readonly InfoHubRunSummary[]>;

/**
 * 消息按领域服务给定的时间与 rowid 升序渲染。连续的同发送者表头在 5 分钟内归并，
 * 但每条消息仍单独保留 body、发送者与 run 关联；群聊绝不把某个 profile 应用到整列。
 */
export function MessageList({
  messages,
  profile,
  humanName,
  senderNames,
  knownSenders,
  runFacts,
  runActivityByMessage,
  workingRunsByOrigin,
  onOpenReplyStream,
  breaks = [],
  automationRuleLink,
  projectId,
  onStartThread,
}: {
  messages: Message[];
  projectId: string;
  onStartThread?: (message: Message) => void;
  /** DM 的既有身份快照；群聊逐条按 senderId 查 senderNames。 */
  profile: AgentResult<AgentProfile> | null;
  /** 当前登录者的名称来自已有会话；缺失时退回「你」。 */
  humanName: string;
  senderNames?: ReadonlyMap<string, string>;
  /** 成员查询成功时的已知发送者集合；缺失时不把未解析者误判为历史。 */
  knownSenders?: ReadonlySet<string>;
  /** 由 assistantMessageId 精确匹配的 run，不按时间或发送者猜测归属。 */
  runFacts?: MessageRunFacts;
  /** 已结束 run 的完整工作记录：键是产出它的 assistant 消息 id。 */
  runActivityByMessage?: ReadonlyMap<string, ChatRunActivity>;
  /** 工作侧交办 run：键是来源 chat-side run id，按 runId 挂到来源回复底部。 */
  workingRunsByOrigin?: ReadonlyMap<string, readonly WorkingRunView[]>;
  /** 打开工作侧独立回复流全文弹窗；runId 区分每个交办。 */
  onOpenReplyStream?: (runId: string, text: string, trigger: HTMLButtonElement) => void;
  /** 每页首条消息在全量列表里的下标；缺省时整段当成一页。 */
  breaks?: readonly number[];
  /** 自动化消息指向其来源规则的入口；容器提供可导航元素，缺省时不渲染。 */
  automationRuleLink?: (source: AutomationSource) => ReactNode;
}) {
  if (messages.length === 0)
    return (
      <p data-testid="messages-empty" className="text-xs leading-6 text-muted-foreground">
        还没有消息。发送第一条，开始协作。
      </p>
    );

  const agent = profile && profile.ok ? profile.data : null;
  const dmAgentName = agent?.name ?? "Agent";

  const renderItem = (message: Message, index: number) => {
    if (message.senderKind === "delegation_event") {
      return <DelegationMessageItem key={message.id} message={message} projectId={projectId} />;
    }
    const human = message.senderKind === "human";
    const source =
      message.senderKind === "automation" ||
      message.senderKind === "assistant_event" ||
      message.senderKind === "assistant_work";
    const attentionName =
      message.senderKind === "agent" ? runAttentionSenderLabel(message.senderId) : null;
    const systemNotice =
      message.senderKind === "system_event" ||
      Boolean(attentionName) ||
      isLeaseTimeoutSender(message.senderKind, message.senderId);
    const agentMessage = message.senderKind === "agent";
    const key =
      message.senderKind === "automation"
        ? `automation:${message.senderId}`
        : message.senderKind === "system_event"
          ? `${message.senderKind}:${message.senderId}`
          : message.senderKind === "assistant_event" || message.senderKind === "assistant_work"
            ? `${message.senderKind}:${message.senderId}`
            : senderKey(message.senderKind, message.senderId);
    const explicitName =
      message.senderKind === "system_event"
        ? "系统"
        : systemNotice
          ? (attentionName ?? LEASE_TIMEOUT_SENDER_NAME)
          : message.senderKind === "automation"
            ? message.automationSource.kind === "project_cron"
              ? "Project cron"
              : "Project webhook"
            : message.senderKind === "assistant_event"
              ? "Assistant 通知"
              : message.senderKind === "assistant_work"
                ? "Human 已确认的工作提案"
                : senderNames?.get(key);
    const name =
      explicitName ?? (human ? humanName || "你" : dmAgentName) ?? (human ? "Human" : "Agent");
    const previous = messages[index - 1];
    const grouped =
      previous &&
      previous.senderKind === message.senderKind &&
      previous.senderId === message.senderId &&
      new Date(message.createdAt).getTime() - new Date(previous.createdAt).getTime() <=
        GROUPING_WINDOW_MS;
    const historical = !source && !systemNotice && knownSenders ? !knownSenders.has(key) : false;
    const links = runFacts?.get(message.id) ?? EMPTY_LINKS;
    const activityRecord = runActivityByMessage?.get(message.id);
    const sourceRunId = sourceRunIdForMessage(activityRecord, links);
    const workingRuns =
      agentMessage && sourceRunId
        ? (workingRunsByOrigin?.get(sourceRunId) ?? EMPTY_WORKING_RUNS)
        : EMPTY_WORKING_RUNS;
    return (
      <MessageItem
        key={message.id}
        message={message}
        projectId={projectId}
        human={human}
        name={name}
        systemNotice={systemNotice}
        source={source}
        historical={historical}
        grouped={Boolean(grouped)}
        links={links}
        activityRecord={activityRecord}
        workingRuns={workingRuns}
        onOpenReplyStream={onOpenReplyStream}
        onStartThread={onStartThread}
        automationRuleLink={automationRuleLink}
      />
    );
  };

  // 页是渲染、锚点与卸载的单位；窗口只留离视口几页以内的内容，条目数因此有上限。
  // 分组判定用全量列表的 index，所以跨页边界也不会把同一个人的连续发言拆成两段表头。
  const spans = (breaks.length > 0 ? breaks : [0]).map(
    (start, index, all) => [start, all[index + 1] ?? messages.length] as const,
  );
  return (
    <div data-testid="message-list">
      {spans.map(([start, end], pageIndex) => (
        <div key={messages[start]?.id ?? pageIndex} data-message-page={pageIndex}>
          <ol className="space-y-1">
            {messages
              .slice(start, end)
              .map((message, offset) => renderItem(message, start + offset))}
          </ol>
        </div>
      ))}
    </div>
  );
}

const DelegationMessageItem = memo(function DelegationMessageItem({
  message,
  projectId,
}: {
  message: Extract<Message, { senderKind: "delegation_event" }>;
  projectId: string;
}) {
  const delegation = message.delegation;
  const tone =
    delegation.status === "completed"
      ? "text-status-success"
      : delegation.status === "failed"
        ? "text-status-failed"
        : "text-status-warning";
  const label =
    delegation.status === "completed"
      ? "已完成"
      : delegation.status === "failed"
        ? "失败"
        : delegation.status === "canceled"
          ? "已取消"
          : delegation.status;
  return (
    <li data-testid="delegation-message" className="pt-4">
      <Link
        to="/projects/$projectId/chats/$chatId"
        params={{ projectId, chatId: delegation.childChatId }}
        search={{ info: undefined }}
        data-testid="delegation-message-open"
        onClick={() => rememberCrewReturn(message.chatId)}
        className="block rounded-lg border border-border bg-card px-3.5 py-3 hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex items-center gap-2 text-[10px]">
          <span className="text-muted-foreground">委派</span>
          <span className={tone}>{label}</span>
          <span className="ml-auto text-muted-foreground">{clockLabel(message.createdAt)}</span>
        </div>
        <p className="mt-1 text-xs font-medium break-words">{delegation.title}</p>
        <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">
          执行者 {delegation.workerProfileName}
          {delegation.summary ? ` · ${delegation.summary}` : ""}
        </p>
      </Link>
    </li>
  );
});

type MessageItemProps = {
  message: Message;
  projectId: string;
  human: boolean;
  name: string;
  systemNotice: boolean;
  source: boolean;
  historical: boolean;
  grouped: boolean;
  links: readonly InfoHubRunSummary[];
  activityRecord?: ChatRunActivity;
  workingRuns: readonly WorkingRunView[];
  onOpenReplyStream?: (runId: string, text: string, trigger: HTMLButtonElement) => void;
  onStartThread?: (message: Message) => void;
  automationRuleLink?: (source: AutomationSource) => ReactNode;
};

function sameRunLinks(
  left: readonly InfoHubRunSummary[],
  right: readonly InfoHubRunSummary[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a === b) continue;
    if (a.runId !== b.runId || a.status !== b.status) return false;
  }
  return true;
}

function messageItemPropsEqual(previous: MessageItemProps, next: MessageItemProps): boolean {
  return (
    previous.message === next.message &&
    previous.projectId === next.projectId &&
    previous.human === next.human &&
    previous.name === next.name &&
    previous.systemNotice === next.systemNotice &&
    previous.source === next.source &&
    previous.historical === next.historical &&
    previous.grouped === next.grouped &&
    previous.activityRecord === next.activityRecord &&
    previous.workingRuns === next.workingRuns &&
    sameRunLinks(previous.links, next.links) &&
    previous.onOpenReplyStream === next.onOpenReplyStream &&
    previous.onStartThread === next.onStartThread &&
    previous.automationRuleLink === next.automationRuleLink
  );
}

const MessageItem = memo(function MessageItem({
  message,
  projectId,
  human,
  name,
  systemNotice,
  source,
  historical,
  grouped,
  links,
  activityRecord,
  workingRuns,
  onOpenReplyStream,
  onStartThread,
  automationRuleLink,
}: MessageItemProps) {
  const agentMessage = message.senderKind === "agent";
  const activity = activityRecord?.activity;
  return (
    <li
      data-testid="message-item"
      data-message-id={message.id}
      data-approval-card-id={message.approvalCard?.id}
      data-sender-kind={message.senderKind}
      data-sender-id={message.senderId}
      className={
        grouped
          ? "grid grid-cols-[30px_minmax(0,1fr)] gap-x-3 pt-1"
          : "grid grid-cols-[30px_minmax(0,1fr)] gap-x-3 pt-5"
      }
    >
      {grouped ? <span aria-hidden="true" /> : <ChatAvatar name={name} human={human} />}
      <div className="min-w-0">
        {!grouped && (
          <p className="mb-1.75 flex flex-wrap items-center gap-2">
            <strong data-testid="message-sender" className="text-xs font-semibold">
              {name}
            </strong>
            {/* 系统通知与自动化来源需要身份标识；Human/Agent 的名字已经说明身份，不再重复挂标签。 */}
            {(systemNotice || source) && (
              <span
                data-testid="message-kind"
                className="rounded-[3px] border border-border px-1 text-[9px] text-muted-foreground"
              >
                {systemNotice ? "System" : "Source"}
              </span>
            )}
            {message.senderKind === "automation" && automationRuleLink?.(message.automationSource)}
            {historical && (
              <span
                data-testid="message-history-badge"
                className="rounded-[3px] border border-dashed border-input px-1 text-[9px] text-muted-foreground"
              >
                已移出 · 历史发送者
              </span>
            )}
            <time
              data-testid="message-created-at"
              dateTime={message.createdAt}
              className="text-[10px] text-muted-foreground"
            >
              {clockLabel(message.createdAt)}
            </time>
          </p>
        )}
        {message.senderKind === "assistant_event" && (
          <a
            className="mb-2 block text-xs underline"
            data-testid="assistant-run-link"
            href={`/projects/${message.nativeSource.projectId}/chats/${message.nativeSource.chatId}${message.nativeSource.runId ? `?run=${message.nativeSource.runId}#selected-run-${message.nativeSource.runId}` : "?info=1"}`}
          >
            {message.nativeSource.runId ? "查看工作结果" : "查看工作对话"}
          </a>
        )}
        <MessageBubble
          message={message}
          human={human}
          body={
            message.senderKind === "assistant_event"
              ? (message.nativeSource.summary ?? message.body)
              : message.body
          }
          onStartThread={onStartThread}
        />
        {message.approvalCard && (
          <Link
            to="/projects/$projectId/inbox/$cardId"
            params={{ projectId, cardId: message.approvalCard.id }}
            data-testid="approval-message-link"
            data-card-id={message.approvalCard.id}
            className="mt-2 flex max-w-[460px] items-center gap-2 rounded-control border border-border bg-popover px-3 py-2 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className={cnPill(approvalKindTone(message.approvalCard.kind))}>
              {approvalKindLabel[message.approvalCard.kind]}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium">
                {message.approvalCard.title}
              </span>
              <span className="block text-[10px] text-muted-foreground">
                {message.approvalCard.status === "canceled"
                  ? "已取消"
                  : message.approvalCard.status === "timed_out"
                    ? "已超时"
                    : message.approvalCard.status === "interrupted"
                      ? "已打断"
                      : message.approvalCard.status === "archived"
                        ? "已归档"
                        : approvalStatusLabel(message.approvalCard)}
              </span>
            </span>
            <span className="shrink-0 text-[10px] font-medium text-primary">打开条目 ↗</span>
          </Link>
        )}
        {message.senderKind === "assistant_event" && message.nativeSource.summary && (
          <details className="mt-2 text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer">查看通知详情</summary>
            <p className="mt-2 whitespace-pre-wrap break-words">{message.body}</p>
          </details>
        )}
        {!human && !systemNotice && !source && (links.length > 0 || activityRecord) && (
          <p data-testid="message-run-links" className="mt-1 text-[10px] text-muted-foreground">
            {links.length > 0
              ? links.map((run) => (
                  <span
                    id={`run-${run.runId}`}
                    key={run.runId}
                    className="mr-2 inline-flex items-center gap-1"
                  >
                    <span className="font-mono">{run.runId}</span>
                    <span>{RUN_STATUS_LABELS[run.status] ?? run.status}</span>
                  </span>
                ))
              : activityRecord && (
                  <span key={activityRecord.runId} className="mr-2 inline-flex items-center gap-1">
                    <span className="font-mono">{activityRecord.runId}</span>
                    <span>{RUN_STATUS_LABELS[activityRecord.status] ?? activityRecord.status}</span>
                  </span>
                )}
          </p>
        )}
        {activityRecord && (
          <RunAttentionNotice attention={activityRecord.attention} status={activityRecord.status} />
        )}
        {agentMessage && activity && (
          <div data-testid="message-run-activity" className="mt-2">
            <RunActivityGroup
              activity={activity}
              status={activityRecord?.status}
              runId={activityRecord?.runId}
              side={activityRecord?.side}
              onOpenReplyStream={
                onOpenReplyStream &&
                activityRecord &&
                ((text, trigger) => onOpenReplyStream(activityRecord.runId, text, trigger))
              }
            />
          </div>
        )}
        {workingRuns.map((work) => (
          <div
            key={work.runId}
            data-testid="working-run"
            data-run-id={work.runId}
            data-origin-run-id={work.originRunId}
            className="mt-2"
          >
            <RunActivityGroup
              activity={work.activity}
              status={work.status}
              runId={work.runId}
              side="working"
              replyFromTop
              onOpenReplyStream={
                onOpenReplyStream &&
                ((text, trigger) => onOpenReplyStream(work.runId, text, trigger))
              }
            />
          </div>
        ))}
      </div>
    </li>
  );
}, messageItemPropsEqual);

function MessageBody({
  body,
  mentions,
  skills,
  attachments,
  attachmentSpans,
}: {
  body: string;
  mentions: readonly MentionSpan[];
  skills: readonly MessageSkillSpan[];
  attachments: readonly Attachment[];
  attachmentSpans: readonly MessageAttachmentSpan[];
}) {
  return (
    <MessageMarkdown
      body={body}
      mentions={mentions}
      skills={skills}
      attachments={attachments}
      attachmentSpans={attachmentSpans}
    />
  );
}

const MessageBubble = memo(function MessageBubble({
  message,
  human,
  body,
  onStartThread,
}: {
  message: Message;
  human: boolean;
  body: string;
  onStartThread?: (message: Message) => void;
}) {
  const className = human
    ? "rounded-b-lg rounded-tr-lg bg-muted px-3.5 py-2.75 text-sm break-words"
    : "text-sm break-words";
  const content = (
    <MessageBody
      body={body}
      mentions={message.mentions}
      skills={message.skills}
      attachments={message.attachments}
      attachmentSpans={message.attachmentSpans}
    />
  );
  if (!onStartThread)
    return (
      <div data-testid="message-body" className={className}>
        {content}
      </div>
    );
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger data-testid="message-body" className={className}>
        {content}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="z-50">
          <ContextMenu.Popup
            data-testid="message-context-menu"
            className="min-w-32 rounded-container border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none"
          >
            <ContextMenu.Item
              data-testid="message-start-thread"
              onClick={() => onStartThread(message)}
              className="flex min-h-8 cursor-default items-center rounded-control px-2.5 text-xs outline-none select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[highlighted]:bg-hover max-desktop:min-h-11"
            >
              开启话题
            </ContextMenu.Item>
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});
