import { useEffect, useRef, useState } from "react";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { ResultError } from "./result-error";
import { SettingsSection } from "./settings-section";
import {
  PROJECT_EXTENSION_LEASE_WARNING,
  classifyProjectExtensionSource,
  projectExtensionEnvironmentLabel,
  projectExtensionPortabilityWarning,
  type ProjectExtension,
  type ProjectExtensionList,
} from "../../contracts/project-extension";
import type { EnvironmentKind } from "../../contracts/environment";
import type { ProjectResult } from "../../contracts/project";
import type { AppError } from "../../contracts/result";
import {
  addProjectExtensionFn,
  listProjectExtensionsFn,
  removeProjectExtensionFn,
} from "../../server/functions/project-extension";

const LIST_REFRESH_MS = 1000;

function formatElapsed(startedAt: string, finishedAt: string | null, now: number): string {
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : now;
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

type TransientExtensionStatus = Exclude<ProjectExtension["status"], "installed">;

function statusLabel(status: TransientExtensionStatus): string {
  return status === "installing" ? "安装中" : "安装失败";
}

function statusClass(status: TransientExtensionStatus): string {
  return status === "installing"
    ? "border-status-warning/40 bg-status-warning/10 text-status-warning"
    : "border-destructive/40 bg-destructive/5 text-destructive";
}

export function ProjectExtensionsPanel({
  projectId,
  initial,
  fallbackEnvironmentKind,
}: {
  projectId: string;
  initial: ProjectResult<ProjectExtensionList>;
  fallbackEnvironmentKind: EnvironmentKind;
}) {
  const [listResult, setListResult] = useState(initial);
  const [source, setSource] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<AppError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [confirmSource, setConfirmSource] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectExtension | null>(null);
  const [deleteError, setDeleteError] = useState<AppError | null>(null);
  const [removing, setRemoving] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  const trackedJobIds = useRef<string[]>([]);

  async function refresh() {
    try {
      const result = await listProjectExtensionsFn({
        data: {
          projectId,
          ...(trackedJobIds.current.length > 0 ? { transientJobIds: trackedJobIds.current } : {}),
        },
      });
      setListResult(result);
    } catch {}
  }

  useEffect(() => {
    let stopped = false;
    let reading = false;
    const timer = window.setInterval(() => {
      if (reading || document.visibilityState !== "visible") return;
      reading = true;
      void listProjectExtensionsFn({
        data: {
          projectId,
          ...(trackedJobIds.current.length > 0 ? { transientJobIds: trackedJobIds.current } : {}),
        },
      })
        .then((result) => {
          if (!stopped) setListResult(result);
        })
        .catch(() => {})
        .finally(() => {
          reading = false;
        });
    }, LIST_REFRESH_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [projectId]);

  const data = listResult.ok ? listResult.data : null;
  const environmentKind = data?.environmentKind ?? fallbackEnvironmentKind;
  const items = data?.items ?? [];
  const installedItems = items.filter((item) => item.status === "installed");
  const transientItems = items.filter((item) => item.status !== "installed");
  const hasInstalling = transientItems.some((item) => item.status === "installing");

  useEffect(() => {
    if (!hasInstalling) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasInstalling]);

  const trimmedSource = source.trim();
  const sourceKind = trimmedSource ? classifyProjectExtensionSource(trimmedSource) : null;

  function requestInstall() {
    setSubmitError(null);
    if (!trimmedSource) {
      setFieldError("请输入扩展来源");
      return;
    }
    if (trimmedSource.length > 2000) {
      setFieldError("扩展来源最多 2000 字");
      return;
    }
    if (trimmedSource.startsWith("-")) {
      setFieldError("扩展来源不能以 - 开头");
      return;
    }
    setFieldError(null);
    if (sourceKind === "local") {
      setConfirmSource(trimmedSource);
      return;
    }
    void install(trimmedSource, false);
  }

  async function install(value: string, confirmedLocal: boolean) {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await addProjectExtensionFn({
        data: {
          projectId,
          source: value,
          ...(confirmedLocal ? { confirmedLocalExtension: true } : {}),
        },
      });
      if (!result.ok) {
        setSubmitError(result.error);
        setFieldError(result.fieldErrors?.source ?? null);
        return;
      }
      setConfirmSource(null);
      setSource("");
      setFieldError(null);
      trackedJobIds.current = [result.data.id];
      setListResult((previous) =>
        previous.ok
          ? {
              ...previous,
              data: {
                ...previous.data,
                items: [
                  result.data,
                  ...previous.data.items.filter(
                    (item) => item.id !== result.data.id && item.status !== "failed",
                  ),
                ],
              },
            }
          : previous,
      );
      void refresh();
    } catch {
      setSubmitError({
        code: "internal",
        message: "请求失败，请稍后重试。",
        requestId: "client",
      });
    } finally {
      setSubmitting(false);
    }
  }

  const renderItem = (item: ProjectExtension) => {
    const portabilityWarning =
      item.sourceKind === "local"
        ? projectExtensionPortabilityWarning(item.source, environmentKind)
        : undefined;
    return (
      <li key={item.id} data-testid={`project-extension-item-${item.id}`} className="py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-mono text-xs leading-6 break-all">{item.source}</p>
            {(item.status !== "installed" || item.sourceKind === "local") && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {item.status !== "installed" && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${statusClass(item.status)}`}
                  >
                    {item.status === "installing" && (
                      <Icon as={LoaderCircle} className="size-3 animate-spin" />
                    )}
                    {statusLabel(item.status)}
                  </span>
                )}
                {item.status === "installing" && (
                  <span>{formatElapsed(item.startedAt, item.finishedAt, clock)}</span>
                )}
                {item.sourceKind === "local" && (
                  <span className="text-status-warning">仅当前宿主</span>
                )}
              </div>
            )}
            {item.status !== "installed" && (
              <p
                className={`mt-2 text-xs leading-6 break-words ${item.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                data-testid={`project-extension-message-${item.id}`}
              >
                {item.message}
              </p>
            )}
            {portabilityWarning && (
              <p className="mt-1 text-xs leading-6 text-status-warning">{portabilityWarning}</p>
            )}
          </div>
          {item.status === "installed" && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid={`project-extension-remove-${item.id}`}
              onClick={() => {
                setDeleteTarget(item);
                setDeleteError(null);
              }}
            >
              删除
            </Button>
          )}
        </div>
        {item.status !== "installed" && (
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-muted-foreground select-none">
              安装输出
            </summary>
            <pre
              className="mt-2 max-h-56 overflow-auto rounded-control border border-border bg-code-background p-2.5 font-mono text-[11px] leading-5 whitespace-pre-wrap break-words"
              data-testid={`project-extension-output-${item.id}`}
            >
              {item.output || "暂无输出"}
            </pre>
          </details>
        )}
      </li>
    );
  };

  async function removeExtension(target: ProjectExtension) {
    setRemoving(true);
    setDeleteError(null);
    try {
      const result = await removeProjectExtensionFn({
        data: { projectId, id: target.id },
      });
      if (!result.ok) {
        setDeleteError(result.error);
        return;
      }
      setDeleteTarget(null);
      setListResult((previous) =>
        previous.ok
          ? {
              ...previous,
              data: {
                ...previous.data,
                items: previous.data.items.filter((item) => item.id !== target.id),
              },
            }
          : previous,
      );
      void refresh();
    } catch {
      setDeleteError({
        code: "internal",
        message: "请求失败，请稍后重试。",
        requestId: "client",
      });
    } finally {
      setRemoving(false);
    }
  }

  return (
    <SettingsSection
      title="Pi 扩展"
      description="为当前 Project 添加 Pi extension。安装由当前宿主的 pi install 在后台执行，进度会实时更新；安装完成后的工作会话会加载该扩展。"
      testId="project-extensions-section"
      divided={false}
    >
      <div
        role="note"
        data-testid="project-extension-lease-warning"
        className="mb-5 flex gap-2.5 rounded-container border border-status-warning/40 bg-status-warning/5 px-4 py-3 text-xs leading-6"
      >
        <Icon as={AlertTriangle} className="mt-1 size-4 shrink-0 text-status-warning" />
        <p>{PROJECT_EXTENSION_LEASE_WARNING}</p>
      </div>

      <form
        className="mb-6 flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          requestInstall();
        }}
      >
        <Field
          label="扩展来源"
          error={fieldError}
          hint={`支持 npm:xxx、git:xxx、https://…、本地路径等 Pi install 来源。当前 Project 环境为${projectExtensionEnvironmentLabel(environmentKind)}。`}
        >
          <Input
            value={source}
            onChange={(event) => {
              setSource(event.target.value);
              setFieldError(null);
            }}
            placeholder="例如 npm:pi-web-access 或 git:github.com/…"
            data-testid="project-extension-source-input"
            autoComplete="off"
          />
        </Field>
        <div className="flex items-center gap-2">
          <Button type="submit" loading={submitting} data-testid="project-extension-add-button">
            添加
          </Button>
        </div>
        {submitError && <ResultError error={submitError} testId="project-extension-submit-error" />}
      </form>

      {!listResult.ok && (
        <ResultError error={listResult.error} testId="project-extension-list-error" />
      )}

      {listResult.ok && items.length === 0 && (
        <p className="text-xs leading-6 text-muted-foreground">还没有安装扩展。</p>
      )}

      {transientItems.length > 0 && (
        <ul className="flex flex-col divide-y divide-border border-y border-border">
          {transientItems.map(renderItem)}
        </ul>
      )}

      {installedItems.length > 0 && (
        <section className={transientItems.length > 0 ? "mt-6" : undefined}>
          <h3 className="mb-2 text-sm font-medium" data-testid="project-extension-installed-title">
            已安装
          </h3>
          <ul className="flex flex-col divide-y divide-border border-y border-border">
            {installedItems.map(renderItem)}
          </ul>
        </section>
      )}

      <Dialog
        open={confirmSource !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) {
            setConfirmSource(null);
            setSubmitError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>确认安装本地扩展</DialogTitle>
          <DialogDescription>
            {confirmSource && <span className="font-mono break-all">{confirmSource}</span>}
          </DialogDescription>
          {confirmSource && (
            <>
              <div
                role="alert"
                data-testid="project-extension-confirm-warning"
                className="flex gap-2.5 rounded-container border border-destructive/40 bg-destructive/5 px-4 py-3 text-xs leading-6 text-destructive"
              >
                <Icon as={AlertTriangle} className="mt-1 size-4 shrink-0 text-destructive" />
                <p>
                  {projectExtensionPortabilityWarning(confirmSource, environmentKind) ??
                    "这是本地路径扩展，仅当前宿主可用。"}
                </p>
              </div>
            </>
          )}
          {submitError && (
            <ResultError error={submitError} testId="project-extension-confirm-error" />
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={submitting}
              onClick={() => {
                setConfirmSource(null);
                setSubmitError(null);
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={submitting}
              data-testid="project-extension-confirm-button"
              onClick={() => {
                if (confirmSource) void install(confirmSource, true);
              }}
            >
              仍然安装到当前宿主
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>确认删除扩展</DialogTitle>
          <DialogDescription>
            {deleteTarget && <span className="font-mono break-all">{deleteTarget.source}</span>}
          </DialogDescription>
          <p className="text-xs leading-6 text-muted-foreground">
            将从当前 Project 的 Pi profile 中移除该扩展，不会删除本地插件文件。
          </p>
          {deleteError && (
            <ResultError error={deleteError} testId="project-extension-delete-error" />
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={removing}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={removing}
              data-testid="project-extension-delete-confirm"
              onClick={() => {
                if (deleteTarget) void removeExtension(deleteTarget);
              }}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
