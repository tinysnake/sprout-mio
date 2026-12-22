import type {
  ApprovalAnswerItem,
  ApprovalCardView,
  ApprovalKind,
  ApprovalQuestion,
  ApprovalQuestionType,
  ApprovalStatus,
} from "../../contracts/approval-card";

export type ApprovalDraft = Record<string, string | string[] | null | undefined>;

export const approvalKindLabel: Record<ApprovalKind, string> = {
  blocking: "阻塞请求",
  answer_needed: "非阻塞请求",
  report: "只读报告",
};

/** 按原型 A 的优先级给出卡片状态短文案。 */
export function approvalStatusLabel(card: {
  kind: ApprovalKind;
  status: ApprovalStatus;
  resolution?: ApprovalCardView["resolution"];
  latestAnswerRevision: number;
}): string {
  if (card.status === "canceled") return "已取消";
  if (card.status === "timed_out") return "已超时";
  if (card.status === "interrupted") return "已打断";
  if (card.latestAnswerRevision > 1) return `已修正 · 第 ${card.latestAnswerRevision} 版`;
  if (card.latestAnswerRevision === 1) return "已提交";
  if (card.kind === "report") return card.resolution === "read" || card.status === "read" ? "已读报告" : "待读";
  return "待答";
}

export function approvalKindTone(kind: ApprovalKind): string {
  if (kind === "blocking") return "bg-status-warning/20 text-status-warning";
  if (kind === "answer_needed") return "bg-primary/10 text-primary";
  return "bg-muted text-muted-foreground";
}

export function approvalEndMessage(detail: ApprovalCardView): string {
  if (detail.status === "canceled") {
    if (detail.canceledByKind === "human") return "你已取消等待，Agent 已收到通知。";
    if (detail.canceledByKind === "agent") return "本卡片已取消";
    return "本卡片已取消";
  }
  if (detail.status === "timed_out") return "等待已超时，Agent 已收到通知。";
  if (detail.status === "interrupted") {
    return "这张卡已退出等待。Agent 正在处理同一 run 的新消息。";
  }
  return "";
}

export function approvalStatusLine(
  detail: ApprovalCardView,
  editing: boolean,
): string {
  if (detail.status === "canceled" || detail.status === "timed_out" || detail.status === "interrupted")
    return approvalEndMessage(detail);
  if (editing) return `正在修正 · 当前已提交第 ${detail.latestAnswerRevision} 版`;
  if (detail.status === "archived")
    return detail.latestAnswerRevision > 0
      ? `已归档 · 已提交第 ${detail.latestAnswerRevision} 版`
      : "已归档";
  if (detail.latestAnswerRevision > 0)
    return `已提交第 ${detail.latestAnswerRevision} 版 · 等待归档`;
  return "";
}

export function approvalDeadlineLabel(deadlineAt: string | null, now = Date.now()): string {
  if (!deadlineAt) return "";
  const diff = Date.parse(deadlineAt) - now;
  if (diff <= 0) return "已到截止时间";
  const minutes = Math.floor(diff / 60_000);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return `还有 ${hours} 小时${rest > 0 ? ` ${rest} 分钟` : ""}截止`;
  }
  const seconds = Math.ceil(diff / 1000);
  if (minutes === 0) return `还有 ${seconds} 秒截止`;
  return `还有 ${minutes} 分钟截止`;
}

export function approvalQuestionKindLabel(type: ApprovalQuestionType): string {
  return type === "single_choice"
    ? "单选"
    : type === "multi_choice"
      ? "多选"
      : type === "short_text"
        ? "简答"
        : "详答";
}

export function isChoiceQuestion(question: ApprovalQuestion): boolean {
  return question.type === "single_choice" || question.type === "multi_choice";
}

