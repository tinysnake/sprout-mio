import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { AgentProfile, AgentResult } from "../../contracts/agent";
import type {
  AgentModelCatalogState,
  AgentModelTestOutcome,
  ThinkingLevel,
} from "../../contracts/agent-model";
import type { FieldErrors } from "../../contracts/project";
import type { AppError, AppResult } from "../../contracts/result";
import { toAppError } from "../../contracts/result";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { SettingsSection } from "../project/settings-section";
import { ResultError } from "../project/result-error";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { AgentEffortField } from "./agent-effort-field";
import { AgentModelField } from "./agent-model-field";
import type { AgentModelCatalogView } from "./agent-model-field";

/** 可编辑字段的草稿；空字符串表示「使用宿主默认」，与契约里的 null 对应。 */
export type AgentProfileDraft = {
  name: string;
  jobTitle: string;
  description: string;
  persona: string;
  model: string;
  effort: string;
};

export function draftFromProfile(profile: AgentProfile): AgentProfileDraft {
  return {
    name: profile.name,
    jobTitle: profile.jobTitle ?? "",
    description: profile.description ?? "",
    persona: profile.persona,
    model: profile.model ?? "",
    effort: profile.effort ?? "",
  };
}

function sameDraft(left: AgentProfileDraft, right: AgentProfileDraft) {
  return (
    left.name === right.name &&
    left.jobTitle === right.jobTitle &&
    left.description === right.description &&
    left.persona === right.persona &&
    left.model === right.model &&
    left.effort === right.effort
  );
}

function catalogViewFromResult(result: AppResult<AgentModelCatalogState>): AgentModelCatalogView {
  if (result.ok && result.data.state === "ready") {
    return { status: "ready", models: result.data.models };
  }
  return { status: "error" };
}

/**
 * profile 编辑表单。保存写入下一轮快照：这里只提示语义，不假装当前轮已读到新配置。
 * 保存按钮在没有改动时禁用；失败保留草稿，成功后才提示已保存。
 */
