import { useEffect, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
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

type UnifiedProvider =
  | { kind: "builtin"; connected: boolean; provider: PiProvider }
  | { kind: "custom"; connected: boolean; provider: PiCustomProvider };

const providerRowClass = "flex flex-wrap items-start justify-between gap-3 py-3.5";
const providerTitleClass = "flex flex-wrap items-center gap-2";
const providerNameClass = "text-xs font-semibold";
const providerIdClass =
  "rounded-sm bg-code-background px-1 py-0.5 font-mono text-[10.5px] text-muted-foreground";
const providerMetaClass = "mt-1 text-[11px] leading-5 text-muted-foreground";
const providerRowActionsClass = "flex flex-wrap items-center justify-end gap-1.5";
const providerAuthBadgeClass =
  "inline-flex min-h-5 items-center rounded-full border border-border bg-background px-1.5 font-mono text-[10px] leading-none text-muted-foreground";
const providerTagBadgeClass =
  "inline-flex min-h-5 items-center rounded-full border border-border bg-background px-1.5 text-[10px] leading-none text-muted-foreground";

function ConnectionBadge({ connected }: { connected: boolean }) {
  return (
    <span
      className={`inline-flex min-h-5 items-center gap-1 rounded-full border px-1.5 text-[10.5px] leading-none ${
        connected
          ? "border-status-success/40 bg-status-success/10 text-status-success"
          : "border-status-warning/40 bg-status-warning/10 text-status-warning"
      }`}
    >
      {connected && <Icon as={CheckCircle2} size={11} />}
      {connected ? "已连接" : "未连接"}
    </span>
  );
}

function BuiltinProviderRow({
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
    <article data-testid={`pi-provider-card-${provider.id}`} className={providerRowClass}>
      <div className="min-w-0 flex-1">
        <div className={providerTitleClass}>
          <h3 className={providerNameClass}>{provider.name}</h3>
          <code className={providerIdClass}>{provider.id}</code>
          <ConnectionBadge connected={provider.status.configured} />
          {provider.authTypes.map((authType) => (
            <span key={authType} className={providerAuthBadgeClass}>
              {authType === "api_key" ? "api_key" : "oauth"}
            </span>
          ))}
        </div>
        {(provider.status.label || provider.status.source) && (
          <p className={providerMetaClass}>
            {provider.status.label ?? "凭据来源"} ·{" "}
            <span className="font-mono">{provider.status.source}</span>
          </p>
        )}
        {credential && (
          <p data-testid={`pi-provider-credential-${provider.id}`} className={providerMetaClass}>
            {credential.account ? `${credential.account} · ` : ""}
            <span className="font-mono">{credential.masked}</span>
            {credential.expiresAt ? ` · ${expiryLabel(credential.expiresAt)}` : ""}
          </p>
        )}
        {provider.status.configured && !provider.hasStoredCredential && (
          <p className={providerMetaClass}>
            当前 Project 没有单独保存的登录凭据；凭据可能来自 Project
            配置或宿主环境，本页不会读取或移除外部的密钥。
          </p>
        )}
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
      </div>
      <div className={providerRowActionsClass}>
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
    </article>
  );
}

function CustomProviderRow({
  provider,
  removing,
  onEdit,
  onRemove,
}: {
  provider: PiCustomProvider;
  removing: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const apiLabel = customProviderApiLabel(provider.api);
  return (
    <article data-testid={`pi-custom-provider-card-${provider.id}`} className={providerRowClass}>
      <div className="min-w-0 flex-1">
        <div className={providerTitleClass}>
          <h3 className={providerNameClass}>{provider.name}</h3>
          <code className={providerIdClass}>{provider.id}</code>
          <ConnectionBadge connected={provider.configured} />
          <span className={providerTagBadgeClass}>自定义</span>
        </div>
        <p className={`${providerMetaClass} break-all`}>
          <span className="font-mono">{provider.baseUrl}</span> · API · {apiLabel}
          {!provider.hasApiKey && " · 缺少 API Key"}
          {provider.hasApiKey && provider.credential?.masked && (
            <>
              {" · API Key · "}
              <span className="font-mono">{provider.credential.masked}</span>
            </>
          )}
        </p>
        <ul
          className="mt-2.5 flex flex-wrap gap-1.5"
          data-testid={`pi-custom-models-${provider.id}`}
        >
          {provider.models.slice(0, 5).map((model) => (
            <li
              key={model.id}
              className="inline-flex flex-wrap items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[10.5px] leading-5"
            >
              <span className="font-mono">{model.id}</span>
              {model.name && <span className="text-muted-foreground">{model.name}</span>}
              {model.contextWindow && (
                <span className="text-muted-foreground">· {model.contextWindow} ctx</span>
              )}
              {model.reasoning && <span className="text-muted-foreground">· reasoning</span>}
            </li>
          ))}
          {provider.models.length > 5 && (
            <li className="inline-flex items-center rounded-full border border-border bg-background px-2 py-0.5 text-[10.5px] leading-5 text-muted-foreground">
              +{provider.models.length - 5}
            </li>
          )}
        </ul>
      </div>
      <div className={providerRowActionsClass}>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={removing}
          onClick={onEdit}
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
          onClick={onRemove}
          data-testid={`pi-custom-provider-remove-${provider.id}`}
        >
          <Icon as={Trash2} size={13} />
          删除
        </Button>
      </div>
    </article>
  );
}

const menuPopupClass =
  "max-h-[min(28rem,70dvh)] w-80 max-w-[calc(100vw-3rem)] overflow-y-auto rounded-container border border-border bg-popover p-1.5 text-popover-foreground shadow-lg outline-none";
const menuSearchClass =
  "min-h-9.5 w-full min-w-0 rounded-control border border-input bg-background py-2 pr-2.75 pl-8 text-[13px] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-desktop:min-h-11";
const menuItemClass =
  "flex min-h-9 cursor-pointer items-start justify-between gap-2 rounded-control px-2 py-1.5 outline-hidden select-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-highlighted:bg-selected data-disabled:cursor-not-allowed data-disabled:opacity-50 max-desktop:min-h-11";
const menuGroupLabelClass = "px-2.5 py-1.5 text-[10px] text-muted-foreground";

function AddProviderItemLabel({ provider }: { provider: PiProvider }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium">{provider.name}</span>
        <code className={providerIdClass}>{provider.id}</code>
      </span>
      <span className="font-mono text-[10px] leading-5 text-muted-foreground">
        {provider.authTypes.length > 0 ? provider.authTypes.join(" / ") : "暂无登录方式"}
      </span>
    </span>
  );
}

function providerMenuFilter(text: string, query: string): boolean {
  if (query.trim().length === 0) return true;
  return text.split("\n").some((part) => fuzzySubsequenceMatch(query, part));
}

function AddProviderMenu({
  providers,
  onLogin,
  onAddCustom,
}: {
  providers: PiProvider[];
  onLogin: (provider: PiProvider, authType: PiAuthType) => void;
  onAddCustom: () => void;
}) {
  return (
    <Menu.FilterProvider filter={providerMenuFilter}>
      <Menu.Root>
        <Menu.Trigger
          render={<Button type="button" size="sm" data-testid="project-models-add-provider" />}
        >
          <Icon as={Plus} size={13} />
          添加 Provider
          <Icon as={ChevronDown} size={13} />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="end" sideOffset={6} className="z-50">
            <Menu.Popup data-testid="project-models-add-provider-menu" className={menuPopupClass}>
              <div className="relative mb-1.5">
                <Icon
                  as={Search}
                  size={13}
                  className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                />
                <Menu.Input
                  aria-label="搜索 Provider 名称或 ID"
                  placeholder="搜索 Provider 名称或 ID"
                  data-testid="project-models-add-provider-search"
                  className={menuSearchClass}
                />
              </div>
              <Menu.Empty className="px-2.5 py-5 text-center text-xs text-muted-foreground">
                没有匹配的 Provider。
              </Menu.Empty>
              <Menu.List>
                {providers.length > 0 && (
                  <Menu.Group>
                    <Menu.GroupLabel className={menuGroupLabelClass}>
                      尚未连接的 Provider
                    </Menu.GroupLabel>
                    {providers.map((provider) => {
                      if (provider.authTypes.length > 1) {
                        return (
                          <Menu.SubmenuRoot key={provider.id}>
                            <Menu.SubmenuTrigger
                              label={`${provider.name}\n${provider.id}`}
                              data-testid={`pi-provider-add-${provider.id}`}
                              className={menuItemClass}
                            >
                              <AddProviderItemLabel provider={provider} />
                              <Icon
                                as={ChevronRight}
                                size={13}
                                className="mt-0.5 shrink-0 text-muted-foreground"
                              />
                            </Menu.SubmenuTrigger>
                            <Menu.Portal>
                              <Menu.Positioner className="z-50">
                                <Menu.Popup className={menuPopupClass}>
                                  <Menu.Group>
                                    <Menu.GroupLabel className={menuGroupLabelClass}>
                                      选择登录方式
                                    </Menu.GroupLabel>
                                    {provider.authTypes.map((authType) => (
                                      <Menu.Item
                                        key={authType}
                                        data-testid={`pi-provider-add-${provider.id}-${authType}`}
                                        className={menuItemClass}
                                        onClick={() => onLogin(provider, authType)}
                                      >
                                        <span className="text-xs">
                                          {authTypeLabel(provider, authType)}
                                        </span>
                                      </Menu.Item>
                                    ))}
                                  </Menu.Group>
                                </Menu.Popup>
                              </Menu.Positioner>
                            </Menu.Portal>
                          </Menu.SubmenuRoot>
                        );
                      }
                      const authType = provider.authTypes[0];
                      return (
                        <Menu.Item
                          key={provider.id}
                          label={`${provider.name}\n${provider.id}`}
                          data-testid={`pi-provider-add-${provider.id}`}
                          data-auth-type={authType}
                          disabled={!authType}
                          className={menuItemClass}
                          onClick={() => {
                            if (authType) onLogin(provider, authType);
                          }}
                        >
                          <AddProviderItemLabel provider={provider} />
                        </Menu.Item>
                      );
                    })}
                  </Menu.Group>
                )}
                <Menu.Item
                  label={"自定义 Provider\ncustom"}
                  data-testid="project-models-add-custom"
                  className={`${menuItemClass} mt-1`}
                  onClick={onAddCustom}
                >
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex items-center gap-1.5 text-xs font-medium">
                      <Icon as={Plus} size={13} className="text-muted-foreground" />
                      自定义 Provider
                    </span>
                    <span className="text-[10.5px] leading-5 text-muted-foreground">
                      配置 API、Base URL 与模型
                    </span>
                  </span>
                </Menu.Item>
              </Menu.List>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </Menu.FilterProvider>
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
  const unifiedProviders: UnifiedProvider[] = ready
    ? [
        ...ready.providers
          .filter((provider) => provider.status.configured)
          .map((provider): UnifiedProvider => ({ kind: "builtin", connected: true, provider })),
        ...ready.customProviders.map((provider): UnifiedProvider => ({
          kind: "custom",
          connected: provider.configured,
          provider,
        })),
      ].sort(
        (left, right) =>
          Number(right.connected) - Number(left.connected) ||
          left.provider.name.localeCompare(right.provider.name) ||
          left.provider.id.localeCompare(right.provider.id),
      )
    : [];
  const filteredProviders = unifiedProviders.filter(
    (entry) =>
      fuzzySubsequenceMatch(providerQuery, entry.provider.name) ||
      fuzzySubsequenceMatch(providerQuery, entry.provider.id),
  );
  const addableProviders = ready
    ? ready.providers.filter((provider) => !provider.status.configured)
    : [];

  return (
    <SettingsSection
      title="Pi 模型"
      description="管理当前 Project 的 Provider 登录与自定义模型。登录凭据写入当前 Project 的 Pi profile，不会修改宿主配置。"
      testId="project-models-section"
      divided={false}
      actions={
        <>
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
          {ready && (
            <AddProviderMenu
              providers={addableProviders}
              onLogin={(provider, authType) => setLoginTarget({ provider, authType })}
              onAddCustom={() => openCustomDialog(null)}
            />
          )}
        </>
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
        <div className="flex flex-col gap-5">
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

          <section data-testid="project-models-providers">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {unifiedProviders.length > 0 && (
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
              )}
              {providerQuery.length > 0 && unifiedProviders.length > 0 && (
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
              <span
                className={`font-mono text-[11px] text-muted-foreground ${
                  unifiedProviders.length > 0 ? "" : "ml-auto"
                }`}
                data-testid="project-models-provider-count"
              >
                {unifiedProviders.length > 0 && providerQuery.trim()
                  ? `${filteredProviders.length} / ${unifiedProviders.length} 个 Provider`
                  : `${unifiedProviders.length} 个 Provider`}
              </span>
            </div>
            {unifiedProviders.length === 0 ? (
              <div
                data-testid="project-models-empty"
                className="rounded-container border border-dashed border-border px-4 py-6 text-xs text-muted-foreground"
              >
                还没有已连接的 Provider。使用「添加 Provider」添加内置 Provider 或自定义 Provider。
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
              <ul className="flex flex-col" data-testid="project-models-provider-list">
                {filteredProviders.map((entry) => (
                  <li
                    key={`${entry.kind}:${entry.provider.id}`}
                    className="min-w-0 border-t border-border first:border-t-0"
                  >
                    {entry.kind === "builtin" ? (
                      <BuiltinProviderRow
                        provider={entry.provider}
                        validation={validations[entry.provider.id]}
                        validating={validatingId === entry.provider.id}
                        loggingOut={loggingOut && logoutTarget?.id === entry.provider.id}
                        onLogin={(authType) =>
                          setLoginTarget({ provider: entry.provider, authType })
                        }
                        onValidate={() => void validateProvider(entry.provider.id)}
                        onLogout={() => {
                          setLogoutError(null);
                          setLogoutTarget(entry.provider);
                        }}
                      />
                    ) : (
                      <CustomProviderRow
                        provider={entry.provider}
                        removing={removing}
                        onEdit={() => openCustomDialog(entry.provider)}
                        onRemove={() => {
                          setRemoveError(null);
                          setRemoveTarget(entry.provider);
                        }}
                      />
                    )}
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
