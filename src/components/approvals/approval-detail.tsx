import * as React from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { cn } from "cn";
import type { ApprovalCardDetail, ApprovalCardView } from "../../contracts/approval-card";
import {
  cancelApprovalCardFn,
  exitApprovalEditFn,
  getApprovalCardDetailFn,
  startApprovalEditFn,
  submitApprovalAnswerFn,
  touchApprovalEditFn,
} from "../../server/functions/approval-card";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { ApprovalHtmlFrame } from "./approval-html";
import { ApprovalForm } from "./approval-form";
import {
  activeEditSession,
  approvalDeadlineLabel,
  approvalEndMessage,
  approvalKindLabel,
  approvalKindTone,
  approvalStatusLabel,
  approvalStatusLine,
  buildApprovalAnswers,
  canReviseAnswer,
  canSubmitAnswer,
  formatApprovalAnswers,
  initialApprovalDraft,
  type ApprovalDraft,
} from "./approval-format";
import { useApprovalLive } from "./approval-live";
import { ApprovalListModeContext } from "./approval-mode";
import type { ApprovalSearch } from "./approval-route-search";
import { chatTimeLabel } from "../chat/format";

function readBackLabel(mode: "current" | "history"): string {
  return mode === "history" ? "‹ 历史" : "‹ 审批";
}

/** 来源信息：Agent 与来源 Chat；原型里展示对话名，当前契约只给 chatId。 */
function Provenance({ card }: { card: ApprovalCardView }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
      <span className="font-medium text-foreground">{card.author.profileName}</span>
      <span aria-hidden="true">·</span>
      <span className="truncate" title={`来源 Chat：${card.chatId}`}>
        Chat {card.chatId}
      </span>
    </span>
  );
}

function KindPill({ kind }: { kind: ApprovalCardView["kind"] }) {
  return (
    <span
      data-testid="approval-kind-pill"
      className={cn(
        "inline-flex shrink-0 items-center rounded-control px-1.5 py-0.5 text-[10px] font-medium leading-4",
        approvalKindTone(kind),
      )}
    >
      {approvalKindLabel[kind]}
    </span>
  );
}

function StatusPill({
  card,
}: {
  card: Pick<
    ApprovalCardView,
    "kind" | "status" | "resolution" | "latestAnswerRevision"
  >;
}) {
  return (
    <span
      data-testid="approval-status-pill"
      className={cn(
        "inline-flex shrink-0 items-center rounded-control px-1.5 py-0.5 text-[10px] font-medium leading-4",
        card.status === "canceled" ||
          card.status === "timed_out" ||
          card.status === "interrupted"
          ? "border border-destructive/25 bg-destructive-soft text-destructive"
          : card.status === "archived" || card.status === "read"
            ? "bg-muted text-muted-foreground"
            : "bg-secondary text-foreground",
      )}
    >
      {approvalStatusLabel(card)}
    </span>
  );
}

function DetailHeading({ card }: { card: ApprovalCardView }) {
  return (
    <div className="mb-1.5 flex items-start justify-between gap-2">
      <h2
        id={`approval-detail-title-${card.id}`}
        data-testid="approval-detail-title"
        className="min-w-0 text-[21px] leading-[1.2] font-semibold tracking-[-0.025em] break-words"
      >
        {card.title}
      </h2>
      <KindPill kind={card.kind} />
    </div>
  );
}

function DetailMeta({ card }: { card: ApprovalCardView }) {
  const deadline = approvalDeadlineLabel(card.deadlineAt);
  return (
    <div className="my-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
      <Provenance card={card} />
      <span aria-hidden="true">·</span>
      <time dateTime={card.createdAt}>{chatTimeLabel(card.createdAt)}</time>
      {deadline ? <span data-testid="approval-deadline">{deadline}</span> : null}
    </div>
  );
}