export function AgentProfileEditor({
  profile,
  initialCatalog,
  loadModels,
  testModel,
  submit,
  onSaved,
}: {
  profile: AgentProfile;
  initialCatalog: AppResult<AgentModelCatalogState>;
  loadModels: () => Promise<AppResult<AgentModelCatalogState>>;
  testModel: (model: string) => Promise<AppResult<AgentModelTestOutcome>>;
  submit: (draft: AgentProfileDraft) => Promise<AgentResult<AgentProfile>>;
  onSaved: () => void;
}) {
  const initial = draftFromProfile(profile);
  const [draft, setDraft] = useState<AgentProfileDraft>(initial);
  const draftRef = useRef(draft);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [catalog, setCatalog] = useState<AgentModelCatalogView>(() =>
    catalogViewFromResult(initialCatalog),
  );
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const catalogRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const [modelEditing, setModelEditingState] = useState(false);
  const modelEditingRef = useRef(false);
  const [effortHint, setEffortHint] = useState("");
  // 同步标记以 profile 身份为主键：两个 profile 可能恰好同 timestamp，
  // 只有「同一个 profile 的新事实」才回灌草稿，换了对象就整体重新开始。
  const synced = useRef({ id: profile.id, updatedAt: profile.updatedAt });
  const currentId = useRef(profile.id);
  currentId.current = profile.id;

  function replaceDraft(next: AgentProfileDraft) {
    draftRef.current = next;
    setDraft(next);
  }

  function updateModelEditing(next: boolean) {
    modelEditingRef.current = next;
    setModelEditingState(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      catalogRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const sameObject = synced.current.id === profile.id;
    if (sameObject && synced.current.updatedAt === profile.updatedAt) return;
    synced.current = { id: profile.id, updatedAt: profile.updatedAt };
    replaceDraft(draftFromProfile(profile));
    updateModelEditing(false);
    setEffortHint("");
    if (!sameObject) {
      setSaved(false);
      setError(null);
      setFieldErrors({});
    }
  }, [profile]);

  const dirty = !sameDraft(draft, initial);

  function change(field: keyof AgentProfileDraft, value: string) {
    replaceDraft({ ...draftRef.current, [field]: value });
    setSaved(false);
    setError(null);
  }

  function changeModelInput(value: string) {
    replaceDraft({ ...draftRef.current, model: value });
    updateModelEditing(true);
    setEffortHint("");
    setSaved(false);
    setError(null);
  }

  function applyModelCommit(value: string, force: boolean) {
    if (!force && !modelEditingRef.current) return;
    const previous = draftRef.current;
    const trimmed = value.trim();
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
    replaceDraft({ ...previous, model: value, effort: nextEffort });
    updateModelEditing(false);
    setEffortHint(hint);
    setSaved(false);
    setError(null);
  }

  function commitTypedModel(value: string) {
    applyModelCommit(value, false);
  }

  function chooseModel(value: string) {
    applyModelCommit(value, true);
  }

  function clearModel() {
    applyModelCommit("", true);
  }

  function restoreModel() {
    applyModelCommit(initial.model, true);
  }

  function chooseEffort(value: string) {
    replaceDraft({ ...draftRef.current, effort: value });
    setEffortHint("");
    setSaved(false);
    setError(null);
  }

  async function retryModels() {
    if (catalogRef.current.status === "loading") return;
    const token = ++catalogRequestRef.current;
    setCatalog({ status: "loading" });
    try {
      const result = await loadModels();
      if (!mountedRef.current || catalogRequestRef.current !== token) return;
      setCatalog(catalogViewFromResult(result));
    } catch {
      if (!mountedRef.current || catalogRequestRef.current !== token) return;
      setCatalog({ status: "error" });
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (modelEditingRef.current) applyModelCommit(draftRef.current.model, true);
    const submitted = { ...draftRef.current };
    if (pending || sameDraft(submitted, initial)) return;
    setPending(true);
    setError(null);
    setSaved(false);
    setFieldErrors({});
    const targetId = profile.id;
    try {
      const result = await submit(submitted);
      // 已切到另一个 profile 时，旧请求的结果不能再写到新对象上。
      if (currentId.current !== targetId) return;
      if (!result.ok) {
        setError(result.error);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      setSaved(true);
      onSaved();
    } catch (cause) {
      if (currentId.current !== targetId) return;
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      if (currentId.current === targetId) setPending(false);
    }
  }

  const trimmedModel = draft.model.trim();
  const matchedModel =
    catalog.status === "ready"
      ? catalog.models.find((model) => model.value === trimmedModel)
      : undefined;
  const effortOptions = matchedModel?.efforts;
  const effortUnsupported = Boolean(
    effortOptions && draft.effort !== "" && !effortOptions.includes(draft.effort as ThinkingLevel),
  );
  const effortInvalid = !modelEditing && effortUnsupported;
  const displayedEffort =
    effortOptions && (!modelEditing || !effortUnsupported) ? draft.effort : "";
  let effortHintText = "";
  if (!modelEditing) {
    if (catalog.status === "ready" && matchedModel) {
      if (effortInvalid) effortHintText = `此模型不支持 ${draft.effort}，请改选。`;
      else if (effortHint !== "") effortHintText = effortHint;
    } else if (catalog.status === "ready" && trimmedModel !== "") {
      effortHintText = effortHint || "未找到此模型的思考强度。";
    } else if (effortHint !== "") {
      effortHintText = effortHint;
    }
  }

  return (
    <SettingsSection
      title="职位与人设"
      description={
        <span data-testid="agent-edit-note">
          修改后由下一轮运行生效；当前轮与历史回复保留原上下文。
        </span>
      }
    >
      {" "}
      <form
        onSubmit={handleSubmit}
        aria-busy={pending}
        className="flex max-w-[40rem] flex-col gap-5"
      >
        <Field label="名称" htmlFor="agent-edit-name" error={fieldErrors.name}>
          <Input
            id="agent-edit-name"
            data-testid="agent-edit-name"
            value={draft.name}
            maxLength={80}
            disabled={pending}
            onChange={(event) => change("name", event.target.value)}
          />
        </Field>
        <Field
          label="职位"
          htmlFor="agent-edit-job-title"
          hint={`可留空，最多 40 字；只用于展示分工，不承载权限语义。${draft.jobTitle.length} / 40`}
          error={fieldErrors.jobTitle}
        >
          <Input
            id="agent-edit-job-title"
            data-testid="agent-edit-job-title"
            value={draft.jobTitle}
            maxLength={40}
            disabled={pending}
            onChange={(event) => change("jobTitle", event.target.value)}
          />
        </Field>
        <Field
          label="工作描述"
          htmlFor="agent-edit-description"
          hint={`可留空，最多 500 字；说明擅长什么、边界在哪，供 lead 按描述选人。下一轮 run 才会使用新的工作描述。${draft.description.length} / 500`}
          error={fieldErrors.description}
        >
          <Textarea
            id="agent-edit-description"
            data-testid="agent-edit-description"
            value={draft.description}
            rows={4}
            maxLength={500}
            disabled={pending}
            onChange={(event) => change("description", event.target.value)}
          />
        </Field>
        <Field
          label="人设"
          htmlFor="agent-edit-persona"
          hint={`下一轮 run 才会使用新的人设。${draft.persona.length} / 2000`}
          error={fieldErrors.persona}
        >
          <Textarea
            id="agent-edit-persona"
            data-testid="agent-edit-persona"
            value={draft.persona}
            rows={7}
            maxLength={2000}
            disabled={pending}
            onChange={(event) => change("persona", event.target.value)}
          />
        </Field>
        <div className="@container">
          <div className="grid grid-cols-1 gap-x-5 gap-y-3.5 @min-[530px]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
            <AgentModelField
              label={profile.chatSideEnabled ? "对话侧模型" : "model"}
              value={draft.model}
              initial={initial.model}
              disabled={pending}
              error={fieldErrors.model}
              catalog={catalog}
              onInputChange={changeModelInput}
              onCommit={commitTypedModel}
              onSelect={chooseModel}
              onClear={clearModel}
              onRestore={restoreModel}
              onRetryModels={() => void retryModels()}
              testModel={testModel}
            />
            <AgentEffortField
              label={profile.chatSideEnabled ? "对话侧思考强度" : "effort"}
              displayedValue={displayedEffort}
              options={effortOptions}
              hint={effortHintText || undefined}
              invalid={effortInvalid}
              disabled={pending}
              error={fieldErrors.effort}
              onValueChange={chooseEffort}
            />
          </div>
        </div>
        {error && <ResultError error={error} testId="agent-edit-error" />}
        <div className="flex items-center gap-3.5">
          <Button type="submit" data-testid="agent-edit-save" loading={pending} disabled={!dirty}>
            {pending ? "正在保存…" : "保存"}
          </Button>
          {saved && (
            <span
              role="status"
              data-testid="agent-edit-saved"
              className="text-xs text-muted-foreground"
            >
              已保存，下一轮生效。
            </span>
          )}
        </div>
      </form>
    </SettingsSection>
  );
}
