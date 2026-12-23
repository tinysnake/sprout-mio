import { describe, expect, it } from "vite-plus/test";
import type { ApprovalCardView } from "../src/contracts/approval-card";
import {
  activeEditSession,
  approvalDeadlineLabel,
  approvalEndMessage,
  approvalStatusLabel,
  approvalStatusLine,
  buildApprovalAnswers,
  canReviseAnswer,
  canSubmitAnswer,
  formatApprovalAnswers,
  initialApprovalDraft,
} from "../src/components/approvals/approval-format";

const now = Date.parse("2026-12-22T12:00:00.000Z");

function card(overrides: Partial<ApprovalCardView> = {}): ApprovalCardView {
  return {
    id: "apc_test",
    projectId: "prj_test",
    chatId: "chat_test",
    systemEventId: null,
    anchorMessageId: "msg_test",
    kind: "blocking",
    status: "waiting",
    resolution: null,
    title: "确认发布",
    description: "",
    questions: [
      {
        id: "q1",
        type: "single_choice",
        html: "<p>方案</p>",
        required: true,
        options: [
          { id: "a", label: "方案 A" },
          { id: "b", label: "方案 B" },
        ],
      },
      {
        id: "q2",
        type: "multi_choice",
        html: "<p>渠道</p>",
        required: true,
        options: [
          { id: "in", label: "站内" },
          { id: "mail", label: "邮件" },
        ],
      },
      { id: "q3", type: "short_text", html: "<p>备注</p>", required: true },
      { id: "q4", type: "long_text", html: "<p>细节</p>", required: false },
    ],
    timeoutMessage: null,
    deadlineAt: null,
    author: { profileId: "prf_a", profileName: "Agent", instanceId: "ins_a", runId: "run_a" },
    createdAt: "2026-12-22T11:00:00.000Z",
    updatedAt: "2026-12-22T11:00:00.000Z",
    resolvedAt: null,
    archiveAt: null,
    archivedAt: null,
    stateRevision: 1,
    latestAnswerRevision: 0,
    latestAnswers: null,
    read: false,
    hiddenFromDashboard: false,
    canceledAt: null,
    canceledByKind: null,
    canceledById: null,
    cancelReason: null,
    interruptedReason: null,
    interruptedByMessageId: null,
    editSession: null,
    ...overrides,
  };
}

function answered(overrides: Partial<ApprovalCardView> = {}): ApprovalCardView {
  return card({
    status: "answered",
    resolution: "answered",
    resolvedAt: "2026-12-22T11:30:00.000Z",
    archiveAt: "2026-12-22T12:05:00.000Z",
    latestAnswerRevision: 1,
    latestAnswers: [
      { questionId: "q1", value: "a" },
      { questionId: "q2", value: ["in", "mail"] },
      { questionId: "q3", value: "两周内" },
      { questionId: "q4", value: "" },
    ],
    ...overrides,
  });
}

