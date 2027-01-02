import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { AgentProfile, AgentResult } from "../../contracts/agent";
import type { AgentRunResult, ChatRunActivity, ChatRunState } from "../../contracts/agent-run";
import type { AutomationSource } from "../../contracts/automation";
import type { ChatSession, ChatResult, Message, MessageWindow } from "../../contracts/chat";
import type { ChatInfoView } from "../../contracts/info-hub";
import type { CollabSummary, SystemEvent } from "../../contracts/collab";
import type { AppResult } from "../../contracts/result";
import type { FieldErrors } from "../../contracts/project";
import { isOffline } from "../../lib/connectivity";
import type { AppError } from "../../contracts/result";
import { abortAgentRunFn } from "../../server/functions/agent-run";
import {
  clearChatTitleFn,
  createThreadFn,
  sendMessageFn,
  updateChatTitleFn,
} from "../../server/functions/chat";
import { ChatCommandNotice } from "./chat-command-menu";
import { useChatCommand } from "./chat-command-context";
import { ChatThread } from "./chat-thread";
import { conversationRunSide, sideRunState, workingRunsByOrigin } from "./chat-run-display";
import type { ComposerAttachment } from "./attachment-bar";
import { AssistantPanelProvider, AssistantPendingBar, AssistantWatchMenu } from "./assistant-panel";
import type { ChatHistory } from "./chat-thread";
import type { ComposerEditorHandle } from "./composer-editor";
import { useChatWindow } from "./use-chat-window";
import type { ChatLiveFacts } from "./use-chat-live";
import type { MentionMember } from "./mention-picker";
import { ChatTitleEditor } from "./chat-title-editor";
import { CollabDeliveryDetails, SystemEventPanel } from "./collab-details";
import { ResultError } from "../project/result-error";
import { useChatDraft } from "./chat-drafts";
import { useChatUnread } from "./chat-notifications";
import {
  chatParentLink,
  sessionDisplayTitle,
  sessionSenderNames,
  sessionSubtitle,
  senderKey,
} from "./chat-session-display";

/**
 * Chat 中栏的容器：只负责服务调用与请求状态，呈现全部交给 ChatThread。
 * 成功后交给路由重新取数，不在本地插入消息或伪造运行状态。
 */
const RULE_LINK_CLASS =
  "text-[10px] text-foreground underline decoration-input underline-offset-3 hover:decoration-foreground";