function Versions({ detail }: { detail: ApprovalCardDetail }) {
  if (detail.revisions.length < 2) return null;
  return (
    <details className="mt-4 text-[11px] text-muted-foreground" data-testid="approval-versions">
      <summary className="cursor-pointer select-none">查看 {detail.revisions.length} 个已提交版本</summary>
      <div className="mt-1.5 grid gap-1.5">
        {detail.revisions.map((revision) => (
          <p key={revision.id} className="border-t border-border pt-1.5">
            第 {revision.revision} 版 · {chatTimeLabel(revision.submittedAt)} ·{" "}
            {formatApprovalAnswers(detail.questions, revision.answers)}
          </p>
        ))}
      </div>
    </details>
  );
}

/** 当前 Project 的审批详情页；由路由参数给出 cardId，状态统一从服务端重读。 */
export function ApprovalCardDetailLive({
  cardId,
  variant = "page",
  onClose,
}: {
  cardId: string;
  variant?: "page" | "sheet";
  onClose?: () => void;
}) {
  const live = useApprovalLive();
  const navigate = useNavigate();
  const mode = React.useContext(ApprovalListModeContext);
  const [detail, setDetail] = React.useState<ApprovalCardDetail | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [formError, setFormError] = React.useState<{ message: string; questionId?: string } | null>(
    null,
  );
  const [pending, setPending] = React.useState(false);
  const [cancelOpen, setCancelOpen] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());
  const [draft, setDraft] = React.useState<ApprovalDraft>({});
  const fetchGeneration = React.useRef(0);
  const autoMarked = React.useRef<string | null>(null);
  const expiryHandled = React.useRef<string | null>(null);
  const touchInFlight = React.useRef(false);
  const touchTimer = React.useRef<number | undefined>(undefined);
  const lastTouchSent = React.useRef(0);
  const liveRevision = live?.revision ?? 0;

  const loadDetail = React.useCallback(async () => {
    const current = ++fetchGeneration.current;
    const result = await getApprovalCardDetailFn({ data: { cardId } });
    if (current !== fetchGeneration.current) return;
    setLoading(false);
    if (!result.ok) {
      setLoadError(result.error.message);
      return;
    }
    setLoadError(null);
    setDetail(result.data);
  }, [cardId]);

  React.useEffect(() => {
    setDetail(null);
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setFormError(null);
    setDraft({});
    autoMarked.current = null;
    expiryHandled.current = null;
    draftKeyRef.current = null;
    void loadDetail();
  }, [cardId, loadDetail]);

  const lastLiveRevision = React.useRef(liveRevision);
  React.useEffect(() => {
    if (lastLiveRevision.current === liveRevision) return;
    lastLiveRevision.current = liveRevision;
    if (!loading || detail) void loadDetail();
    // detail 只用来判断首屏是否已经加载完，不应触发每次详情更新后的重复读取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveRevision, loadDetail]);

  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // 选择卡片 / 展开胶囊后才标已读；预览与列表从不触发这里。
  React.useEffect(() => {
    if (!detail || detail.read) return;
    if (autoMarked.current === detail.id) return;
    autoMarked.current = detail.id;
    void live?.markRead(detail.id);
  }, [detail, live]);

  const serverActiveSession = React.useMemo(
    () => (detail ? activeEditSession(detail, now) : null),
    [detail, now],
  );
  const editing = Boolean(serverActiveSession && canSubmitAnswer(detail!, now));
  const latestRevision = detail?.latestAnswerRevision ?? 0;
  const draftKey = `${cardId}:${serverActiveSession?.id ?? "read"}:${latestRevision}`;
  const draftKeyRef = React.useRef<string | null>(draftKey);

  React.useEffect(() => {
    if (!detail) return;
    if (draftKeyRef.current === draftKey) return;
    draftKeyRef.current = draftKey;
    setDraft(initialApprovalDraft(detail.questions, detail.latestAnswers));
    setFormError(null);
  }, [detail, draftKey]);

  const touchSession = React.useCallback(
    async (sessionId: string) => {
      if (touchInFlight.current) return;
      touchInFlight.current = true;
      lastTouchSent.current = Date.now();
      try {
        const result = await touchApprovalEditFn({
          data: { cardId, editSessionId: sessionId },
        });
        if (result.ok) {
          setDetail(result.data);
        } else {
          void loadDetail();
        }
      } finally {
        touchInFlight.current = false;
      }
    },
    [cardId, loadDetail],
  );

  const noteActivity = React.useCallback(() => {
    if (!serverActiveSession) return;
    const nowMs = Date.now();
    const due = nowMs - lastTouchSent.current;
    if (due >= 5000) {
      void touchSession(serverActiveSession.id);
      return;
    }
    if (touchTimer.current !== undefined) return;
    touchTimer.current = window.setTimeout(() => {
      touchTimer.current = undefined;
      if (serverActiveSession) void touchSession(serverActiveSession.id);
    }, 5000 - due);
  }, [serverActiveSession, touchSession]);

  React.useEffect(
    () => () => {
      if (touchTimer.current !== undefined) window.clearTimeout(touchTimer.current);
    },
    [],
  );

  // 编辑会话到期就退出修正并保留已提交版本；服务端回收与本地计时双保险。
  React.useEffect(() => {
    const session = detail?.editSession;
    if (!detail || !session) return;
    if (Date.parse(session.expiresAt) > now) return;
    if (expiryHandled.current === session.id) return;
    expiryHandled.current = session.id;
    void (async () => {
      const result = await exitApprovalEditFn({
        data: { cardId, editSessionId: session.id },
      });
      if (result.ok) {
        setDetail(result.data);
        setFormError(null);
      }
      await live?.refresh();
      void loadDetail();
    })();
  }, [cardId, detail, live, loadDetail, now]);

  async function submit() {
    if (
      !detail ||
      pending ||
      !canSubmitAnswer(detail, Date.now()) ||
      (latestRevision > 0 && !editing)
    )
      return;
    const built = buildApprovalAnswers(detail.questions, draft);
    if (!built.ok) {
      setFormError({ message: built.message, questionId: built.questionId });
      return;
    }
    setPending(true);
    setActionError(null);
    setFormError(null);
    try {
      const session = serverActiveSession;
      const result = await submitApprovalAnswerFn({
        data: {
          cardId: detail.id,
          expectedRevision: latestRevision,
          answers: built.answers,
          ...(session ? { editSessionId: session.id } : {}),
        },
      });
      if (!result.ok) {
        setFormError({ message: result.error.message });
        if (result.error.code === "conflict") {
          await live?.refresh();
          void loadDetail();
        }
        return;
      }
      setDetail(result.data);
      setDraft(initialApprovalDraft(result.data.questions, result.data.latestAnswers));
      await live?.refresh();
      void loadDetail();
    } finally {
      setPending(false);
    }
  }

  async function startEdit() {
    if (!detail || pending) return;
    setPending(true);
    setActionError(null);
    setFormError(null);
    try {
      const result = await startApprovalEditFn({
        data: { cardId: detail.id, expectedRevision: latestRevision },
      });
      if (!result.ok) {
        setActionError(result.error.message);
        await live?.refresh();
        void loadDetail();
        return;
      }
      lastTouchSent.current = 0;
      setDetail(result.data);
      setDraft(initialApprovalDraft(result.data.questions, result.data.latestAnswers));
      expiryHandled.current = null;
      await live?.refresh();
    } finally {
      setPending(false);
    }
  }

  async function exitEdit() {
    if (!detail || !serverActiveSession || pending) return;
    setPending(true);
    setActionError(null);
    try {
      const result = await exitApprovalEditFn({
        data: { cardId: detail.id, editSessionId: serverActiveSession.id },
      });
      if (!result.ok) {
        setActionError(result.error.message);
        await live?.refresh();
        void loadDetail();
        return;
      }
      setDetail(result.data);
      setDraft(initialApprovalDraft(result.data.questions, result.data.latestAnswers));
      await live?.refresh();
    } finally {
      setPending(false);
    }
  }

  async function confirmCancel() {
    if (!detail || pending) return;
    setPending(true);
    setActionError(null);
    try {
      const result = await cancelApprovalCardFn({
        data: { cardId: detail.id, expectedStateRevision: detail.stateRevision },
      });
      if (!result.ok) {
        setActionError(result.error.message);
        setCancelOpen(false);
        await live?.refresh();
        void loadDetail();
        return;
      }
      setCancelOpen(false);
      setDetail(result.data);
      await live?.refresh();
      void loadDetail();
    } finally {
      setPending(false);
    }
  }

  if (!detail && loading) {
    return (
      <div
        data-testid="approval-detail-loading"
        aria-busy="true"
        className="p-5 text-xs text-muted-foreground"
      >
        正在读取审批卡片…
      </div>
    );
  }

  if (!detail) {
    return (
      <div data-testid="approval-detail-error" role="alert" className="p-5 text-xs text-destructive">
        {loadError ?? "审批卡片不存在"}
      </div>
    );
  }

  const ended =
    detail.status === "canceled" ||
    detail.status === "timed_out" ||
    detail.status === "interrupted";
  const firstAnswerWritable =
    !ended && latestRevision === 0 && canSubmitAnswer(detail, now);
  const writable = !ended && canSubmitAnswer(detail, now) && (editing || firstAnswerWritable);
  const showForm =
    detail.kind !== "report" &&
    detail.questions.length > 0 &&
    (!ended || detail.latestAnswers !== null);
  const line = approvalStatusLine(detail, editing);
  const canRevise = !writable && canReviseAnswer(detail, now);
  const backLabel = readBackLabel(mode);
  const activeSession = serverActiveSession;
  const readOnlyForm = !writable;
  const formDraft = writable ? draft : initialApprovalDraft(detail.questions, detail.latestAnswers);

  const content = (
    <article
      data-testid="approval-detail"
      data-card-id={detail.id}
      data-status={detail.status}
      data-kind={detail.kind}
      aria-labelledby={`approval-detail-title-${detail.id}`}
      className={cn(
        "mx-auto w-full max-w-[720px] px-5 pt-4 pb-20 desktop:px-6 desktop:pt-5",
        variant === "sheet" ? "px-4 pt-3 pb-5 desktop:px-4" : "",
      )}
      onPointerDownCapture={writable ? noteActivity : undefined}
      onKeyDownCapture={writable ? noteActivity : undefined}
      onInputCapture={writable ? noteActivity : undefined}
      onChangeCapture={writable ? noteActivity : undefined}
    >
      {variant === "page" ? (
        <button
          type="button"
          data-testid="approval-back"
          onClick={() =>
            void navigate({
              to: "/projects/$projectId/approvals",
              params: { projectId: detail.projectId },
              search: (mode === "history"
                ? { view: "history" }
                : {}) satisfies ApprovalSearch,
            })
          }
          className="mb-2 flex min-h-8 items-center gap-1 rounded-control px-1 text-[12px] text-primary hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring desktop:hidden"
        >
          {backLabel}
        </button>
      ) : null}
      <DetailHeading card={detail} />
      <div className="mb-1 flex items-center gap-2">
        <StatusPill card={detail} />
        {detail.latestAnswerRevision > 0 ? (
          <span
            data-testid="approval-submitted-revision"
            className="text-[11px] text-muted-foreground"
          >
            已提交第 {detail.latestAnswerRevision} 版
          </span>
        ) : null}
      </div>
      <DetailMeta card={detail} />
      {detail.description ? (
        <p
          data-testid="approval-description"
          className="my-2 text-[12px] leading-5 whitespace-pre-wrap break-words"
        >
          {detail.description}
        </p>
      ) : null}
      <div className="mb-3 mt-2 flex flex-wrap items-center gap-2">
        <Link
          to="/projects/$projectId/chats/$chatId"
          params={{ projectId: detail.projectId, chatId: detail.chatId }}
          search={{ anchor: detail.anchorMessageId }}
          data-testid="approval-source-link"
          className="inline-flex min-h-8 items-center rounded-control px-1 text-[12px] font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          跳到来源 Chat ↗
        </Link>
        {canRevise ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="approval-edit-button"
            disabled={pending}
            onClick={() => void startEdit()}
          >
            修正答案
          </Button>
        ) : null}
      </div>
      {line ? (
        <p
          data-testid="approval-status-line"
          role="status"
          className={cn(
            "my-2 rounded-control px-2.5 py-2 text-[12px] leading-5",
            ended
              ? "bg-destructive-soft text-destructive"
              : "bg-secondary text-foreground",
          )}
        >
          {line}
        </p>
      ) : null}
      {actionError ? (
        <p
          role="alert"
          data-testid="approval-action-error"
          className="my-2 text-[12px] text-destructive"
        >
          {actionError}
        </p>
      ) : null}

      {detail.kind === "report" ? (
        <div
          data-testid="approval-report-content"
          className="my-3 border-y border-border py-3 text-[12px] leading-5 whitespace-pre-wrap"
        >
          {detail.description || "（无报告正文）"}
        </div>
      ) : null}

      {showForm ? (
        <form
          data-testid="approval-submit-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          noValidate
        >
          {formError ? (
            <p
              role="alert"
              data-testid="approval-form-error"
              className="mb-2 rounded-control bg-destructive-soft px-2.5 py-1.5 text-[12px] text-destructive"
            >
              {formError.message}
            </p>
          ) : null}
          <div className="mt-4">
            <ApprovalForm
              questions={detail.questions}
              draft={formDraft}
              onDraftChange={
                writable
                  ? (next) => {
                      setDraft(next);
                      setFormError(null);
                    }
                  : undefined
              }
              readOnly={readOnlyForm}
              idPrefix={`approval-${detail.id}`}
            />
          </div>
          {writable ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <span className="flex flex-wrap items-center gap-2">
                {activeSession ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="approval-exit-edit"
                    disabled={pending}
                    onClick={() => void exitEdit()}
                  >
                    退出修正
                  </Button>
                ) : detail.kind === "blocking" && detail.status === "waiting" ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="approval-cancel-button"
                    disabled={pending}
                    onClick={() => setCancelOpen(true)}
                    className="text-destructive hover:bg-destructive-soft"
                  >
                    取消等待
                  </Button>
                ) : null}
              </span>
              <Button
                type="submit"
                data-testid="approval-submit-button"
                disabled={pending}
                loading={pending}
              >
                {activeSession ? "提交修正" : "提交答案"}
              </Button>
            </div>
          ) : null}
          {activeSession && writable ? (
            <p className="mt-2 text-[11px] text-muted-foreground">
              修正在 {Math.max(0, Math.ceil((Date.parse(activeSession.expiresAt) - now) / 1000))}{" "}
              秒内无操作会自动退出；退出后保留已提交版本。
            </p>
          ) : null}
        </form>
      ) : null}

      <Versions detail={detail} />

      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent
          showCloseButton={false}
          role="alertdialog"
          data-testid="approval-cancel-dialog"
          className="w-[380px] max-w-[calc(100%-2rem)] gap-3 p-5"
        >
          <DialogHeader>
            <DialogTitle className="text-base">取消等待？</DialogTitle>
            <DialogDescription>
              Agent 会收到取消结果并继续处理。卡片将保留 5 分钟供查看。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              data-testid="approval-cancel-keep"
              onClick={() => setCancelOpen(false)}
            >
              继续等待
            </Button>
            <Button
              type="button"
              variant="destructive"
              data-testid="approval-cancel-confirm"
              loading={pending}
              disabled={pending}
              onClick={() => void confirmCancel()}
            >
              取消等待
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </article>
  );

  if (variant === "sheet") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <span className="flex items-center gap-1.5 text-[12px] font-medium">
            <KindPill kind={detail.kind} />
            阻塞请求
          </span>
          {onClose ? (
            <button
              type="button"
              aria-label="最小化"
              data-testid="approval-sheet-close"
              onClick={onClose}
              className="grid size-8 place-items-center rounded-control text-muted-foreground hover:bg-hover hover:text-foreground max-desktop:size-11"
            >
              <Icon as={XIcon} size={15} />
            </button>
          ) : null}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="approval-sheet-scroll">
          {content}
        </div>
      </div>
    );
  }

  return content;
}