describe("approval formatting", () => {
  it("derives status labels, lines and end messages for every terminal path", () => {
    expect(approvalStatusLabel(card())).toBe("待答");
    expect(approvalStatusLabel(answered())).toBe("已提交");
    expect(
      approvalStatusLabel(answered({ kind: "report", latestAnswerRevision: 0, resolution: null })),
    ).toBe("待读");
    expect(
      approvalStatusLabel(
        answered({ kind: "report", latestAnswerRevision: 0, resolution: "read" }),
      ),
    ).toBe("已读报告");
    expect(approvalStatusLabel(answered({ latestAnswerRevision: 2 }))).toBe("已修正 · 第 2 版");
    expect(approvalStatusLabel(answered({ status: "canceled" }))).toBe("已取消");
    expect(approvalStatusLabel(answered({ status: "timed_out" }))).toBe("已超时");
    expect(approvalStatusLabel(answered({ status: "interrupted" }))).toBe("已打断");

    expect(approvalStatusLine(card(), false)).toBe("");
    expect(approvalStatusLine(answered(), true)).toBe("正在修正 · 当前已提交第 1 版");
    expect(approvalStatusLine(answered(), false)).toBe("已提交第 1 版 · 等待归档");
    expect(
      approvalStatusLine(
        answered({ status: "archived", archivedAt: "2026-12-22T12:10:00.000Z" }),
        false,
      ),
    ).toBe("已归档 · 已提交第 1 版");
    expect(approvalEndMessage(answered({ status: "canceled", canceledByKind: "human" }))).toContain(
      "你已取消等待",
    );
    expect(approvalEndMessage(answered({ status: "canceled", canceledByKind: "agent" }))).toBe(
      "本条目已取消",
    );
    expect(approvalEndMessage(answered({ status: "timed_out" }))).toContain("等待已超时");
    expect(approvalEndMessage(answered({ status: "interrupted" }))).toContain(
      "Agent 正在处理同一 run",
    );
    expect(approvalDeadlineLabel(new Date(now + 90_000).toISOString(), now)).toBe(
      "还有 1 分钟截止",
    );
    expect(approvalDeadlineLabel(new Date(now - 1).toISOString(), now)).toBe("已到截止时间");
  });

  it("round-trips choice and text answers between drafts and the shared formatter", () => {
    const detail = answered();
    const draft = initialApprovalDraft(detail.questions, detail.latestAnswers);
    expect(draft).toEqual({ q1: "a", q2: ["in", "mail"], q3: "两周内", q4: "" });
    expect(formatApprovalAnswers(detail.questions, detail.latestAnswers)).toBe(
      "Q1：方案 A；Q2：站内、邮件；Q3：两周内；Q4：（未答）",
    );
    expect(buildApprovalAnswers(detail.questions, draft)).toEqual({
      ok: true,
      answers: detail.latestAnswers,
    });
    expect(buildApprovalAnswers(detail.questions, { q1: "a", q2: [], q3: "备注", q4: "" })).toEqual(
      {
        ok: false,
        message: "请完成必答题",
        questionId: "q2",
      },
    );
    expect(
      buildApprovalAnswers(detail.questions, { q1: null, q2: ["in"], q3: "备注", q4: "" }),
    ).toMatchObject({ ok: false, questionId: "q1" });
    expect(
      buildApprovalAnswers(detail.questions, { q1: "a", q2: ["in"], q3: "   ", q4: "" }),
    ).toMatchObject({ ok: false, questionId: "q3" });
  });

  it("keeps editing open while an edit session is live even after archiveAt is cleared", () => {
    const session = {
      id: "ape_live",
      userId: "usr_human",
      startedAt: "2026-12-22T11:59:00.000Z",
      lastActivityAt: "2026-12-22T11:59:00.000Z",
      expiresAt: "2026-12-22T12:04:00.000Z",
      baseRevision: 1,
    };
    const editing = answered({ archiveAt: null, editSession: session });
    expect(activeEditSession(editing, now)?.id).toBe("ape_live");
    expect(canSubmitAnswer(editing, now)).toBe(true);
    expect(canReviseAnswer(editing, now)).toBe(false);
    expect(canSubmitAnswer(answered({ editSession: session }), now)).toBe(true);
    expect(canReviseAnswer(answered({ editSession: session }), now)).toBe(false);
    expect(canReviseAnswer(answered(), now)).toBe(true);
    const reused = answered({
      ...editing,
      editSession: { ...session, expiresAt: "2026-12-22T11:59:30.000Z" },
    });
    expect(activeEditSession(reused, now)).toBeNull();
    expect(canSubmitAnswer(reused, now)).toBe(false);
    expect(canReviseAnswer(reused, now)).toBe(false);
    expect(canReviseAnswer(answered({ archiveAt: "2026-12-22T11:59:59.000Z" }), now)).toBe(false);
    expect(canSubmitAnswer(answered({ archiveAt: "2026-12-22T11:59:59.000Z" }), now)).toBe(false);
    expect(canSubmitAnswer(card({ kind: "answer_needed", status: "pending" }), now)).toBe(true);
    expect(canSubmitAnswer(card({ kind: "report" }), now)).toBe(false);
  });
});
