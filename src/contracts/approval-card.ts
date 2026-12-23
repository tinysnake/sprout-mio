import { z } from "zod";
import { appIdPattern, appIdRefPattern, ID_PREFIXES, newId } from "./ids";
import { messageSchema, type ApprovalCardMessageRef } from "./chat";

export const APPROVAL_CARD_LIMITS = {
  titleMax: 120,
  descriptionMax: 2000,
  htmlMax: 100_000,
  questionsMax: 20,
  optionsMax: 50,
  shortTextMax: 500,
  longTextMax: 8_000,
  timeoutMessageMax: 1000,
  archiveDelayMs: 5 * 60 * 1000,
  editSessionMs: 5 * 60 * 1000,
  awaitPollMs: 100,
  awaitMaxChunkMs: 20_000,
  waitClaimMs: 10_000,
  historyPageMax: 100,
  historyDefault: 50,
} as const;

export const APPROVAL_CARD_KINDS = ["blocking", "answer_needed", "report"] as const;
export const approvalKindSchema = z.enum(APPROVAL_CARD_KINDS);
export type ApprovalKind = z.infer<typeof approvalKindSchema>;

export const APPROVAL_CARD_STATUSES = [
  "waiting",
  "pending",
  "unread",
  "answered",
  "read",
  "canceled",
  "timed_out",
  "interrupted",
  "archived",
] as const;
export const approvalStatusSchema = z.enum(APPROVAL_CARD_STATUSES);
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;

export const APPROVAL_RESOLUTIONS = [
  "answered",
  "read",
  "canceled",
  "timed_out",
  "interrupted",
] as const;
export const approvalResolutionSchema = z.enum(APPROVAL_RESOLUTIONS);
export type ApprovalResolution = z.infer<typeof approvalResolutionSchema>;

export const approvalQuestionIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, "题目标识需为稳定 ASCII 标识");
export const approvalOptionIdSchema = approvalQuestionIdSchema;

export const approvalOptionSchema = z
  .strictObject({
    id: approvalOptionIdSchema,
    label: z.string().trim().min(1).max(200).optional(),
    html: z.string().min(1).max(APPROVAL_CARD_LIMITS.htmlMax).optional(),
  })
  .refine((option) => option.label !== undefined || option.html !== undefined, {
    message: "选项至少需要 label 或自定义 HTML",
  });
export type ApprovalOption = z.infer<typeof approvalOptionSchema>;

export const approvalQuestionTypeSchema = z.enum([
  "single_choice",
  "multi_choice",
  "short_text",
  "long_text",
]);
export type ApprovalQuestionType = z.infer<typeof approvalQuestionTypeSchema>;

export const approvalQuestionSchema = z
  .strictObject({
    id: approvalQuestionIdSchema,
    type: approvalQuestionTypeSchema,
    html: z.string().trim().min(1).max(APPROVAL_CARD_LIMITS.htmlMax),
    required: z.boolean().default(true),
    options: z.array(approvalOptionSchema).max(APPROVAL_CARD_LIMITS.optionsMax).optional(),
  })
  .superRefine((question, ctx) => {
    const choice = question.type === "single_choice" || question.type === "multi_choice";
    if (choice) {
      if (!question.options || question.options.length < 2) {
        ctx.addIssue({ code: "custom", path: ["options"], message: "选择题至少需要两个选项" });
        return;
      }
      const ids = new Set<string>();
      for (const [index, option] of question.options.entries()) {
        if (ids.has(option.id))
          ctx.addIssue({
            code: "custom",
            path: ["options", index, "id"],
            message: "选项 ID 必须唯一",
          });
        ids.add(option.id);
      }
    } else if (question.options && question.options.length > 0) {
      ctx.addIssue({ code: "custom", path: ["options"], message: "文本题不能带选项" });
    }
  });
