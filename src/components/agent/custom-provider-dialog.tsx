import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Pencil, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import type { FieldErrors } from "../../contracts/project";
import {
  isValidPiBaseUrl,
  PI_CUSTOM_MODEL_LIMIT,
  PI_THINKING_LEVELS,
  savePiCustomProviderInput,
  thinkingLevelMapFromLevels,
  thinkingLevelsFromMap,
  type PiCustomProvider,
  type PiCustomProviderApi,
  type PiProviderState,
  type PiThinkingLevel,
  type SavePiCustomProviderInput,
} from "../../contracts/pi-provider";
import type { AppError } from "../../contracts/result";
import { fuzzySubsequenceMatch } from "../../lib/fuzzy-match";
import {
  fetchPiCustomProviderModelsFn,
  savePiCustomProviderFn,
} from "../../server/functions/pi-provider";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { PI_CUSTOM_PROVIDER_API_OPTIONS, customProviderApiOption } from "./pi-provider-api";
import { ResultError } from "../project/result-error";

type ModelDraft = {
  id: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  thinkingLevels: string;
  selected: boolean;
};

type FormState = {
  id: string;
  name: string;
  api: PiCustomProviderApi;
  baseUrl: string;
  apiKey: string;
  models: ModelDraft[];
};

function requestFailure(): AppError {
  return { code: "internal", message: "请求失败，请稍后重试。", requestId: "client" };
}