export function ChatPane({
  projectId,
  session,
  profile,
  humanName,
  page,
  live,
  info,
  runState,
  runActivities,
  skills,
  inspectorOpen,
  onToggleInspector,
  filesOpen = false,
  onToggleFiles,
  onChanged,
  anchorMessageId,
  collabSummary,
  systemEvents,
  focusEventId,
  returnFrom,
  inboxCardId,
}: {
  projectId: string;
  session: ChatSession;
  profile: AgentResult<AgentProfile> | null;
  humanName: string;
  /** 首屏那一页消息；窗口在这里起手，翻页与卸载都在这个容器里。 */
  page: ChatResult<MessageWindow>;
  /** tick 读到的最新事实；消息用它先接上，不必等整树重读。 */
  live: ChatLiveFacts | null;
  info: ChatResult<ChatInfoView>;
  runState: AgentRunResult<ChatRunState>;
  /** 已结束 run 的工作记录：按产出消息归属，在消息底部回看。 */
  runActivities: AgentRunResult<ChatRunActivity[]>;
  skills: import("../../contracts/skill").ChatSkillChoices;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  filesOpen?: boolean;
  onToggleFiles?: () => void;
  onChanged: () => void;
  anchorMessageId?: string;
  collabSummary?: AppResult<CollabSummary>;
  systemEvents?: AppResult<SystemEvent[]>;
  focusEventId?: string;
  /** 从哪个入口 Chat 打开当前协作，返回链接据此回到来源。 */
  returnFrom?: string;
  /** 从 Inbox 审批条目打开系统事件时，返回该条目。 */
  inboxCardId?: string;
}) {
  const chat = session.chat;
  const parentLink = chatParentLink(chat);
  const navigate = useNavigate();
  const room = useChatWindow({ chatId: chat.id, page, live });
  const chatCommand = useChatCommand();
  const commandBlocked = Boolean(chatCommand?.waiting);
  const unread = useChatUnread();
  // 分页窗口只改"渲染哪些消息"，错误仍按 loader 的结果原样呈现。
  const messages = useMemo<ChatResult<Message[]>>(
    () => (page.ok ? { ...page, data: room.messages } : page),
    [page, room.messages],
  );
  const history = useMemo<ChatHistory>(
    () => ({
      breaks: room.breaks,
      hasOlder: room.hasOlder,
      loadingOlder: room.loadingOlder,
      hasNewer: room.hasNewer,
      loadingNewer: room.loadingNewer,
      aboveShift: room.aboveShift,
      onLoadOlder: room.loadOlder,
      onLoadOlderForRestore: room.loadOlderForRestore,
      onEndRestore: room.endRestore,
      onLoadNewer: room.loadNewer,
      onResetToLatest: room.resetToLatest,
      resetError: room.resetError,
      loadError: room.loadError,
      bodies: room.bodies,
      reportAnchor: room.reportAnchor,
    }),
    [
      room.breaks,
      room.hasOlder,
      room.loadingOlder,
      room.hasNewer,
      room.loadingNewer,
      room.aboveShift,
      room.loadOlder,
      room.loadOlderForRestore,
      room.endRestore,
      room.loadNewer,
      room.resetToLatest,
      room.resetError,
      room.loadError,
      room.bodies,
      room.reportAnchor,
    ],
  );
  const [draft, setDraft] = useChatDraft(chat.id);
  const [sendPending, setSendPending] = useState(false);
  const [sendError, setSendError] = useState<AppError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [stopError, setStopError] = useState<AppError | null>(null);
  const input = useRef<ComposerEditorHandle>(null);
  // 导航离开这条 Chat 后，旧请求的结果不能再写回任何状态或触发刷新。
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const displayTitle = sessionDisplayTitle(session, info.ok ? info.data : undefined);
  const senderNames = useMemo(
    () => sessionSenderNames(session, info.ok ? info.data : undefined, humanName),
    [session, info, humanName],
  );
  const knownSenders = useMemo(() => {
    if (!info.ok) return undefined;
    return new Set(
      info.data.members.map((member) => senderKey(member.memberKind, member.memberId)),
    );
  }, [info]);
  // @ 候选就是成员视图里的展示名；正文只插名字，所以这里不再带 memberKind。
  // 只列 Agent：点名只对 Agent 有唤醒语义，把人自己列进去只是一行点了没反应的空选项。
  const mentionMembers = useMemo<MentionMember[]>(() => {
    if (!info.ok) return [];
    return info.data.members
      .filter((member) => member.memberKind === "agent")
      .map((member) => ({
        memberId: member.memberId,
        name: member.displayName,
      }));
  }, [info]);
  const runFacts = useMemo(() => {
    const map = new Map<string, import("../../contracts/info-hub").InfoHubRunSummary[]>();
    if (!info.ok) return map;
    for (const run of [...info.data.runs.active, ...info.data.runs.recent]) {
      if (!run.assistantMessageId) continue;
      const list = map.get(run.assistantMessageId) ?? [];
      list.push(run);
      map.set(run.assistantMessageId, list);
    }
    return map;
  }, [info]);
  // 只按 assistantMessageId 精确挂载：记录属于哪条回复由数据库的外键决定，不按时间推断。
  const runActivityByMessage = useMemo(() => {
    const map = new Map<string, ChatRunActivity>();
    if (!runActivities.ok) return map;
    for (const record of runActivities.data) {
      if (!record.assistantMessageId) continue;
      map.set(record.assistantMessageId, record);
    }
    return map;
  }, [runActivities]);
  // 回复流弹窗按 runId 找全部已结束记录，包含没有最终消息的小助理工作侧记录。
  const settledRunsByRun = useMemo(() => {
    const map = new Map<string, ChatRunActivity>();
    if (!runActivities.ok) return map;
    for (const record of runActivities.data) map.set(record.runId, record);
    return map;
  }, [runActivities]);
  // 工作侧交办记录按来源 chat-side runId 分组，挂在来源回复底部逐段展示。
  const workingRunGroups = useMemo(
    () =>
      workingRunsByOrigin(
        runState.ok ? runState.data : null,
        runActivities.ok ? runActivities.data : [],
      ),
    [runState, runActivities],
  );
  const conversationSide = conversationRunSide(profile, session.kind);
  // 读取失败不能折叠成“没有记录”：消息照常展示，但明确告知历史记录未加载。
  const runActivitiesError = runActivities.ok ? undefined : runActivities.error.message;

  const agentName =
    senderNames.get(
      senderKey("agent", session.kind === "dm" ? session.instance.agentProfileId : ""),
    ) ?? displayTitle;
  const runAgentNames = useMemo(() => {
    const names = new Map<string, string>();
    if (session.kind === "dm") {
      names.set(session.instance.id, agentName);
    } else {
      for (const instance of session.instances) {
        names.set(instance.instanceId, instance.profileName);
      }
    }
    return names;
  }, [session, agentName]);

  async function send() {
    if (sendPending || commandBlocked) return;
    if (isOffline()) return;
    // 发送不用独立提示条：进行中是按钮的「发送中」，成功是消息出现在列表里、草稿被清空，
    // 服务端拒绝由 composer 的错误行承担。
    setSendPending(true);
    setSendError(null);
    setFieldErrors({});
    try {
      const result = await sendMessageFn({ data: { chatId: chat.id, body: draft } });
      if (!alive.current) return;
      if (!result.ok) {
        setSendError(result.error);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      setDraft("");
      onChanged();
    } catch {
      // 结果未确认时保持沉默：草稿未清空、列表里没有这条消息，人类重发即可。
    } finally {
      if (alive.current) setSendPending(false);
    }
  }

  /**
   * 有附件时的投递：同一个 multipart 里带正文与文件，POST 到附件路由。
   * 响应仍是 ChatResult<Message>，走与 send() 相同的错误与成功路径；
   * 只有真的进了消息窗口才回 true（composer 据此清空草稿与附件）。
   */
  async function sendWithAttachments(
    body: string,
    attachments: readonly ComposerAttachment[],
  ): Promise<boolean> {
    if (sendPending || commandBlocked) return false;
    if (isOffline()) return false;
    setSendPending(true);
    setSendError(null);
    setFieldErrors({});
    try {
      const form = new FormData();
      form.set("chatId", chat.id);
      form.set("body", body);
      for (const attachment of attachments) {
        form.append("localIds", attachment.localId);
        form.append("files", attachment.file, attachment.file.name);
      }
      const response = await fetch("/api/attachments", {
        method: "POST",
        body: form,
        credentials: "same-origin",
      });
      const result = (await response.json()) as ChatResult<Message>;
      if (!alive.current) return false;
      if (!result.ok) {
        setSendError(result.error);
        setFieldErrors(result.fieldErrors ?? {});
        return false;
      }
      setDraft("");
      onChanged();
      return true;
    } catch {
      // 结果未确认时保持沉默：草稿与附件都留着，人类重发即可。
      return false;
    } finally {
      if (alive.current) setSendPending(false);
    }
  }

  async function stop(runId?: string) {
    const targetId =
      runId ??
      (runState.ok
        ? (sideRunState(runState.data, conversationSide).latest?.id ?? undefined)
        : undefined);
    if (!targetId || stoppingRunId) return;
    if (isOffline()) return;
    setStoppingRunId(targetId);
    setStopError(null);
    try {
      const result = await abortAgentRunFn({ data: { runId: targetId } });
      if (!alive.current) return;
      if (!result.ok) {
        setStopError(result.error);
        return;
      }
      onChanged();
    } catch {
      // 结果未确认时保持沉默，run 状态会由下一次读取显示实际结果。
    } finally {
      if (alive.current) setStoppingRunId(null);
    }
  }

  const assistantActive = Boolean(
    chat.kind === "dm" && profile?.ok && profile.data.chatSideEnabled,
  );
  const startThread = useCallback(
    (message?: Message) => {
      void (async () => {
        const result = await createThreadFn({
          data: message
            ? { parentChatId: chat.id, anchorMessageId: message.id }
            : { parentChatId: chat.id },
        });
        if (result.ok) {
          void navigate({
            to: "/projects/$projectId/chats/$chatId",
            params: { projectId, chatId: result.data.chat.id },
            search: { info: undefined },
          });
        }
      })();
    },
    [chat.id, navigate, projectId],
  );

  const automationRuleLink = useCallback(
    (source: AutomationSource) =>
      source.kind === "project_cron" ? (
        <Link
          to="/projects/$projectId/settings/cron/$ruleId"
          params={{ projectId, ruleId: source.ruleId }}
          search={{ chat: chat.id }}
          data-testid="message-rule-link"
          className={RULE_LINK_CLASS}
        >
          查看规则
        </Link>
      ) : (
        <Link
          to="/projects/$projectId/settings/webhooks/$ruleId"
          params={{ projectId, ruleId: source.ruleId }}
          search={{ chat: chat.id }}
          data-testid="message-rule-link"
          className={RULE_LINK_CLASS}
        >
          查看规则
        </Link>
      ),
    [chat.id, projectId],
  );

  return (
    <AssistantPanelProvider key={chat.id} chatId={chat.id} active={assistantActive}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ChatThread
          skills={skills}
          onSkillsRefresh={onChanged}
          automationRuleLink={automationRuleLink}
          back={
            chat.kind === "collab" && inboxCardId ? (
              <Link
                to="/projects/$projectId/inbox/$cardId"
                params={{ projectId, cardId: inboxCardId }}
                aria-label="返回 Inbox 条目"
                data-testid="collab-back-link"
                className="grid size-8.5 shrink-0 place-items-center rounded-control border border-transparent text-foreground hover:border-input max-desktop:size-11"
              >
                <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              </Link>
            ) : chat.kind === "collab" && returnFrom ? (
              <Link
                to="/projects/$projectId/chats/$chatId"
                params={{ projectId, chatId: returnFrom }}
                search={{ info: 1, railTab: "collab" }}
                aria-label="返回来源"
                data-testid="collab-back-link"
                className="grid size-8.5 shrink-0 place-items-center rounded-control border border-transparent text-foreground hover:border-input max-desktop:size-11"
              >
                <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              </Link>
            ) : (
              <Link
                to="/projects/$projectId/chats"
                params={{ projectId }}
                aria-label="返回 Chat 列表"
                data-testid="back-to-chats"
                className="hidden size-8.5 shrink-0 place-items-center rounded-control border border-transparent text-foreground hover:border-input max-desktop:grid max-desktop:size-11"
              >
                <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              </Link>
            )
          }
          beforeMessages={
            systemEvents ? (
              systemEvents.ok ? (
                <SystemEventPanel events={systemEvents.data} focusEventId={focusEventId} />
              ) : (
                <div className="mb-4">
                  <ResultError error={systemEvents.error} testId="system-events-error" />
                </div>
              )
            ) : undefined
          }
          afterMessages={
            collabSummary && chat.collabKind !== "system" ? (
              collabSummary.ok ? (
                <CollabDeliveryDetails
                  summary={collabSummary.data}
                  messages={messages.ok ? messages.data : []}
                  senderNames={senderNames}
                />
              ) : (
                <div className="mt-4">
                  <ResultError error={collabSummary.error} testId="collab-summary-error" />
                </div>
              )
            ) : undefined
          }
          readOnlyNotice={
            chat.kind === "collab" ? (
              <p
                data-testid="collab-readonly-notice"
                className="shrink-0 border-t border-border bg-secondary px-6 py-4 text-[11px] leading-5 text-muted-foreground max-desktop:px-3"
              >
                {chat.collabKind === "system"
                  ? "系统写入事实，项目小助理记录判断与处置。Human 可查看，不在此对话直接发言。"
                  : "Human 可查看。双方 Agent 在协作内追加消息，按需请求唤醒。"}
              </p>
            ) : undefined
          }
          chat={chat}
          assistantWatch={chat.kind === "collab" ? undefined : <AssistantWatchMenu />}
          assistantPending={<AssistantPendingBar />}
          agentName={agentName}
          members={mentionMembers}
          profile={session.kind === "dm" ? profile : null}
          humanName={humanName}
          messages={messages}
          history={history}
          unreadCount={unread?.counts.get(chat.id) ?? 0}
          onReadThrough={(messageId) => unread?.markRead(chat.id, messageId)}
          anchorMessageId={anchorMessageId}
          runState={runState}
          inspectorOpen={inspectorOpen}
          onToggleInspector={onToggleInspector}
          filesOpen={filesOpen}
          onToggleFiles={onToggleFiles}
          draft={draft}
          onDraftChange={setDraft}
          onSend={() => void send()}
          onSendWithAttachments={sendWithAttachments}
          sendPending={sendPending}
          sendError={sendError}
          fieldErrors={fieldErrors}
          onStop={session.kind === "dm" ? () => void stop() : undefined}
          stopPending={stoppingRunId !== null}
          stopError={stopError}
          onStopRun={(runId) => void stop(runId)}
          stoppingRunId={stoppingRunId}
          runAgentNames={runAgentNames}
          onRestoreDraft={(body) => {
            setDraft(body);
            input.current?.focus();
          }}
          inputRef={input}
          commandNotice={
            chatCommand ? <ChatCommandNotice onRetry={() => void chatCommand.retry()} /> : undefined
          }
          commandBlockedReason={commandBlocked ? "压缩完成后可继续发送" : null}
          displayTitle={displayTitle}
          subtitle={
            parentLink ? (
              <>
                <Link
                  to="/projects/$projectId/chats/$chatId"
                  params={{ projectId, chatId: parentLink.chatId }}
                  search={{ info: undefined }}
                  data-testid={
                    chat.kind === "thread" ? "thread-parent-link" : "delegation-parent-link"
                  }
                  className="underline underline-offset-2"
                >
                  {parentLink.label}
                </Link>
                {chat.kind === "thread" && <span> · 话题</span>}
              </>
            ) : (
              sessionSubtitle(session)
            )
          }
          kind={session.kind}
          senderNames={senderNames}
          knownSenders={knownSenders}
          runFacts={runFacts}
          runActivityByMessage={runActivityByMessage}
          settledRunsByRun={settledRunsByRun}
          workingRunsByOrigin={workingRunGroups}
          runActivitiesError={runActivitiesError}
          archived={Boolean(chat.archivedAt) && chat.kind !== "thread"}
          onStartThread={chat.kind === "dm" || chat.kind === "crew" ? startThread : undefined}
          titleEditor={
            // DM 保留消息头部的铅笔（P4b 形状，窄屏也能直接改名）；能不能改由治理事实决定，不按 kind 判。
            session.kind === "dm" && session.governance.canRenameTitle ? (
              <ChatTitleEditor
                chat={chat}
                currentName={displayTitle}
                submit={(title) => updateChatTitleFn({ data: { chatId: chat.id, title } })}
                restore={() => clearChatTitleFn({ data: { chatId: chat.id } })}
                onChanged={onChanged}
              />
            ) : undefined
          }
        />
      </div>
    </AssistantPanelProvider>
  );
}
