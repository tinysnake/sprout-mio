import { useEffect, useRef, useState } from "react";
import type { AgentModelTestOutcome, ThinkingLevel } from "../../contracts/agent-model";
import type { AppResult } from "../../contracts/result";
import { AgentEffortField } from "./agent-effort-field";
import { AgentModelField } from "./agent-model-field";
import type { AgentModelCatalogView } from "./agent-model-field";

export type AgentSideModelValue = {
  model: string;
  effort: string;
};

/**
 * 一侧（工作侧或对话侧）的模型与思考强度字段。两侧共用同一份模型目录与测试入口，
 * 但各自维护输入中的草稿状态和思考强度提示，互不串扰。
 */
export function AgentSideModelFields({
  idPrefix,
  modelLabel,
  effortLabel,
  modelPlaceholder,
  modelHint,
  effortEmptyLabel,
  resetKey,
  value,
  initial,
  disabled,
  modelError,
  effortError,
  catalog,
  onRetryModels,
  testModel,
  onChange,
}: {
  idPrefix: string;
  modelLabel: string;
  effortLabel: string;
  modelPlaceholder: string;
  modelHint: string;
  effortEmptyLabel?: string;
  resetKey: string;
  value: AgentSideModelValue;
  initial: AgentSideModelValue;
  disabled: boolean;
  modelError?: string;
  effortError?: string;
  catalog: AgentModelCatalogView;
  onRetryModels: () => void;
  testModel: (model: string) => Promise<AppResult<AgentModelTestOutcome>>;
  onChange: (next: AgentSideModelValue) => void;
}) {
  const [editing, setEditingState] = useState(false);
  const editingRef = useRef(false);
  const [effortHint, setEffortHint] = useState("");
  const valueRef = useRef(value);
  valueRef.current = value;
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const resetRef = useRef(resetKey);

  useEffect(() => {
    if (resetRef.current === resetKey) return;
    resetRef.current = resetKey;
    editingRef.current = false;
    setEditingState(false);
    setEffortHint("");
  }, [resetKey]);

  function updateEditing(next: boolean) {
    editingRef.current = next;
    setEditingState(next);
  }

  function emit(next: AgentSideModelValue) {
    valueRef.current = next;
    onChange(next);
  }

  function changeModelInput(next: string) {
    emit({ ...valueRef.current, model: next });
    updateEditing(true);
    setEffortHint("");
  }

  function applyModelCommit(raw: string, force: boolean) {
    if (!force && !editingRef.current) return;
    const previous = valueRef.current;
    const trimmed = raw.trim();
    let nextEffort = previous.effort;
    let hint = "";
    if (trimmed === "") {
      nextEffort = "";
    } else if (catalogRef.current.status === "ready") {
      const matched = catalogRef.current.models.find((model) => model.value === trimmed);
      if (!matched) {
        nextEffort = "";
      } else if (
        previous.effort !== "" &&
        !matched.efforts.includes(previous.effort as ThinkingLevel)
      ) {
        nextEffort = "";
        hint = `此模型不支持 ${previous.effort}，已恢复默认。`;
      }
    }
    emit({ model: raw, effort: nextEffort });
    updateEditing(false);
    setEffortHint(hint);
  }

  function commitTypedModel(next: string) {
    applyModelCommit(next, false);
  }

  function chooseModel(next: string) {
    applyModelCommit(next, true);
  }

  function clearModel() {
    applyModelCommit("", true);
  }

  function restoreModel() {
    applyModelCommit(initial.model, true);
  }

  function chooseEffort(next: string) {
    emit({ ...valueRef.current, effort: next });
    setEffortHint("");
  }

  const trimmedModel = value.model.trim();
  const matchedModel =
    catalog.status === "ready"
      ? catalog.models.find((model) => model.value === trimmedModel)
      : undefined;
  const effortOptions = matchedModel?.efforts;
  const effortUnsupported = Boolean(
    effortOptions && value.effort !== "" && !effortOptions.includes(value.effort as ThinkingLevel),
  );
  const effortInvalid = !editing && effortUnsupported;
  const displayedEffort = effortOptions && (!editing || !effortUnsupported) ? value.effort : "";
  let effortHintText = "";
  if (!editing) {
    if (catalog.status === "ready" && matchedModel) {
      if (effortInvalid) effortHintText = `此模型不支持 ${value.effort}，请改选。`;
      else if (effortHint !== "") effortHintText = effortHint;
    } else if (catalog.status === "ready" && trimmedModel !== "") {
      effortHintText = effortHint || "未找到此模型的思考强度。";
    } else if (effortHint !== "") {
      effortHintText = effortHint;
    }
  }

  return (
    <>
      <AgentModelField
        idPrefix={`${idPrefix}-model`}
        label={modelLabel}
        value={value.model}
        initial={initial.model}
        placeholder={modelPlaceholder}
        hint={modelHint}
        disabled={disabled}
        error={modelError}
        catalog={catalog}
        onInputChange={changeModelInput}
        onCommit={commitTypedModel}
        onSelect={chooseModel}
        onClear={clearModel}
        onRestore={restoreModel}
        onRetryModels={onRetryModels}
        testModel={testModel}
      />
      <AgentEffortField
        idPrefix={`${idPrefix}-effort`}
        label={effortLabel}
        displayedValue={displayedEffort}
        emptyLabel={effortEmptyLabel}
        options={effortOptions}
        hint={effortHintText || undefined}
        invalid={effortInvalid}
        disabled={disabled}
        error={effortError}
        onValueChange={chooseEffort}
      />
    </>
  );
}