export function initialApprovalDraft(
  questions: readonly ApprovalQuestion[],
  answers?: readonly ApprovalAnswerItem[] | null,
): ApprovalDraft {
  const byId = new Map((answers ?? []).map((answer) => [answer.questionId, answer.value]));
  const draft: ApprovalDraft = {};
  for (const question of questions) {
    const value = byId.get(question.id);
    if (question.type === "multi_choice") {
      draft[question.id] = Array.isArray(value) ? [...value] : [];
    } else if (question.type === "single_choice") {
      draft[question.id] = typeof value === "string" ? value : null;
    } else {
      draft[question.id] = typeof value === "string" ? value : "";
    }
  }
  return draft;
}

/** 把受控表单状态整理成整卡答案；为空的题也保留，交给共享校验给出统一错误。 */
export function buildApprovalAnswers(
  questions: readonly ApprovalQuestion[],
  draft: ApprovalDraft,
):
  | { ok: true; answers: ApprovalAnswerItem[] }
  | { ok: false; message: string; questionId?: string } {
  const answers: ApprovalAnswerItem[] = [];
  for (const question of questions) {
    const raw = draft[question.id];
    if (question.type === "multi_choice") {
      const value = Array.isArray(raw) ? raw : [];
      if (question.required && value.length === 0)
        return { ok: false, message: "请完成必答题", questionId: question.id };
      answers.push({ questionId: question.id, value });
    } else if (question.type === "single_choice") {
      const value = typeof raw === "string" && raw.length > 0 ? raw : null;
      if (question.required && value === null)
        return { ok: false, message: "请完成必答题", questionId: question.id };
      answers.push({ questionId: question.id, value });
    } else {
      const value = typeof raw === "string" ? raw : "";
      if (question.required && value.trim() === "")
        return { ok: false, message: "请完成必答题", questionId: question.id };
      answers.push({ questionId: question.id, value });
    }
  }
  return { ok: true, answers };
}

export function approvalOptionLabel(
  question: ApprovalQuestion,
  optionId: string,
): string {
  const option = question.options?.find((entry) => entry.id === optionId);
  if (!option) return optionId;
  return option.label ?? option.id;
}

export function formatApprovalAnswers(
  questions: readonly ApprovalQuestion[],
  answers: readonly ApprovalAnswerItem[] | null | undefined,
): string {
  if (!answers || answers.length === 0) return "（没有答案）";
  const byId = new Map(answers.map((answer) => [answer.questionId, answer.value]));
  return questions
    .map((question, index) => {
      const value = byId.get(question.id);
      let text = "";
      if (Array.isArray(value))
        text = value.map((entry) => approvalOptionLabel(question, entry)).join("、");
      else if (typeof value === "string" && isChoiceQuestion(question))
        text = approvalOptionLabel(question, value);
      else if (typeof value === "string") text = value;
      return `Q${index + 1}：${text || "（未答）"}`;
    })
    .join("；");
}

/** 当前卡片是否还能提交：等待首答，或已答且处于修正窗口内。 */
export function canSubmitAnswer(
  detail: ApprovalCardView,
  now = Date.now(),
): boolean {
  if (detail.kind === "report") return false;
  if (detail.status === "waiting") return true;
  if (detail.kind === "answer_needed" && detail.status === "pending") return true;
  if (detail.status === "answered") {
    const sessionOpen =
      detail.editSession !== null && Date.parse(detail.editSession.expiresAt) > now;
    const cooldownOpen = detail.archiveAt !== null && Date.parse(detail.archiveAt) > now;
    return sessionOpen || cooldownOpen;
  }
  return false;
}

export function canReviseAnswer(detail: ApprovalCardView, now = Date.now()): boolean {
  return (
    detail.kind !== "report" &&
    detail.latestAnswerRevision > 0 &&
    detail.resolution === "answered" &&
    detail.status === "answered" &&
    detail.archiveAt !== null &&
    Date.parse(detail.archiveAt) > now &&
    detail.editSession === null &&
    !detail.hiddenFromDashboard
  );
}

export function activeEditSession(detail: ApprovalCardView, now = Date.now()) {
  if (!detail.editSession) return null;
  if (Date.parse(detail.editSession.expiresAt) <= now) return null;
  return detail.editSession;
}

export function isQuestionVisible(question: ApprovalQuestion): boolean {
  return question.html.trim().length > 0;
}