function stringify(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

function formatThinkingLevels(map: PiCustomProvider["models"][number]["thinkingLevelMap"]): string {
  return thinkingLevelsFromMap(map).join(", ");
}

function parseThinkingLevels(value: string): { levels: PiThinkingLevel[]; invalid: string[] } {
  const tokens = value
    .split(/[\s,，、]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const selected = new Set<PiThinkingLevel>();
  const invalid: string[] = [];
  for (const token of tokens) {
    if ((PI_THINKING_LEVELS as readonly string[]).includes(token)) {
      selected.add(token as PiThinkingLevel);
    } else {
      invalid.push(token);
    }
  }
  return {
    levels: PI_THINKING_LEVELS.filter((level) => selected.has(level)),
    invalid,
  };
}

function initialForm(provider: PiCustomProvider | null): FormState {
  if (!provider) {
    return {
      id: "",
      name: "",
      api: "openai-completions",
      baseUrl: "",
      apiKey: "",
      models: [],
    };
  }
  return {
    id: provider.id,
    name: provider.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    apiKey: "",
    models: provider.models.map((model) => ({
      id: model.id,
      name: model.name ?? "",
      contextWindow: stringify(model.contextWindow),
      maxTokens: stringify(model.maxTokens),
      reasoning: model.reasoning ?? false,
      thinkingLevels: formatThinkingLevels(model.thinkingLevelMap),
      selected: true,
    })),
  };
}

function issuesToFieldErrors(error: {
  issues: { path: PropertyKey[]; message: string }[];
}): FieldErrors {
  const result: FieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.map((part) => String(part)).join(".");
    if (key && !result[key]) result[key] = issue.message;
  }
  return result;
}

function firstModelErrorIndex(fieldErrors: FieldErrors): number | null {
  for (const key of Object.keys(fieldErrors)) {
    const match = /^models\.(\d+)\./.exec(key);
    if (match) return Number(match[1]);
  }
  return null;
}

function hasModelErrors(fieldErrors: FieldErrors): boolean {
  return Object.keys(fieldErrors).some((key) => key === "models" || key.startsWith("models."));
}

export function CustomProviderDialog({
  provider,
  open,
  onOpenChange,
  onSaved,
}: {
  provider: PiCustomProvider | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (state: PiProviderState) => void;
}) {
  const [form, setForm] = useState<FormState>(() => initialForm(provider));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saveError, setSaveError] = useState<AppError | null>(null);
  const [saving, setSaving] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<AppError | null>(null);
  const [hasFetched, setHasFetched] = useState(false);
  const [adjustingModels, setAdjustingModels] = useState(false);
  const [editingModelIndex, setEditingModelIndex] = useState<number | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const editing = provider !== null;
  const existing = provider;
  const apiOption = customProviderApiOption(form.api);

  const visibleModels = useMemo(
    () =>
      form.models
        .map((model, index) => ({ model, index }))
        .filter(
          ({ model, index }) =>
            index === editingModelIndex ||
            !modelQuery.trim() ||
            fuzzySubsequenceMatch(modelQuery, model.id) ||
            fuzzySubsequenceMatch(modelQuery, model.name),
        ),
    [editingModelIndex, form.models, modelQuery],
  );
  const selectedModels = form.models.filter((model) => model.selected);
  const selectedCount = selectedModels.length;
  const totalCount = form.models.length;
  const allVisibleSelected =
    visibleModels.length > 0 && visibleModels.every(({ model }) => model.selected);
  const summaryText =
    selectedCount === 0
      ? `共 ${totalCount} 个模型，未选中任何模型`
      : selectedCount === totalCount
        ? hasFetched
          ? `已获取 ${totalCount} 个模型，全部选中`
          : `已配置 ${totalCount} 个模型`
        : `已选 ${selectedCount} / ${totalCount} 个模型`;

  function updateForm(patch: Partial<FormState>) {
    setForm((current) => ({ ...current, ...patch }));
    setSaveError(null);
    if ("api" in patch) setFetchError(null);
    setFieldErrors((current) => {
      let changed = false;
      const next = { ...current };
      for (const key of Object.keys(patch)) {
        if (key in next) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }

  function updateModel(index: number, patch: Partial<ModelDraft>) {
    setForm((current) => ({
      ...current,
      models: current.models.map((model, itemIndex) =>
        itemIndex === index ? { ...model, ...patch } : model,
      ),
    }));
    setFieldErrors((current) => {
      const next = { ...current };
      for (const key of Object.keys(next)) {
        if (key.startsWith(`models.${index}.`)) delete next[key];
      }
      return next;
    });
    setSaveError(null);
  }

  function addManualModel() {
    if (form.models.length >= PI_CUSTOM_MODEL_LIMIT) return;
    const index = form.models.length;
    setForm((current) => ({
      ...current,
      models: [
        ...current.models,
        {
          id: "",
          name: "",
          contextWindow: "",
          maxTokens: "",
          reasoning: false,
          thinkingLevels: "",
          selected: true,
        },
      ],
    }));
    setAdjustingModels(true);
    setEditingModelIndex(index);
    setModelQuery("");
    setFetchError(null);
  }

  function removeModel(index: number) {
    setForm((current) => ({
      ...current,
      models: current.models.filter((_, itemIndex) => itemIndex !== index),
    }));
    setEditingModelIndex((current) => {
      if (current === null) return null;
      if (current === index) return null;
      return current > index ? current - 1 : current;
    });
    setFieldErrors({});
    setSaveError(null);
  }

  function setVisibleModelsSelected(selected: boolean) {
    const visible = new Set(visibleModels.map(({ index }) => index));
    setForm((current) => ({
      ...current,
      models: current.models.map((model, index) =>
        visible.has(index) ? { ...model, selected } : model,
      ),
    }));
    setSaveError(null);
  }

  async function fetchModels() {
    const baseUrl = form.baseUrl.trim();
    const apiKey = form.apiKey.trim();
    const errors: FieldErrors = {};
    if (!baseUrl) {
      errors.baseUrl = "API Base URL 不能为空";
    } else if (!isValidPiBaseUrl(baseUrl)) {
      errors.baseUrl = "请输入有效的 http 或 https API Base URL（不能包含账号或密码）";
    }
    if (!apiKey && !existing?.hasApiKey) {
      errors.apiKey = "请填写 API Key";
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors((current) => ({ ...current, ...errors }));
      return;
    }
    setFetchingModels(true);
    setFetchError(null);
    try {
      const result = await fetchPiCustomProviderModelsFn({
        data: {
          ...(existing ? { providerId: existing.id } : {}),
          api: form.api,
          baseUrl,
          ...(apiKey ? { apiKey } : {}),
        },
      });
      if (!result.ok) {
        if (result.fieldErrors) {
          setFieldErrors((current) => ({
            ...current,
            ...result.fieldErrors,
          }));
        }
        setFetchError(result.error);
        return;
      }
      const fetched = result.data;
      setForm((current) => {
        const previousById = new Map(
          current.models
            .filter((model) => model.id.trim().length > 0)
            .map((model) => [model.id.trim(), model]),
        );
        const fetchedIds = new Set(fetched.map((model) => model.id));
        const fetchedDrafts: ModelDraft[] = fetched.map((model) => {
          const previous = previousById.get(model.id);
          return {
            id: model.id,
            name: previous?.name ? previous.name : (model.name ?? ""),
            contextWindow: previous?.contextWindow ?? stringify(model.contextWindow),
            maxTokens: previous?.maxTokens ?? stringify(model.maxTokens),
            reasoning: previous?.reasoning ?? model.reasoning ?? false,
            thinkingLevels:
              previous?.thinkingLevels || formatThinkingLevels(model.thinkingLevelMap),
            selected: previous ? previous.selected : true,
          };
        });
        const untouchedDrafts = current.models
          .filter((model) => !fetchedIds.has(model.id.trim()))
          .map((model) => ({ ...model }));
        return { ...current, models: [...fetchedDrafts, ...untouchedDrafts] };
      });
      setHasFetched(true);
      setAdjustingModels(false);
      setEditingModelIndex(null);
      setModelQuery("");
      setFieldErrors((current) => {
        let changed = false;
        const next = { ...current };
        for (const key of Object.keys(next)) {
          if (
            key === "baseUrl" ||
            key === "apiKey" ||
            key === "models" ||
            key.startsWith("models.")
          ) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : current;
      });
    } catch {
      setFetchError(requestFailure());
    } finally {
      setFetchingModels(false);
    }
  }

  async function save() {
    const levelErrors: FieldErrors = {};
    const payload: SavePiCustomProviderInput = {
      ...(existing ? { previousProviderId: existing.id } : {}),
      id: form.id.trim(),
      name: form.name.trim(),
      api: form.api,
      baseUrl: form.baseUrl.trim(),
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      models: selectedModels.map((model, index) => {
        const parsedLevels = parseThinkingLevels(model.thinkingLevels);
        if (model.reasoning && parsedLevels.invalid.length > 0) {
          levelErrors[`models.${index}.thinkingLevels`] =
            `不支持的思考档位：${parsedLevels.invalid.join(", ")}`;
        }
        const thinkingLevelMap =
          model.reasoning && parsedLevels.levels.length > 0
            ? thinkingLevelMapFromLevels(parsedLevels.levels, form.api)
            : undefined;
        return {
          id: model.id.trim(),
          ...(model.name.trim() ? { name: model.name.trim() } : {}),
          ...(model.contextWindow.trim() ? { contextWindow: model.contextWindow.trim() } : {}),
          ...(model.maxTokens.trim() ? { maxTokens: model.maxTokens.trim() } : {}),
          reasoning: model.reasoning,
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        };
      }),
    };
    const checked = savePiCustomProviderInput.safeParse(payload);
    const errors: FieldErrors = {
      ...(checked.success ? {} : issuesToFieldErrors(checked.error)),
      ...levelErrors,
    };
    if (!form.apiKey.trim() && !(editing && existing?.hasApiKey)) {
      errors.apiKey = "请填写 API Key";
    }
    if (!checked.success || Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (hasModelErrors(errors)) {
        setAdjustingModels(true);
        setModelQuery("");
        setEditingModelIndex(firstModelErrorIndex(errors));
      }
      setSaveError({
        code: "validation_failed",
        message: "请先修正表单中的问题。",
        requestId: "client",
      });
      return;
    }
    setSaving(true);
    setSaveError(null);
    setFieldErrors({});
    try {
      const result = await savePiCustomProviderFn({ data: payload });
      if (!result.ok) {
        if (result.fieldErrors) {
          setFieldErrors(result.fieldErrors);
          if (hasModelErrors(result.fieldErrors)) {
            setAdjustingModels(true);
            setModelQuery("");
            setEditingModelIndex(firstModelErrorIndex(result.fieldErrors));
          }
        }
        setSaveError(result.error);
        return;
      }
      setForm((current) => ({ ...current, apiKey: "" }));
      onSaved(result.data);
      onOpenChange(false);
    } catch {
      setSaveError(requestFailure());
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) onOpenChange(next);
      }}
    >
      <DialogContent className="w-[680px]" data-testid="pi-custom-provider-dialog">
        <DialogTitle>{editing ? "编辑自定义 Provider" : "添加自定义 Provider"}</DialogTitle>
        <DialogDescription>
          配置会写入当前账号的共享 provider 配置。API Key
          只保存到当前账号的凭据存储，不会在页面或日志中明文返回。
        </DialogDescription>

        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="grid gap-3 tablet:grid-cols-2">
            <Field
              label="Provider ID"
              hint={editing ? "Provider ID 不可修改；如需更换请删除后重新添加。" : undefined}
              error={fieldErrors.id}
            >
              <Input
                value={form.id}
                onChange={(event) => updateForm({ id: event.target.value })}
                placeholder="例如 my-openai"
                disabled={editing}
                autoComplete="off"
                spellCheck={false}
                data-testid="pi-custom-provider-id-input"
              />
            </Field>
            <Field label="显示名称" error={fieldErrors.name}>
              <Input
                value={form.name}
                onChange={(event) => updateForm({ name: event.target.value })}
                placeholder="例如 团队网关"
                autoComplete="off"
                data-testid="pi-custom-provider-name-input"
              />
            </Field>
          </div>

          <div className="grid gap-3 tablet:grid-cols-[170px_minmax(0,1fr)]">
            <Field label="API 类型" error={fieldErrors.api}>
              <Select
                value={form.api}
                onChange={(event) => updateForm({ api: event.target.value as PiCustomProviderApi })}
                data-testid="pi-custom-provider-api-select"
              >
                {PI_CUSTOM_PROVIDER_API_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="API Base URL" hint={apiOption.baseUrlHint} error={fieldErrors.baseUrl}>
              <Input
                value={form.baseUrl}
                onChange={(event) => updateForm({ baseUrl: event.target.value })}
                placeholder={apiOption.baseUrlPlaceholder}
                autoComplete="off"
                spellCheck={false}
                data-testid="pi-custom-provider-url-input"
              />
            </Field>
          </div>

          <Field
            label="API Key"
            hint={
              editing
                ? existing?.hasApiKey
                  ? `当前已保存 API Key${existing.credential?.masked ? `（${existing.credential.masked}）` : ""}；留空保持不变。`
                  : "当前未保存 API Key，请填写后再保存。"
                : "保存到当前账号的 auth.json，不会修改宿主配置。"
            }
            error={fieldErrors.apiKey}
          >
            <Input
              type="password"
              value={form.apiKey}
              onChange={(event) => updateForm({ apiKey: event.target.value })}
              placeholder={existing?.hasApiKey ? "留空保持不变" : "输入 API Key"}
              autoComplete="new-password"
              spellCheck={false}
              data-testid="pi-custom-provider-key-input"
            />
          </Field>

          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-medium">模型</h3>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving || form.models.length >= PI_CUSTOM_MODEL_LIMIT}
                  onClick={addManualModel}
                  data-testid="pi-custom-model-add"
                >
                  <Icon as={Plus} size={13} />
                  手动添加
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={fetchingModels}
                  disabled={saving}
                  onClick={() => void fetchModels()}
                  data-testid="pi-custom-provider-fetch-models"
                >
                  <Icon as={RefreshCw} size={13} />
                  {existing || hasFetched ? "重新获取" : "获取模型"}
                </Button>
              </div>
            </div>

            {fieldErrors.models && (
              <p role="alert" className="text-xs text-destructive">
                {fieldErrors.models}
              </p>
            )}

            {fetchError && (
              <ResultError error={fetchError} testId="pi-custom-provider-fetch-error" />
            )}

            {!adjustingModels ? (
              form.models.length === 0 ? (
                <div
                  data-testid="pi-custom-model-empty"
                  className="rounded-container border border-dashed border-border px-4 py-5 text-center text-xs leading-6 text-muted-foreground"
                >
                  还没有模型。可以自动获取，或点击「手动添加」。
                </div>
              ) : (
                <div
                  data-testid="pi-custom-model-summary"
                  className="rounded-container border border-border bg-background p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      className={`flex items-center gap-2 text-xs font-medium ${
                        selectedCount === 0 ? "text-status-warning" : ""
                      }`}
                    >
                      <span
                        className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full ${
                          selectedCount === 0
                            ? "bg-status-warning/10 text-status-warning"
                            : "bg-status-success/10 text-status-success"
                        }`}
                      >
                        <Icon as={selectedCount === 0 ? AlertTriangle : CheckCircle2} size={12} />
                      </span>
                      <span data-testid="pi-custom-model-summary-text">{summaryText}</span>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setAdjustingModels(true);
                        setEditingModelIndex(null);
                        setModelQuery("");
                      }}
                      data-testid="pi-custom-model-adjust"
                    >
                      调整
                    </Button>
                  </div>
                  {selectedModels.length > 0 && (
                    <ul
                      className="mt-2.5 flex flex-wrap gap-1.5"
                      data-testid="pi-custom-model-summary-chips"
                    >
                      {selectedModels.slice(0, 5).map((model, index) => (
                        <li
                          key={`${model.id}:${index}`}
                          className="inline-flex min-h-5.5 items-center rounded-full border border-border bg-secondary px-2 font-mono text-[10px] text-muted-foreground"
                        >
                          {model.id.trim() || "未填写模型 ID"}
                        </li>
                      ))}
                      {selectedModels.length > 5 && (
                        <li className="inline-flex min-h-5.5 items-center rounded-full border border-border bg-secondary px-2 text-[10px]">
                          +{selectedModels.length - 5}
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              )
            ) : (
              <div
                data-testid="pi-custom-model-list"
                className="rounded-container border border-border bg-background"
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-2.5 py-2">
                  <div className="relative min-w-[150px] flex-1">
                    <Icon
                      as={Search}
                      size={13}
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      value={modelQuery}
                      onChange={(event) => setModelQuery(event.target.value)}
                      placeholder="筛选模型"
                      aria-label="筛选模型"
                      className="pl-8"
                      data-testid="pi-custom-model-search"
                    />
                  </div>
                  <span
                    className="font-mono text-[10.5px] text-muted-foreground"
                    data-testid="pi-custom-model-count"
                  >
                    已选 {selectedCount} / {totalCount}
                  </span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    disabled={visibleModels.length === 0}
                    onClick={() => setVisibleModelsSelected(!allVisibleSelected)}
                    data-testid="pi-custom-model-toggle-visible"
                  >
                    {allVisibleSelected ? "取消全选" : "全选"}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setEditingModelIndex(null);
                      setModelQuery("");
                      setAdjustingModels(false);
                    }}
                    data-testid="pi-custom-model-done"
                  >
                    完成
                  </Button>
                </div>
                <div className="max-h-[260px] overflow-y-auto">
                  {visibleModels.length === 0 ? (
                    <div
                      data-testid="pi-custom-model-filter-empty"
                      className="flex flex-col items-center gap-1 px-3 py-5 text-center text-xs text-muted-foreground"
                    >
                      <p>没有匹配的模型。</p>
                      {modelQuery.trim() && (
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          onClick={() => setModelQuery("")}
                        >
                          清除筛选
                        </Button>
                      )}
                    </div>
                  ) : (
                    visibleModels.map(({ model, index }) => (
                      <div
                        key={index}
                        className="border-t border-border first:border-t-0"
                        data-testid={`pi-custom-model-row-${index}`}
                      >
                        <div className="flex items-start gap-2 px-2.5 py-2">
                          <input
                            type="checkbox"
                            checked={model.selected}
                            onChange={(event) =>
                              updateModel(index, { selected: event.target.checked })
                            }
                            aria-label={`选择模型 ${model.id || index + 1}`}
                            className="mt-0.5 size-3.5 accent-primary"
                            data-testid={`pi-custom-model-selected-${index}`}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-mono text-[11px] leading-5">
                              {model.id.trim() ? (
                                model.id
                              ) : (
                                <span className="font-sans text-muted-foreground">
                                  未填写模型 ID
                                </span>
                              )}
                            </div>
                            {model.name.trim() && (
                              <div className="truncate text-[10.5px] text-muted-foreground">
                                {model.name}
                              </div>
                            )}
                          </div>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`编辑模型 ${model.id || index + 1}`}
                            aria-expanded={editingModelIndex === index}
                            onClick={() =>
                              setEditingModelIndex((current) => (current === index ? null : index))
                            }
                            data-testid={`pi-custom-model-edit-${index}`}
                          >
                            <Icon as={Pencil} size={12} />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`移除模型 ${index + 1}`}
                            onClick={() => removeModel(index)}
                            data-testid={`pi-custom-model-remove-${index}`}
                          >
                            <Icon as={Trash2} size={13} />
                          </Button>
                        </div>
                        {editingModelIndex === index && (
                          <div className="border-t border-border/60 bg-muted/20 px-2.5 pt-2.5 pb-3">
                            <div className="grid gap-2.5 tablet:grid-cols-2">
                              <Field label="模型 ID" error={fieldErrors[`models.${index}.id`]}>
                                <Input
                                  value={model.id}
                                  onChange={(event) =>
                                    updateModel(index, { id: event.target.value })
                                  }
                                  placeholder="例如 gpt-5-mini"
                                  autoComplete="off"
                                  spellCheck={false}
                                  data-testid={`pi-custom-model-id-${index}`}
                                />
                              </Field>
                              <Field
                                label="显示名称（可选）"
                                error={fieldErrors[`models.${index}.name`]}
                              >
                                <Input
                                  value={model.name}
                                  onChange={(event) =>
                                    updateModel(index, { name: event.target.value })
                                  }
                                  placeholder="模型显示名称"
                                  autoComplete="off"
                                  data-testid={`pi-custom-model-name-${index}`}
                                />
                              </Field>
                              <Field
                                label="上下文窗口（可选）"
                                error={fieldErrors[`models.${index}.contextWindow`]}
                              >
                                <Input
                                  type="number"
                                  min={1}
                                  value={model.contextWindow}
                                  onChange={(event) =>
                                    updateModel(index, { contextWindow: event.target.value })
                                  }
                                  placeholder="128000"
                                  data-testid={`pi-custom-model-context-${index}`}
                                />
                              </Field>
                              <Field
                                label="最大输出 Token（可选）"
                                error={fieldErrors[`models.${index}.maxTokens`]}
                              >
                                <Input
                                  type="number"
                                  min={1}
                                  value={model.maxTokens}
                                  onChange={(event) =>
                                    updateModel(index, { maxTokens: event.target.value })
                                  }
                                  placeholder="16384"
                                  data-testid={`pi-custom-model-max-tokens-${index}`}
                                />
                              </Field>
                            </div>
                            <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs">
                              <input
                                type="checkbox"
                                checked={model.reasoning}
                                onChange={(event) =>
                                  updateModel(index, {
                                    reasoning: event.target.checked,
                                  })
                                }
                                className="size-3.5 accent-primary"
                                data-testid={`pi-custom-model-reasoning-${index}`}
                              />
                              支持推理（reasoning）
                            </label>
                            {model.reasoning && (
                              <Field
                                label="思考档位（可选）"
                                error={fieldErrors[`models.${index}.thinkingLevels`]}
                              >
                                <Input
                                  value={model.thinkingLevels}
                                  onChange={(event) =>
                                    updateModel(index, { thinkingLevels: event.target.value })
                                  }
                                  placeholder="例如 off, low, high, xhigh"
                                  autoComplete="off"
                                  spellCheck={false}
                                  data-testid={`pi-custom-model-thinking-levels-${index}`}
                                />
                              </Field>
                            )}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {saveError && <ResultError error={saveError} testId="pi-custom-provider-save-error" />}

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" loading={saving} data-testid="pi-custom-provider-save">
              {editing ? "保存修改" : "添加 Provider"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
