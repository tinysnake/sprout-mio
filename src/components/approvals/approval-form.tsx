import { cn } from "cn";
import type { ApprovalQuestion } from "../../contracts/approval-card";
import { ApprovalHtmlFrame } from "./approval-html";
import {
  approvalQuestionKindLabel,
  isChoiceQuestion,
  type ApprovalDraft,
} from "./approval-format";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export function ApprovalForm({
  questions,
  draft,
  onDraftChange,
  readOnly = false,
  idPrefix,
}: {
  questions: readonly ApprovalQuestion[];
  draft: ApprovalDraft;
  onDraftChange?: (next: ApprovalDraft) => void;
  readOnly?: boolean;
  idPrefix: string;
}) {
  return (
    <div data-testid="approval-form" className="grid gap-4">
      {questions.map((question, index) => {
        const name = `${idPrefix}-question-${question.id}`;
        const raw = draft[question.id];
        const choice = isChoiceQuestion(question);
        return (
          <fieldset
            key={question.id}
            data-testid="approval-question"
            data-question-id={question.id}
            data-question-type={question.type}
            className="m-0 min-w-0 border-0 p-0"
          >
            <legend className="mb-1.5 flex w-full items-baseline gap-2 p-0 text-[13px] font-medium">
              <span>题目 {index + 1}</span>
              <span className="text-[10px] font-normal text-muted-foreground">
                {approvalQuestionKindLabel(question.type)}
                {question.required ? " · 必答" : " · 选答"}
              </span>
            </legend>
            <ApprovalHtmlFrame
              source={question.html}
              title={`题目 ${index + 1} 的说明`}
              height={question.html.length > 180 ? 132 : 88}
            />
            {choice ? (
              <div
                data-testid="approval-options"
                role={question.type === "single_choice" ? "radiogroup" : "group"}
                aria-label={`题目 ${index + 1} 选项`}
                className="mt-1.5 grid gap-1"
              >
                {(question.options ?? []).map((option) => {
                  const checked =
                    question.type === "single_choice"
                      ? raw === option.id
                      : Array.isArray(raw) && raw.includes(option.id);
                  return (
                    <label
                      key={option.id}
                      data-testid="approval-option"
                      data-option-id={option.id}
                      className={cn(
                        "flex min-h-8.5 cursor-pointer items-center gap-2 rounded-control border px-2 py-1 text-[12px] transition-colors max-desktop:min-h-11",
                        checked
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-input hover:bg-hover",
                        readOnly && "cursor-default hover:bg-transparent",
                      )}
                    >
                      <input
                        data-testid="approval-option-input"
                        type={question.type === "single_choice" ? "radio" : "checkbox"}
                        name={name}
                        value={option.id}
                        checked={checked}
                        disabled={readOnly}
                        onChange={(event) => {
                          if (readOnly || !onDraftChange) return;
                          if (question.type === "single_choice") {
                            onDraftChange({ ...draft, [question.id]: option.id });
                            return;
                          }
                          const current = Array.isArray(raw) ? raw : [];
                          const next = event.target.checked
                            ? [...current, option.id]
                            : current.filter((entry) => entry !== option.id);
                          onDraftChange({ ...draft, [question.id]: next });
                        }}
                        className="m-0 size-4 shrink-0 accent-primary"
                      />
                      {option.html ? (
                        <ApprovalHtmlFrame
                          source={option.html}
                          title={`选项 ${option.label ?? option.id}`}
                          height={40}
                          compact
                        />
                      ) : (
                        <span className="min-w-0 break-words">{option.label ?? option.id}</span>
                      )}
                    </label>
                  );
                })}
              </div>
            ) : question.type === "short_text" ? (
              <Input
                data-testid="approval-text-input"
                aria-label={`题目 ${index + 1} 回答`}
                name={name}
                value={typeof raw === "string" ? raw : ""}
                readOnly={readOnly}
                maxLength={500}
                placeholder="填写简短回答"
                onChange={(event) => {
                  if (readOnly || !onDraftChange) return;
                  onDraftChange({ ...draft, [question.id]: event.target.value });
                }}
                className="mt-1.5"
              />
            ) : (
              <Textarea
                data-testid="approval-text-input"
                aria-label={`题目 ${index + 1} 回答`}
                name={name}
                rows={5}
                value={typeof raw === "string" ? raw : ""}
                readOnly={readOnly}
                maxLength={8000}
                placeholder="填写详细回答"
                onChange={(event) => {
                  if (readOnly || !onDraftChange) return;
                  onDraftChange({ ...draft, [question.id]: event.target.value });
                }}
                className="mt-1.5"
              />
            )}
          </fieldset>
        );
      })}
    </div>
  );
}