export type ApprovalQuestion = z.infer<typeof approvalQuestionSchema>;
export const approvalQuestionsSchema = z
  .array(approvalQuestionSchema)
  .max(APPROVAL_CARD_LIMITS.questionsMax)
  .superRefine((questions, ctx) => {
    const ids = new Set<string>();
    for (const [index, question] of questions.entries()) {
      if (ids.has(question.id))
        ctx.addIssue({
          code: "custom",
          path: [index, "id"],
          message: "题目 ID 必须唯一",
        });
      ids.add(question.id);
    }
  });

export const approvalAnswerValueSchema = z.union([
  z.string().max(APPROVAL_CARD_LIMITS.longTextMax),
  z.array(z.string().max(200)).max(APPROVAL_CARD_LIMITS.optionsMax),
  z.null(),
]);
export const approvalAnswerItemSchema = z.strictObject({
  questionId: approvalQuestionIdSchema,
  value: approvalAnswerValueSchema,
});
export type ApprovalAnswerItem = z.infer<typeof approvalAnswerItemSchema>;
export const approvalAnswersSchema = z.array(approvalAnswerItemSchema);

/** 整卡答案校验：类型匹配、必填、选项存在、无重复或未知题目。 */
export function validateApprovalAnswers(
  questions: readonly ApprovalQuestion[],
  answers: readonly ApprovalAnswerItem[],
): { ok: true; answers: ApprovalAnswerItem[] } | { ok: false; message: string } {
  const byId = new Map(questions.map((question) => [question.id, question]));
  const seen = new Set<string>();
  if (answers.length !== questions.length)
    return { ok: false, message: "一次提交必须回答整个条目" };
  const normalized: ApprovalAnswerItem[] = [];
  for (const item of answers) {
    const question = byId.get(item.questionId);
    if (!question) return { ok: false, message: `未知题目：${item.questionId}` };
    if (seen.has(item.questionId)) return { ok: false, message: `题目重复：${item.questionId}` };
    seen.add(item.questionId);
    const value = item.value;
    const emptyText = value === null || (typeof value === "string" && value.trim() === "");
    const emptyMulti = Array.isArray(value) && value.length === 0;
    if (question.required && (emptyText || value === null || emptyMulti))
      return { ok: false, message: `题目必填：${question.id}` };
    if (question.type === "short_text" || question.type === "long_text") {
      if (value !== null && typeof value !== "string")
        return { ok: false, message: `文本题答案必须是字符串：${question.id}` };
      const max =
        question.type === "short_text"
          ? APPROVAL_CARD_LIMITS.shortTextMax
          : APPROVAL_CARD_LIMITS.longTextMax;
      if (typeof value === "string" && value.length > max)
        return { ok: false, message: `文本过长：${question.id}` };
      normalized.push({ questionId: question.id, value: value ?? "" });
      continue;
    }
    const optionIds = new Set((question.options ?? []).map((option) => option.id));
    if (question.type === "single_choice") {
      if (value === null || value === "") {
        normalized.push({ questionId: question.id, value: null });
        continue;
      }
      if (typeof value !== "string" || !optionIds.has(value))
        return { ok: false, message: `选项不存在：${question.id}` };
      normalized.push({ questionId: question.id, value });
    } else {
      if (!Array.isArray(value))
        return { ok: false, message: `多选题答案必须是数组：${question.id}` };
      const unique = new Set(value);
      if (unique.size !== value.length) return { ok: false, message: `选项重复：${question.id}` };
      if ([...unique].some((entry) => !optionIds.has(entry)))
        return { ok: false, message: `选项不存在：${question.id}` };
      normalized.push({ questionId: question.id, value: [...value] });
    }
  }
  if (seen.size !== questions.length) return { ok: false, message: "答案缺少题目" };
  return { ok: true, answers: normalized };
}

