import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type {
  AssistantBrainCollabTask,
  AssistantBrainCollabView,
} from "../../contracts/assistant-brain-collab";
import { assistantBrainCollabStatusLabel } from "../../contracts/assistant-brain-collab";
import type { Message } from "../../contracts/chat";
import type { AppResult } from "../../contracts/result";
import {
  cancelAssistantBrainCollabTaskFn,
  getAssistantBrainCollabFn,
} from "../../server/functions/assistant-brain-collab";
import { InspectorButtons } from "./inspector-buttons";
import { MessageList } from "./message-list";
import { ResultError } from "../project/result-error";

const TASK_STATUS_LABELS: Record<AssistantBrainCollabTask["status"], string> = {
  queued: "排队",
  running: "处理中",
  retrying: "重试中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

function resultDeliveryLabel(status: string): string {
  if (status === "pending") return "待前台转述";
  if (status === "delivered") return "已交给前台";
  if (status === "acknowledged") return "前台已确认";
  if (status === "superseded") return "已过期";
  return status;
}

/**
 * 把一次大脑任务的公开工作事实排成只读消息：任务说明、补充要求、结论/疑问与失败原因。
 * 不包含内部上下文、工具明细、运行凭证或推理过程。
 */
function taskMessages(view: AssistantBrainCollabView): Message[] {
  const messages: Message[] = [];
  let sequence = 0;
  const add = (body: string, createdAt: string) => {
    const hex = (++sequence).toString(16).padStart(8, "0");
    messages.push({
      id: `msg_${hex}`,
      chatId: view.collabChatId,
      senderKind: "agent",
      senderId: view.assistantProfileId,
      body,
      createdAt,
      mentions: [],
      skills: [],
      attachments: [],
      attachmentSpans: [],
    });
  };
  for (const task of view.tasks) {
    add(`**任务 #${task.sequence}**\n\n${task.brief}`, task.queuedAt);
    for (const steer of task.steers) {
      add(`**补充要求 #${task.sequence} · ${steer.sequence}**\n\n${steer.body}`, steer.createdAt);
    }
    if (task.result) {
      const label = task.result.result.kind === "question" ? "需要确认" : "结论";
      add(
        `**${label} · 任务 #${task.sequence}**\n\n${task.result.result.text}`,
        task.result.createdAt,
      );
    }
    if (task.status === "failed") {
      add(
        `**任务 #${task.sequence} 失败**\n\n${task.errorMessage ?? task.errorCode ?? "未知错误"}`,
        task.finishedAt ?? task.updatedAt,
      );
    }
  }
  return messages;
}

function TaskDetails({
  view,
  cancellingTaskId,
  onCancel,
  cancelError,
}: {
  view: AssistantBrainCollabView;
  cancellingTaskId: string | null;
  onCancel: (taskId: string) => void;
  cancelError: string | null;
}) {
  return (
    <details
      open
      data-testid="brain-task-details"
      className="mt-6 rounded-control border border-border bg-card px-4 py-3 text-xs text-foreground"
    >
      <summary className="cursor-pointer select-none text-xs font-medium">
        任务记录（{view.tasks.length}）
      </summary>
      {cancelError && (
        <p
          role="alert"
          data-testid="brain-cancel-error"
          className="mt-2 text-[11px] text-destructive"
        >
          {cancelError}
        </p>
      )}
      {view.tasks.length === 0 ? (
        <p data-testid="brain-tasks-empty" className="mt-2 text-[11px] text-muted-foreground">
          还没有大脑任务。
        </p>
      ) : (
        <ol className="mt-3 flex flex-col gap-3">
          {view.tasks.map((task) => {
            const cancellable =
              task.status === "queued" || task.status === "running" || task.status === "retrying";
            const attempt = task.attempts.at(-1);
            return (
              <li
                key={task.id}
                data-testid="brain-task-row"
                data-task-id={task.id}
                data-status={task.status}
                className="rounded-control border border-border/70 px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">#{task.sequence}</span>
                  <span className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {TASK_STATUS_LABELS[task.status]}
                  </span>
                  {attempt && (
                    <span className="text-[10px] text-muted-foreground">
                      {attempt.model} · {attempt.effort}
                    </span>
                  )}
                  {task.result && (
                    <span className="text-[10px] text-muted-foreground">
                      结论：{resultDeliveryLabel(task.result.deliveryStatus)}
                    </span>
                  )}
                  {cancellable && (
                    <button
                      type="button"
                      data-testid="brain-cancel-task"
                      data-task-id={task.id}
                      disabled={cancellingTaskId === task.id}
                      onClick={() => onCancel(task.id)}
                      className="ml-auto min-h-8 rounded-control border border-input px-2.5 text-[11px] text-foreground hover:border-foreground disabled:opacity-50 max-desktop:min-h-11"
                    >
                      {cancellingTaskId === task.id ? "正在取消…" : "取消"}
                    </button>
                  )}
                </div>
                <p className="mt-1.5 whitespace-pre-wrap break-words text-[11px] leading-5 text-muted-foreground">
                  {task.brief}
                </p>
                {task.errorMessage && (
                  <p className="mt-1 text-[11px] text-destructive">
                    {task.errorCode ? `${task.errorCode}：` : ""}
                    {task.errorMessage}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </details>
  );
}

export function BrainCollabPage({
  projectId,
  chatId,
  result,
  humanName,
  inspectorOpen,
  onToggleInspector,
  filesOpen,
  onToggleFiles,
}: {
  projectId: string;
  chatId: string;
  result: AppResult<AssistantBrainCollabView>;
  humanName: string;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  filesOpen?: boolean;
  onToggleFiles?: () => void;
}) {
  const [view, setView] = useState<AssistantBrainCollabView | null>(result.ok ? result.data : null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [cancellingTaskId, setCancellingTaskId] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const revision = useRef(0);

  useEffect(() => {
    revision.current += 1;
    setView(result.ok ? result.data : null);
    setPollError(null);
  }, [result.ok, result.requestId]);

  const live = view !== null && view.state !== "idle";
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const generation = revision.current;
      try {
        const next = await getAssistantBrainCollabFn({
          data: { projectId, collabChatId: chatId },
        });
        if (cancelled || revision.current !== generation) return;
        if (next.ok) {
          setView(next.data);
          setPollError(null);
        } else if (live) {
          setPollError(next.error.message);
        }
      } catch {
        if (!cancelled && live) setPollError("状态更新暂时失败，稍后自动重试。");
      } finally {
        if (!cancelled) timer = setTimeout(() => void tick(), live ? 1500 : 5000);
      }
    };
    timer = setTimeout(() => void tick(), live ? 1500 : 5000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, projectId, chatId]);

  const messages = useMemo(() => (view ? taskMessages(view) : []), [view]);
  const senderNames = useMemo(() => {
    const names = new Map<string, string>();
    if (view) names.set(`agent:${view.assistantProfileId}`, view.assistantName);
    return names;
  }, [view]);

  const cancelTask = async (taskId: string) => {
    setCancellingTaskId(taskId);
    setCancelError(null);
    try {
      const next = await cancelAssistantBrainCollabTaskFn({
        data: { projectId, collabChatId: chatId, taskId },
      });
      if (next.ok) {
        revision.current += 1;
        setView(next.data);
      } else setCancelError(next.error.message);
    } catch {
      setCancelError("取消没有完成，请稍后重试。");
    } finally {
      setCancellingTaskId(null);
    }
  };

  const stateLabel = view
    ? assistantBrainCollabStatusLabel({
        state: view.state,
        queuedCount: view.tasks.filter((task) => task.status === "queued").length,
      })
    : "";

  return (
    <div data-testid="brain-collab-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-20.75 items-center gap-3 border-b border-border px-6.75 py-4.5 max-desktop:min-h-19 max-desktop:gap-1 max-desktop:px-3 max-desktop:py-3.5">
        {view && (
          <Link
            to="/projects/$projectId/chats/$chatId"
            params={{ projectId, chatId: view.assistantChatId }}
            search={{ info: 1, railTab: "collab" }}
            aria-label="返回小助手"
            data-testid="brain-collab-back-link"
            className="grid size-8.5 shrink-0 place-items-center rounded-control border border-transparent text-foreground hover:border-input max-desktop:size-11"
          >
            <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
          </Link>
        )}
        <div className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <h2 data-testid="chat-title" className="min-w-0 truncate text-[17px] tracking-[-0.4px]">
              {view?.title ?? "大脑"}
            </h2>
            {view && (
              <span
                data-testid="brain-collab-state"
                data-state={view.state}
                className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground"
              >
                {stateLabel}
              </span>
            )}
          </span>
          <p className="mt-1 flex items-center gap-1.5 text-[10px] whitespace-nowrap text-muted-foreground">
            <span>{view ? `小助手 ${view.assistantName} · 大脑任务记录` : "大脑任务记录"}</span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <InspectorButtons
            inspectorOpen={inspectorOpen}
            onToggleInspector={onToggleInspector}
            filesOpen={filesOpen}
            onToggleFiles={onToggleFiles}
          />
        </div>
      </header>
      {!result.ok && !view ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          <ResultError error={result.error} testId="brain-collab-error" />
        </div>
      ) : view ? (
        <>
          <div
            role="log"
            aria-label="大脑任务记录"
            data-testid="message-history"
            className="min-h-0 flex-1 overflow-y-auto px-6.75 py-5.5 max-desktop:px-3"
          >
            {pollError && (
              <p role="status" className="mb-3 text-[11px] text-muted-foreground">
                {pollError}
              </p>
            )}
            {view.tasks.length === 0 ? (
              <p
                data-testid="brain-collab-empty"
                className="text-xs leading-6 text-muted-foreground"
              >
                大脑还没有任务记录。小助手需要深入处理时，会把任务交给大脑，并在这里留下只读记录。
              </p>
            ) : (
              <>
                <MessageList
                  projectId={projectId}
                  messages={messages}
                  profile={null}
                  humanName={humanName}
                  senderNames={senderNames}
                />
                <TaskDetails
                  view={view}
                  cancellingTaskId={cancellingTaskId}
                  onCancel={(taskId) => void cancelTask(taskId)}
                  cancelError={cancelError}
                />
              </>
            )}
          </div>
          <p
            data-testid="brain-collab-readonly-notice"
            className="shrink-0 border-t border-border bg-secondary px-6 py-4 text-[11px] leading-5 text-muted-foreground max-desktop:px-3"
          >
            大脑任务的公开工作记录只读展示，不含内部推理与工具明细。需要补充或继续时，请回到小助手对话；由小助手统一回复。
          </p>
        </>
      ) : null}
    </div>
  );
}
