import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { FieldErrors } from "../../contracts/project";
import type { PiCustomProvider, ProjectPiState } from "../../contracts/project-pi";
import {
  saveProjectPiCustomProviderInput,
  type SaveProjectPiCustomProviderInput,
} from "../../contracts/project-pi";
import type { AppError } from "../../contracts/result";
import { saveProjectPiCustomProviderFn } from "../../server/functions/project-pi";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { ResultError } from "./result-error";

type ModelDraft = {
  id: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
};

type FormState = {
  id: string;
  name: string;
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

function initialForm(provider: PiCustomProvider | null): FormState {
  if (!provider) {
    return {
      id: "",
      name: "",
      baseUrl: "",
      apiKey: "",
      models: [{ id: "", name: "", contextWindow: "", maxTokens: "", reasoning: false }],
    };
  }
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: "",
    models: provider.models.map((model) => ({
      id: model.id,
      name: model.name ?? "",
      contextWindow: stringify(model.contextWindow),
      maxTokens: stringify(model.maxTokens),
      reasoning: model.reasoning ?? false,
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

export function CustomProviderDialog({
  projectId,
  provider,
  open,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  provider: PiCustomProvider | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (state: ProjectPiState) => void;
}) {
  const [form, setForm] = useState<FormState>(() => initialForm(provider));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saveError, setSaveError] = useState<AppError | null>(null);
  const [saving, setSaving] = useState(false);
  const editing = provider !== null;
  const existing = provider;

  function updateForm(patch: Partial<FormState>) {
    setForm((current) => ({ ...current, ...patch }));
    setSaveError(null);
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

  function addModel() {
    setForm((current) => ({
      ...current,
      models: [
        ...current.models,
        { id: "", name: "", contextWindow: "", maxTokens: "", reasoning: false },
      ],
    }));
  }

  function removeModel(index: number) {
    setForm((current) => ({
      ...current,
      models: current.models.filter((_, itemIndex) => itemIndex !== index),
    }));
    setFieldErrors({});
  }

  async function save() {
    const payload: SaveProjectPiCustomProviderInput = {
      projectId,
      ...(existing ? { previousProviderId: existing.id } : {}),
      id: form.id.trim(),
      name: form.name.trim(),
      baseUrl: form.baseUrl.trim(),
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      models: form.models.map((model) => ({
        id: model.id.trim(),
        ...(model.name.trim() ? { name: model.name.trim() } : {}),
        ...(model.contextWindow.trim() ? { contextWindow: model.contextWindow.trim() } : {}),
        ...(model.maxTokens.trim() ? { maxTokens: model.maxTokens.trim() } : {}),
        reasoning: model.reasoning,
      })),
    };
    const checked = saveProjectPiCustomProviderInput.safeParse(payload);
    const errors: FieldErrors = checked.success ? {} : issuesToFieldErrors(checked.error);
    if (!form.apiKey.trim() && !editing) {
      errors.apiKey = "请填写 API Key";
    }
    if (!checked.success || Object.keys(errors).length > 0) {
      setFieldErrors(errors);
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
      const result = await saveProjectPiCustomProviderFn({ data: payload });
      if (!result.ok) {
        if (result.fieldErrors) setFieldErrors(result.fieldErrors);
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
        <DialogTitle>
          {editing ? "编辑自定义 Provider" : "添加 OpenAI-compatible Provider"}
        </DialogTitle>
        <DialogDescription>
          配置会写入当前 Project 的 Pi profile。API Key 只保存到 Project
          的凭据存储，不会在页面或日志中明文返回。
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
              hint={
                editing
                  ? "Provider ID 不可修改；如需更换请删除后重新添加。"
                  : "小写字母、数字、点、下划线和连字符，不能与内置 Provider 冲突。"
              }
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

          <Field
            label="API Base URL"
            hint="OpenAI-compatible endpoint 的根地址，例如 https://gateway.example.com/v1。"
            error={fieldErrors.baseUrl}
          >
            <Input
              value={form.baseUrl}
              onChange={(event) => updateForm({ baseUrl: event.target.value })}
              placeholder="https://gateway.example.com/v1"
              autoComplete="off"
              spellCheck={false}
              data-testid="pi-custom-provider-url-input"
            />
          </Field>

          <Field
            label="API Key"
            hint={
              editing
                ? existing?.hasApiKey
                  ? `当前已保存 API Key${existing.credential?.masked ? `（${existing.credential.masked}）` : ""}；留空保持不变。`
                  : "当前未保存 API Key，请填写后再保存。"
                : "保存到当前 Project 的 auth.json，不会写入宿主 profile。"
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
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-medium">模型</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  填写 Pi 运行时可用于该 Provider 的模型 ID；上下文窗口与最大输出 Token 可选。
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={addModel}
                disabled={form.models.length >= 50}
                data-testid="pi-custom-model-add"
              >
                <Icon as={Plus} size={13} />
                添加模型
              </Button>
            </div>
            {fieldErrors.models && (
              <p role="alert" className="text-xs text-destructive">
                {fieldErrors.models}
              </p>
            )}
            <div className="flex flex-col gap-3" data-testid="pi-custom-model-list">
              {form.models.map((model, index) => (
                <div
                  key={index}
                  className="rounded-container border border-border bg-background p-3"
                  data-testid={`pi-custom-model-row-${index}`}
                >
                  <div className="flex items-start gap-2">
                    <div className="grid min-w-0 flex-1 gap-2.5 tablet:grid-cols-2">
                      <Field label="模型 ID" error={fieldErrors[`models.${index}.id`]}>
                        <Input
                          value={model.id}
                          onChange={(event) => updateModel(index, { id: event.target.value })}
                          placeholder="例如 gpt-5-mini"
                          autoComplete="off"
                          spellCheck={false}
                          data-testid={`pi-custom-model-id-${index}`}
                        />
                      </Field>
                      <Field label="显示名称（可选）" error={fieldErrors[`models.${index}.name`]}>
                        <Input
                          value={model.name}
                          onChange={(event) => updateModel(index, { name: event.target.value })}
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
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`移除模型 ${index + 1}`}
                      disabled={form.models.length <= 1}
                      onClick={() => removeModel(index)}
                      data-testid={`pi-custom-model-remove-${index}`}
                    >
                      <Icon as={Trash2} size={14} />
                    </Button>
                  </div>
                  <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={model.reasoning}
                      onChange={(event) => updateModel(index, { reasoning: event.target.checked })}
                      className="size-3.5 accent-primary"
                      data-testid={`pi-custom-model-reasoning-${index}`}
                    />
                    支持推理（reasoning）
                  </label>
                </div>
              ))}
            </div>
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