/** 列表右侧的只读预览：不标已读、不做编辑，只给打开详情前的轮廓。 */
export function ApprovalPreviewCard({
  card,
  projectId,
}: {
  card: ApprovalCardView | null;
  projectId: string;
}) {
  if (!card) {
    return (
      <div
        data-testid="approval-preview-empty"
        className="mx-auto w-full max-w-[720px] px-5 pt-5 text-xs text-muted-foreground desktop:px-6"
      >
        选择一张卡片查看详情。
      </div>
    );
  }
  return (
    <article
      data-testid="approval-preview"
      data-card-id={card.id}
      className="mx-auto w-full max-w-[720px] px-5 pt-4 pb-20 desktop:px-6 desktop:pt-5"
    >
      <DetailHeading card={card} />
      <div className="mb-1">
        <StatusPill card={card} />
      </div>
      <DetailMeta card={card} />
      {card.description ? (
        <p className="my-2 text-[12px] leading-5 whitespace-pre-wrap">{card.description}</p>
      ) : null}
      {card.kind === "report" ? (
        <div className="my-3 border-y border-border py-3 text-[12px] leading-5 whitespace-pre-wrap">
          {card.description || "（无报告正文）"}
        </div>
      ) : (
        <div className="mt-4 grid gap-2.5" data-testid="approval-preview-outline">
          {card.questions.map((question, index) => (
            <div key={question.id} className="border-t border-border pt-2">
              <p className="flex items-center justify-between gap-2 text-[12px] font-medium">
                题目 {index + 1}
                <span className="text-[11px] font-normal text-muted-foreground">
                  {question.type === "single_choice"
                    ? "单选"
                    : question.type === "multi_choice"
                      ? "多选"
                      : question.type === "short_text"
                        ? "简答"
                        : "详答"}
                  {question.required ? " · 必答" : " · 选答"}
                </span>
              </p>
              <div className="mt-1.5">
                <ApprovalHtmlFrame source={question.html} title={`题目 ${index + 1} 预览`} height={64} />
              </div>
            </div>
          ))}
        </div>
      )}
      {card.latestAnswerRevision > 0 ? (
        <p className="mt-3 text-[11px] text-muted-foreground">
          已提交第 {card.latestAnswerRevision} 版 ·{" "}
          {formatApprovalAnswers(card.questions, card.latestAnswers)}
        </p>
      ) : null}
      {card.status === "canceled" ||
      card.status === "timed_out" ||
      card.status === "interrupted" ? (
        <p className="my-2 rounded-control bg-destructive-soft px-2.5 py-2 text-[12px] text-destructive">
          {approvalEndMessage(card)}
        </p>
      ) : null}
      <div className="mt-4">
        <Link
          to="/projects/$projectId/approvals/$cardId"
          params={{ projectId, cardId: card.id }}
          data-testid="approval-preview-open"
          className="inline-flex min-h-8.5 items-center rounded-control bg-primary px-3 text-[12px] font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-desktop:min-h-11"
        >
          打开卡片
        </Link>
      </div>
    </article>
  );
}