export const approvalCreateInputSchema = z
  .strictObject({
    kind: approvalKindSchema,
    title: z.string().trim().min(1).max(APPROVAL_CARD_LIMITS.titleMax),
    description: z.string().trim().max(APPROVAL_CARD_LIMITS.descriptionMax).optional(),
    questions: approvalQuestionsSchema.optional(),
    /** 可选的系统事件来源：用于让 Inbox 中的决定回到触发它的授权事件。 */
    systemEventId: z.string().regex(appIdPattern(ID_PREFIXES.systemEvent)).optional(),
    deadlineAt: z.iso.datetime().optional(),
    timeoutMessage: z.string().trim().min(1).max(APPROVAL_CARD_LIMITS.timeoutMessageMax).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === "report") {
      if (value.questions && value.questions.length > 0)
        ctx.addIssue({ code: "custom", path: ["questions"], message: "只读报告不能带题目" });
      if (value.deadlineAt || value.timeoutMessage)
        ctx.addIssue({ code: "custom", path: ["deadlineAt"], message: "只读报告不支持超时" });
      return;
    }
    if (!value.questions || value.questions.length === 0)
      ctx.addIssue({ code: "custom", path: ["questions"], message: "该条目至少需要一道题目" });
    if (value.kind === "answer_needed" && (value.deadlineAt || value.timeoutMessage))
      ctx.addIssue({ code: "custom", path: ["deadlineAt"], message: "只有阻塞条目支持超时" });
    if (value.timeoutMessage && !value.deadlineAt)
      ctx.addIssue({ code: "custom", path: ["timeoutMessage"], message: "超时提示需要截止时间" });
  });
export type ApprovalCreateInput = z.infer<typeof approvalCreateInputSchema>;

export const approvalCardCreateToolInputSchema = approvalCreateInputSchema.extend({
  wait: z.boolean().optional(),
});

export const approvalAwaitToolInputSchema = z.strictObject({
  cardId: z.string().regex(appIdPattern(ID_PREFIXES.approvalCard)),
});
export const approvalAwaitInputSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  cardId: z.string().regex(appIdPattern(ID_PREFIXES.approvalCard)),
  waitMs: z.number().int().min(0).max(30_000).optional(),
});

export const approvalGetInputSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  cardId: z.string().regex(appIdPattern(ID_PREFIXES.approvalCard)),
});
export const approvalGetToolInputSchema = approvalGetInputSchema.omit({ projectId: true });

export const approvalCancelInputSchema = z.strictObject({
  projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
  cardId: z.string().regex(appIdPattern(ID_PREFIXES.approvalCard)),
  reason: z.string().trim().min(1).max(500).optional(),
});
export const approvalCancelToolInputSchema = approvalCancelInputSchema.omit({ projectId: true });

export const approvalMutateInputSchema = z.discriminatedUnion("action", [
  approvalCreateInputSchema.extend({
    projectId: z.string().regex(appIdPattern(ID_PREFIXES.project)),
    action: z.literal("create"),
    wait: z.boolean().optional(),
  }),
  approvalAwaitInputSchema.extend({ action: z.literal("await") }),
  approvalGetInputSchema.extend({ action: z.literal("get") }),
  approvalCancelInputSchema.extend({ action: z.literal("cancel") }),
]);

const cardIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.approvalCard));
const projectIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.project));
const chatIdSchema = z.string().regex(appIdRefPattern(ID_PREFIXES.chat, ID_PREFIXES.collab));
const messageIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.message));
const editSessionIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.approvalEditSession));

export const approvalSubmitInputSchema = z
  .strictObject({
    cardId: cardIdSchema,
    expectedRevision: z.number().int().min(0),
    answers: approvalAnswersSchema,
    editSessionId: editSessionIdSchema.optional(),
  })
  .refine((value) => value.expectedRevision === 0 || value.editSessionId !== undefined, {
    message: "修正答案需要编辑会话",
    path: ["editSessionId"],
  });
export type ApprovalSubmitInput = z.infer<typeof approvalSubmitInputSchema>;

export const approvalStartEditInputSchema = z.strictObject({
  cardId: cardIdSchema,
  expectedRevision: z.number().int().min(1),
});
export const approvalEditActionInputSchema = z.strictObject({
  cardId: cardIdSchema,
  editSessionId: editSessionIdSchema,
});
export const approvalHumanCancelInputSchema = z.strictObject({
  cardId: cardIdSchema,
  expectedStateRevision: z.number().int().min(1).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});
