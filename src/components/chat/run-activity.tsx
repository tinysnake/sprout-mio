import { memo, useCallback } from "react";
import { Check, ChevronDown, Loader2, X } from "lucide-react";
import type { AgentSide } from "../../contracts/agent-execution";
import type { AgentRunStatus, RunActivity, RunActivityStep } from "../../contracts/agent-run";
import { Icon } from "../ui/icon";
import { ReplyStream } from "./reply-stream";

function formatDuration(step: RunActivityStep): string {
  if (step.durationMs === undefined) return "";
  return step.durationMs < 1000
    ? `${step.durationMs}ms`
    : `${(step.durationMs / 1000).toFixed(1)}s`;
}

function StatusGlyph({ status }: { status: RunActivityStep["status"] }) {
  if (status === "running") {
    return <Icon as={Loader2} size={12} className="shrink-0 animate-spin text-status-running" />;
  }
  if (status === "error") {
    return <Icon as={X} size={12} className="shrink-0 text-status-failed" />;
  }
  return <Icon as={Check} size={12} className="shrink-0 text-status-success" />;
}

function detailClass(step: RunActivityStep): string {
  return step.kind === "assistant"
    ? "min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
    : "min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground";
}

function StepLine({ step }: { step: RunActivityStep }) {
  const duration = formatDuration(step);
  return (
    <li className="flex min-w-0 items-baseline gap-2 py-0.5 text-[11px] leading-4">
      <StatusGlyph status={step.status} />
      <span className="shrink-0 text-foreground/85">{step.label}</span>
      {step.detail && (
        <span className={detailClass(step)} title={step.detail}>
          {step.detail}
        </span>
      )}
      {duration && (
        <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
          {duration}
        </span>
      )}
    </li>
  );
}

function RunActivityGroupImpl({
  activity,
  status,
  onOpenReplyStream,
  runId,
  side,
  replyFromTop = false,
}: {
  activity: RunActivity;
  status?: AgentRunStatus;
  onOpenReplyStream?: (text: string, trigger: HTMLButtonElement) => void;
  /** 归属 run；挂在 messages/状态面板时用于按 runId 定位与测试。 */
  runId?: string;
  /** 所属运行侧；对话侧与工作侧各自独立展开。 */
  side?: AgentSide;
  /** 工作侧历史回复流从顶部阅读，对话侧保持跟随末尾。 */
  replyFromTop?: boolean;
}) {
  const last = activity.entries[0];
  const count = activity.entries.length;
  const fullText = activity.responseStream?.text ?? "";
  const text = fullText.trimEnd();
  const openReplyStream = useCallback(
    (trigger: HTMLButtonElement) => onOpenReplyStream?.(fullText, trigger),
    [fullText, onOpenReplyStream],
  );
  if (!last && !text) return null;
  // 落库的工作侧记录没有 latestKind：收起态直接露出回复流末行；
  // 运行中明确最近一步是工具活动时仍显示最新工具摘要。
  const showReply = !last || (text && activity.latestKind !== "activity");
  const replyStatus = status === "running" ? "running" : status === "failed" ? "error" : "done";

  return (
    <details
      data-testid="run-activity"
      data-run-id={runId}
      data-run-side={side}
      className="group rounded-lg border border-border bg-card text-[11px]"
    >
      <summary
        data-testid="run-activity-last"
        className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 [&::-webkit-details-marker]:hidden"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2 group-open:hidden">
          {showReply ? (
            <>
              <StatusGlyph status={replyStatus} />
              <span className="shrink-0 text-muted-foreground">回复流</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {text.slice(text.lastIndexOf("\n") + 1)}
              </span>
            </>
          ) : (
            <>
              <StatusGlyph status={last.status} />
              <span className="shrink-0 text-muted-foreground">{last.label}</span>
              {last.detail && (
                <span className={detailClass(last)} title={last.detail}>
                  {last.detail}
                </span>
              )}
            </>
          )}
        </span>
        <span className="hidden min-w-0 flex-1 items-center gap-2 text-muted-foreground group-open:flex">
          本轮工作记录
        </span>
        <span
          data-testid="run-activity-count"
          className="ml-auto shrink-0 whitespace-nowrap font-mono text-[10px] text-muted-foreground"
        >
          {count} 条
        </span>
        <Icon
          as={ChevronDown}
          size={13}
          className="shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
        />
      </summary>
      <div className="border-t border-border">
        {text && (
          <ReplyStream
            text={text}
            align={replyFromTop ? "start" : "end"}
            onOpen={onOpenReplyStream ? openReplyStream : undefined}
          />
        )}
        {count > 0 && (
          <div className="px-3 py-2">
            <ol
              data-testid="run-activity-entries"
              className="max-h-56 list-none space-y-0 overflow-y-auto p-0"
            >
              {activity.entries.map((step) => (
                <StepLine key={step.id} step={step} />
              ))}
            </ol>
          </div>
        )}
      </div>
    </details>
  );
}

export const RunActivityGroup = memo(RunActivityGroupImpl);
