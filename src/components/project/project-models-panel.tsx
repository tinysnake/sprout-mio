import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import type {
  PiAuthType,
  PiCustomProvider,
  PiProvider,
  PiProviderValidation,
  ProjectPiState,
} from "../../contracts/project-pi";
import type { ProjectPiResult } from "../../contracts/project-pi";
import type { AppError } from "../../contracts/result";
import { fuzzySubsequenceMatch } from "../../lib/fuzzy-match";
import {
  listProjectPiStateFn,
  logoutProjectPiProviderFn,
  removeProjectPiCustomProviderFn,
  validateProjectPiProviderFn,
} from "../../server/functions/project-pi";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { CustomProviderDialog } from "./custom-provider-dialog";
import { PiLoginDialog } from "./pi-login-dialog";
import { customProviderApiLabel } from "./pi-provider-api";
import { ResultError } from "./result-error";
import { SettingsSection } from "./settings-section";

type LoginTarget = { provider: PiProvider; authType: PiAuthType };
type ValidationState =
  | { status: "ok"; data: PiProviderValidation }
  | { status: "error"; error: AppError };

function requestFailure(): AppError {
  return { code: "internal", message: "请求失败，请稍后重试。", requestId: "client" };
}

function authTypeLabel(provider: PiProvider, authType: PiAuthType): string {
  if (authType === "api_key")
    return provider.hasStoredCredential ? "重新输入 API Key" : "API Key 登录";
  return provider.oauthLabel ? `${provider.oauthLabel} 登录` : "OAuth 登录";
}

function expiryLabel(expiresAt: number | undefined): string | undefined {
  if (!expiresAt) return undefined;
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${date.toLocaleDateString("zh-CN")} 前后过期`;
}

function ProviderCard({
  provider,
  validation,
  validating,
  loggingOut,
  onLogin,
  onValidate,
  onLogout,
}: {
  provider: PiProvider;
  validation: ValidationState | undefined;
  validating: boolean;
  loggingOut: boolean;
  onLogin: (authType: PiAuthType) => void;
  onValidate: () => void;
  onLogout: () => void;
}) {
  const credential = provider.credential;
  return (
    <article
      data-testid={`pi-provider-card-${provider.id}`}
      className="min-w-0 rounded-container border border-border bg-card p-3.5 text-card-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold">{provider.name}</h3>
            <code className="rounded-sm bg-code-background px-1 py-0.5 font-mono text-[10.5px] text-muted-foreground">
              {provider.id}
            </code>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex min-h-5 items-center gap-1 rounded-full border px-1.5 text-[10.5px] leading-none ${
                provider.status.configured
                  ? "border-status-success/40 bg-status-success/10 text-status-success"
                  : "border-border bg-background text-muted-foreground"
              }`}
            >
              {provider.status.configured && <Icon as={CheckCircle2} size={11} />}
              {provider.status.configured ? "已连接" : "未连接"}
            </span>
            {provider.authTypes.map((authType) => (
              <span
                key={authType}
                className="inline-flex min-h-5 items-center rounded-full border border-border bg-background px-1.5 font-mono text-[10px] leading-none text-muted-foreground"
              >
                {authType === "api_key" ? "api_key" : "oauth"}
              </span>
            ))}
          </div>
          {(provider.status.label || provider.status.source) && (
            <p className="mt-1.5 text-[11px] leading-5 text-muted-foreground">
              {provider.status.label ?? "凭据来源"} ·{" "}
              <span className="font-mono">{provider.status.source}</span>
            </p>
          )}
          {credential && (
            <p
              data-testid={`pi-provider-credential-${provider.id}`}
              className="mt-1 text-[11px] leading-5 text-muted-foreground"
            >
              {credential.account ? `${credential.account} · ` : ""}
              <span className="font-mono">{credential.masked}</span>
              {credential.expiresAt ? ` · ${expiryLabel(credential.expiresAt)}` : ""}
            </p>
          )}
          {provider.status.configured && !provider.hasStoredCredential && (
            <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
              当前 Project 没有单独保存的登录凭据；凭据可能来自 Project
              配置或宿主环境，本页不会读取或移除外部的密钥。
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {provider.authTypes.map((authType) => (
            <Button
              key={authType}
              type="button"
              variant={authType === provider.authTypes[0] ? "default" : "secondary"}
              size="sm"
              disabled={loggingOut}
              onClick={() => onLogin(authType)}
              data-testid={`pi-provider-login-${provider.id}-${authType}`}
            >
              <Icon as={KeyRound} size={12} />
              {authTypeLabel(provider, authType)}
            </Button>
          ))}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={validating}
            onClick={onValidate}
            data-testid={`pi-provider-validate-${provider.id}`}
          >
            验证状态
          </Button>
          {provider.hasStoredCredential && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loggingOut}
              onClick={onLogout}
              data-testid={`pi-provider-logout-${provider.id}`}
            >
              退出登录
            </Button>
          )}
        </div>
      </div>
      {validation?.status === "ok" && (
        <p
          role="status"
          data-testid={`pi-provider-validation-${provider.id}`}
          className="mt-2.5 text-[11px] leading-5 text-status-success"
        >
          {validation.data.configured ? "状态正常" : "尚未配置凭据"}
          {validation.data.credential?.masked ? ` · ${validation.data.credential.masked}` : ""}
          {" · "}
          {validation.data.modelCount} 个可用模型
        </p>
      )}
      {validation?.status === "error" && (
        <div className="mt-2.5">
          <ResultError
            error={validation.error}
            testId={`pi-provider-validation-error-${provider.id}`}
          />
        </div>
      )}
    </article>
  );
}