export const approvalMarkReadInputSchema = z.strictObject({ cardId: cardIdSchema });
export const approvalDashboardInputSchema = z.strictObject({ projectId: projectIdSchema });
export const approvalHistoryInputSchema = z.strictObject({
  projectId: projectIdSchema,
  limit: z.number().int().min(1).max(APPROVAL_CARD_LIMITS.historyPageMax).optional(),
  cursor: z.string().max(128).optional(),
});
export const approvalCardDetailInputSchema = z.strictObject({ cardId: cardIdSchema });
export const approvalSourceWindowInputSchema = z
  .strictObject({
    cardId: cardIdSchema,
    before: z.string().regex(/^\d+$/).optional(),
    after: z.string().regex(/^\d+$/).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .refine((value) => !(value.before && value.after), {
    message: "before 与 after 不能同时给出",
    path: ["before"],
  });

export const approvalAuthorSchema = z.strictObject({
  profileId: z.string().min(1),
  profileName: z.string(),
  instanceId: z.string().min(1),
  runId: z.string().min(1),
});

export const approvalEditSessionViewSchema = z.strictObject({
  id: editSessionIdSchema,
  userId: z.string().min(1),
  startedAt: z.iso.datetime(),
  lastActivityAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  baseRevision: z.number().int().min(1),
});
export type ApprovalEditSessionView = z.infer<typeof approvalEditSessionViewSchema>;

export const approvalRevisionViewSchema = z.strictObject({
  id: z.string().regex(appIdPattern(ID_PREFIXES.approvalAnswer)),
  revision: z.number().int().min(1),
  answers: approvalAnswersSchema,
  submittedBy: z.string().min(1),
  submittedAt: z.iso.datetime(),
  messageId: messageIdSchema.nullable(),
  editSessionId: editSessionIdSchema.nullable(),
});
export type ApprovalRevisionView = z.infer<typeof approvalRevisionViewSchema>;

export const approvalCardViewSchema = z.strictObject({
  id: cardIdSchema,
  projectId: projectIdSchema,
  chatId: chatIdSchema,
  systemEventId: z.string().nullable(),
  anchorMessageId: messageIdSchema,
  kind: approvalKindSchema,
  status: approvalStatusSchema,
  resolution: approvalResolutionSchema.nullable(),
  title: z.string(),
  description: z.string(),
  questions: approvalQuestionsSchema,
  timeoutMessage: z.string().nullable(),
  deadlineAt: z.iso.datetime().nullable(),
  author: approvalAuthorSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
  archiveAt: z.iso.datetime().nullable(),
  archivedAt: z.iso.datetime().nullable(),
  stateRevision: z.number().int().min(1),
  latestAnswerRevision: z.number().int().min(0),
  latestAnswers: approvalAnswersSchema.nullable(),
  read: z.boolean(),
  hiddenFromDashboard: z.boolean(),
  canceledAt: z.iso.datetime().nullable(),
  canceledByKind: z.enum(["human", "agent"]).nullable(),
  canceledById: z.string().nullable(),
  cancelReason: z.string().nullable(),
  interruptedReason: z.string().nullable(),
  interruptedByMessageId: messageIdSchema.nullable(),
  editSession: approvalEditSessionViewSchema.nullable(),
});
export type ApprovalCardView = z.infer<typeof approvalCardViewSchema>;

export const approvalCardDetailSchema = approvalCardViewSchema.extend({
  revisions: z.array(approvalRevisionViewSchema),
});
export type ApprovalCardDetail = z.infer<typeof approvalCardDetailSchema>;

export const approvalCountsSchema = z.strictObject({
  unreadCards: z.number().int().min(0),
  blockingPending: z.number().int().min(0),
  blockingUnread: z.number().int().min(0),
  nonBlockingUnread: z.number().int().min(0),
});

export const approvalDashboardSchema = z.strictObject({
  projectId: projectIdSchema,
  generatedAt: z.iso.datetime(),
  blocking: z.array(approvalCardViewSchema),
  nonBlocking: z.array(approvalCardViewSchema),
  recent: z.array(approvalCardViewSchema),
  counts: approvalCountsSchema,
});
export type ApprovalDashboard = z.infer<typeof approvalDashboardSchema>;

export const approvalCapsuleSchema = z.strictObject({
  projectId: projectIdSchema,
  generatedAt: z.iso.datetime(),
  items: z.array(approvalCardViewSchema),
  pendingCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
});
export type ApprovalCapsule = z.infer<typeof approvalCapsuleSchema>;

export const approvalHistorySchema = z.strictObject({
  projectId: projectIdSchema,
  items: z.array(approvalCardViewSchema),
  nextCursor: z.string().nullable(),
});
export type ApprovalHistory = z.infer<typeof approvalHistorySchema>;

export const approvalSourceWindowSchema = z.strictObject({
  cardId: cardIdSchema,
  chatId: chatIdSchema,
  anchorMessageId: messageIdSchema,
  window: z.strictObject({
    messages: z.array(messageSchema),
    tailCursor: z.string().nullable(),
    olderCursor: z.string().nullable(),
    hasOlder: z.boolean(),
    hasNewer: z.boolean(),
  }),
});

export type ApprovalSourceWindow = z.infer<typeof approvalSourceWindowSchema>;

export const approvalBlockingOutcomeSchema = z.strictObject({
  resolution: z.enum(["answered", "canceled", "timed_out", "interrupted"]),
  status: z.enum(["answered", "canceled", "timed_out", "interrupted", "archived"]),
  answerRevision: z.number().int().min(0),
  answers: approvalAnswersSchema.nullable(),
  timeoutMessage: z.string().nullable(),
  cancelReason: z.string().nullable(),
  interruptedReason: z.string().nullable(),
  resolvedAt: z.iso.datetime(),
  deliveredVia: z.enum(["tool_result", "chat_input"]).nullable(),
  deduplicated: z.boolean(),
});
export type ApprovalBlockingOutcome = z.infer<typeof approvalBlockingOutcomeSchema>;

export const approvalCreateResponseSchema = z.strictObject({
  projectId: projectIdSchema,
  cardId: cardIdSchema,
  chatId: chatIdSchema,
  anchorMessageId: messageIdSchema,
  kind: approvalKindSchema,
  status: approvalStatusSchema,
  deadlineAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

export const approvalAwaitResponseSchema = z.strictObject({
  projectId: projectIdSchema,
  cardId: cardIdSchema,
  status: approvalStatusSchema,
  waiting: z.boolean(),
  outcome: approvalBlockingOutcomeSchema.nullable(),
});
export type ApprovalAwaitResponse = z.infer<typeof approvalAwaitResponseSchema>;

export const approvalGetResponseSchema = z.strictObject({
  projectId: projectIdSchema,
  cardId: cardIdSchema,
  view: approvalCardDetailSchema,
});

export const approvalCancelResponseSchema = z.strictObject({
  projectId: projectIdSchema,
  cardId: cardIdSchema,
  status: approvalStatusSchema,
  canceledAt: z.iso.datetime().nullable(),
  hiddenFromDashboard: z.boolean(),
});

export function isApprovalQuestionChoice(question: ApprovalQuestion): boolean {
  return question.type === "single_choice" || question.type === "multi_choice";
}

export function newApprovalCardId(): string {
  return newId(ID_PREFIXES.approvalCard);
}

export type { ApprovalCardMessageRef };

export const approvalToolInputSchemas = {
  sprout_approval_create: approvalCardCreateToolInputSchema,
  sprout_approval_await: approvalAwaitToolInputSchema,
  sprout_approval_get: approvalGetToolInputSchema,
  sprout_approval_cancel: approvalCancelToolInputSchema,
};
export type ApprovalToolName = keyof typeof approvalToolInputSchemas;