export function ProjectModelsPanel({ projectId }: { projectId: string }) {
  const [listResult, setListResult] = useState<ProjectPiResult<ProjectPiState> | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<AppError | null>(null);
  const [providerQuery, setProviderQuery] = useState("");
  const [loginTarget, setLoginTarget] = useState<LoginTarget | null>(null);
  const [logoutTarget, setLogoutTarget] = useState<PiProvider | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<AppError | null>(null);
  const [validations, setValidations] = useState<Record<string, ValidationState>>({});
  const [validatingId, setValidatingId] = useState<string | null>(null);
  const [customDialog, setCustomDialog] = useState<{
    provider: PiCustomProvider | null;
    key: number;
  } | null>(null);
  const customKeyRef = useRef(0);
  const [removeTarget, setRemoveTarget] = useState<PiCustomProvider | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<AppError | null>(null);

  async function load() {
    setLoading(true);
    setActionError(null);
    try {
      const result = await listProjectPiStateFn({ data: { projectId } });
      setListResult(result);
    } catch {
      setListResult({ ok: false, error: requestFailure(), requestId: "client" });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setProviderQuery("");
    setLoading(true);
    setListResult(null);
    void (async () => {
      try {
        const result = await listProjectPiStateFn({ data: { projectId } });
        if (!cancelled) setListResult(result);
      } catch {
        if (!cancelled) setListResult({ ok: false, error: requestFailure(), requestId: "client" });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  function openCustomDialog(provider: PiCustomProvider | null) {
    customKeyRef.current += 1;
    setCustomDialog({ provider, key: customKeyRef.current });
  }

  function applyState(state: ProjectPiState) {
    setListResult({ ok: true, data: state, requestId: "client" });
    setActionError(null);
  }

  async function validateProvider(providerId: string) {
    setValidatingId(providerId);
    setActionError(null);
    try {
      const result = await validateProjectPiProviderFn({ data: { projectId, providerId } });
      if (!result.ok) {
        setValidations((current) => ({
          ...current,
          [providerId]: { status: "error", error: result.error },
        }));
        return;
      }
      setValidations((current) => ({
        ...current,
        [providerId]: { status: "ok", data: result.data },
      }));
    } catch {
      setValidations((current) => ({
        ...current,
        [providerId]: { status: "error", error: requestFailure() },
      }));
    } finally {
      setValidatingId(null);
    }
  }

  async function logoutProvider() {
    if (!logoutTarget) return;
    setLoggingOut(true);
    setLogoutError(null);
    try {
      const result = await logoutProjectPiProviderFn({
        data: { projectId, providerId: logoutTarget.id },
      });
      if (!result.ok) {
        setLogoutError(result.error);
        return;
      }
      applyState(result.data);
      setValidations((current) => {
        const next = { ...current };
        delete next[logoutTarget.id];
        return next;
      });
      setLogoutTarget(null);
    } catch {
      setLogoutError(requestFailure());
    } finally {
      setLoggingOut(false);
    }
  }

  async function removeProvider() {
    if (!removeTarget) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const result = await removeProjectPiCustomProviderFn({
        data: { projectId, providerId: removeTarget.id },
      });
      if (!result.ok) {
        setRemoveError(result.error);
        return;
      }
      applyState(result.data);
      setRemoveTarget(null);
    } catch {
      setRemoveError(requestFailure());
    } finally {
      setRemoving(false);
    }
  }

  const ready = listResult?.ok && listResult.data.state === "ready" ? listResult.data : null;
  const unavailable =
    listResult?.ok && listResult.data.state === "unavailable" ? listResult.data : null;
  const filteredProviders = ready
    ? ready.providers.filter(
        (provider) =>
          fuzzySubsequenceMatch(providerQuery, provider.name) ||
          fuzzySubsequenceMatch(providerQuery, provider.id),
      )
    : [];

  return (
    <SettingsSection
      title="Pi 模型"
      description="管理当前 Project 的 Provider 登录与自定义模型。登录凭据写入当前 Project 的 Pi profile，不会修改宿主配置。"
      testId="project-models-section"
      divided={false}
      actions={
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={loading}
          onClick={() => void load()}
          data-testid="project-models-refresh"
        >
          <Icon as={RefreshCw} size={13} />
          刷新
        </Button>
      }
    >
      {loading && listResult === null && (
        <p className="text-xs text-muted-foreground">正在读取当前 Project 的 Pi 模型配置…</p>
      )}

      {listResult && !listResult.ok && (
        <ResultError error={listResult.error} testId="project-models-load-error" />
      )}

      {unavailable && (
        <div className="rounded-container border border-dashed border-border px-4 py-6 text-xs leading-6 text-muted-foreground">
          {unavailable.message || "当前宿主无法加载 Pi 运行时。"}
        </div>
      )}

      {ready && (
        <div className="flex flex-col gap-8">
          <div
            role="note"
            data-testid="project-models-isolation-note"
            className="flex gap-2.5 rounded-container border border-border bg-muted/30 px-4 py-3 text-xs leading-6"
          >
            <Icon as={KeyRound} size={15} className="mt-1 shrink-0 text-muted-foreground" />
            <p>
              Provider 登录与自定义模型只作用于当前 Project。OAuth 回调由 Sprout
              完成校验后交回登录对话框；密钥只显示掩码，取消登录不会保存凭据。
            </p>
          </div>

          {ready.warning && (
            <div
              role="alert"
              data-testid="project-models-warning"
              className="flex gap-2.5 rounded-container border border-status-warning/40 bg-status-warning/5 px-4 py-3 text-xs leading-6"
            >
              <Icon as={AlertTriangle} size={15} className="mt-1 shrink-0 text-status-warning" />
              <p>{ready.warning}</p>
            </div>
          )}

          {actionError && <ResultError error={actionError} testId="project-models-action-error" />}

          <section data-testid="project-models-builtin">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-medium">Provider 账户</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  内置 Provider 的登录状态与账号管理。验证状态在本地读取 Project
                  profile，不会发起付费模型调用。
                </p>
              </div>
              <span
                className="font-mono text-[11px] text-muted-foreground"
                data-testid="project-models-provider-count"
              >
                {ready.providers.length > 0 && providerQuery.trim()
                  ? `${filteredProviders.length} / ${ready.providers.length} 个 Provider`
                  : `${ready.providers.length} 个 Provider`}
              </span>
            </div>
            {ready.providers.length > 0 && (
              <div className="mb-3 flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <Icon
                    as={Search}
                    size={14}
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    value={providerQuery}
                    onChange={(event) => setProviderQuery(event.target.value)}
                    placeholder="搜索 Provider 名称或 ID"
                    aria-label="搜索 Provider 名称或 ID"
                    className="pl-8"
                    data-testid="project-models-provider-search"
                  />
                </div>
                {providerQuery.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setProviderQuery("")}
                    data-testid="project-models-provider-clear-search"
                  >
                    清除
                  </Button>
                )}
              </div>
            )}
            {ready.providers.length === 0 ? (
              <div className="rounded-container border border-dashed border-border px-4 py-6 text-xs text-muted-foreground">
                Pi 运行时没有返回内置 Provider。
              </div>
            ) : filteredProviders.length === 0 ? (
              <div
                data-testid="project-models-provider-search-empty"
                className="flex flex-col items-center gap-2 rounded-container border border-dashed border-border px-4 py-6 text-xs text-muted-foreground"
              >
                <p>没有匹配的 Provider。</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setProviderQuery("")}
                  data-testid="project-models-provider-search-reset"
                >
                  清除搜索
                </Button>
              </div>
            ) : (
              <ul className="flex flex-col gap-3" data-testid="project-models-provider-list">
                {filteredProviders.map((provider) => (
                  <li key={provider.id} className="min-w-0">
                    <ProviderCard
                      provider={provider}
                      validation={validations[provider.id]}
                      validating={validatingId === provider.id}
                      loggingOut={loggingOut && logoutTarget?.id === provider.id}
                      onLogin={(authType) => setLoginTarget({ provider, authType })}
                      onValidate={() => void validateProvider(provider.id)}
                      onLogout={() => {
                        setLogoutError(null);
                        setLogoutTarget(provider);
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="border-t border-border pt-6" data-testid="project-models-custom">
            <div className="mb-2.5 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-xs font-medium">自定义 Provider</h3>
                <p className="mt-0.5 text-xs leading-6 text-muted-foreground">
                  添加第三方网关或支持常见 API 协议的服务。模型清单写入当前 Project 的
                  models.json，API Key 写入 Project 的 auth.json。
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                onClick={() => openCustomDialog(null)}
                data-testid="project-models-add-custom"
              >
                <Icon as={Plus} size={13} />
                添加 Provider
              </Button>
            </div>
            {ready.customProviders.length === 0 ? (
              <div
                data-testid="project-models-custom-empty"
                className="rounded-container border border-dashed border-border px-4 py-8 text-center text-xs leading-6 text-muted-foreground"
              >
                还没有自定义 Provider。添加后，它的模型会出现在当前 Project 的 Pi 模型目录中。
              </div>
            ) : (
              <ul className="flex flex-col gap-3" data-testid="project-models-custom-list">
                {ready.customProviders.map((provider) => (
                  <li key={provider.id} className="min-w-0">
                    <article
                      data-testid={`pi-custom-provider-card-${provider.id}`}
                      className="rounded-container border border-border bg-card p-3.5 text-card-foreground"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h4 className="text-xs font-semibold">{provider.name}</h4>
                            <code className="rounded-sm bg-code-background px-1 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                              {provider.id}
                            </code>
                            <span
                              className={`inline-flex min-h-5 items-center rounded-full border px-1.5 text-[10.5px] leading-none ${
                                provider.hasApiKey
                                  ? "border-status-success/40 bg-status-success/10 text-status-success"
                                  : "border-status-warning/40 bg-status-warning/10 text-status-warning"
                              }`}
                            >
                              {provider.hasApiKey ? "已保存 API Key" : "缺少 API Key"}
                            </span>
                          </div>
                          <p className="mt-1.5 font-mono text-[11px] leading-5 break-all text-muted-foreground">
                            {provider.baseUrl}
                          </p>
                          <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
                            API · {customProviderApiLabel(provider.api)}
                          </p>
                          {provider.credential?.masked && (
                            <p className="mt-0.5 text-[11px] text-muted-foreground">
                              API Key ·{" "}
                              <span className="font-mono">{provider.credential.masked}</span>
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={removing}
                            onClick={() => openCustomDialog(provider)}
                            data-testid={`pi-custom-provider-edit-${provider.id}`}
                          >
                            <Icon as={Pencil} size={12} />
                            编辑
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={removing}
                            onClick={() => {
                              setRemoveError(null);
                              setRemoveTarget(provider);
                            }}
                            data-testid={`pi-custom-provider-remove-${provider.id}`}
                          >
                            <Icon as={Trash2} size={13} />
                            删除
                          </Button>
                        </div>
                      </div>
                      <ul
                        className="mt-3 flex flex-wrap gap-1.5"
                        data-testid={`pi-custom-models-${provider.id}`}
                      >
                        {provider.models.slice(0, 5).map((model) => (
                          <li
                            key={model.id}
                            className="inline-flex flex-wrap items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[10.5px] leading-5"
                          >
                            <span className="font-mono">{model.id}</span>
                            {model.name && (
                              <span className="text-muted-foreground">{model.name}</span>
                            )}
                            {model.contextWindow && (
                              <span className="text-muted-foreground">
                                · {model.contextWindow} ctx
                              </span>
                            )}
                            {model.reasoning && (
                              <span className="text-muted-foreground">· reasoning</span>
                            )}
                          </li>
                        ))}
                        {provider.models.length > 5 && (
                          <li className="inline-flex items-center rounded-full border border-border bg-background px-2 py-0.5 text-[10.5px] leading-5 text-muted-foreground">
                            +{provider.models.length - 5}
                          </li>
                        )}
                      </ul>
                    </article>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {loginTarget && (
        <PiLoginDialog
          key={`${loginTarget.provider.id}:${loginTarget.authType}`}
          projectId={projectId}
          provider={loginTarget.provider}
          authType={loginTarget.authType}
          open={true}
          onOpenChange={(open) => {
            if (!open) setLoginTarget(null);
          }}
          onCompleted={() => void load()}
        />
      )}

      <Dialog
        open={logoutTarget !== null}
        onOpenChange={(open) => {
          if (!open && !loggingOut) {
            setLogoutTarget(null);
            setLogoutError(null);
          }
        }}
      >
        <DialogContent data-testid="pi-provider-logout-dialog">
          <DialogTitle>退出 {logoutTarget?.name} 登录</DialogTitle>
          <DialogDescription>
            将从当前 Project 的 Pi profile 凭据存储中移除该 Provider 的登录凭据；不会影响宿主或其他
            Project。
          </DialogDescription>
          {logoutError && <ResultError error={logoutError} testId="pi-provider-logout-error" />}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={loggingOut}
              onClick={() => {
                setLogoutTarget(null);
                setLogoutError(null);
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={loggingOut}
              onClick={() => void logoutProvider()}
              data-testid="pi-provider-logout-confirm"
            >
              退出登录
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {customDialog && (
        <CustomProviderDialog
          key={customDialog.key}
          projectId={projectId}
          provider={customDialog.provider}
          open={true}
          onOpenChange={(open) => {
            if (!open) setCustomDialog(null);
          }}
          onSaved={(state) => {
            applyState(state);
            setValidations({});
          }}
        />
      )}

      <Dialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setRemoveTarget(null);
            setRemoveError(null);
          }
        }}
      >
        <DialogContent data-testid="pi-custom-provider-remove-dialog">
          <DialogTitle>删除自定义 Provider</DialogTitle>
          <DialogDescription>
            {removeTarget && <span className="font-mono break-all">{removeTarget.name}</span>}
          </DialogDescription>
          <p className="text-xs leading-6 text-muted-foreground">
            将从当前 Project 的 models.json 移除该 Provider 及其模型，并删除对应的 Project API
            Key。此操作不会影响其他 Provider。
          </p>
          {removeError && (
            <ResultError error={removeError} testId="pi-custom-provider-remove-error" />
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={removing}
              onClick={() => {
                setRemoveTarget(null);
                setRemoveError(null);
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={removing}
              onClick={() => void removeProvider()}
              data-testid="pi-custom-provider-remove-confirm"
            >
              删除 Provider
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
