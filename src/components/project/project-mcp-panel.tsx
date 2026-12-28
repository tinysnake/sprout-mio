import { useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { AlertTriangle, CheckCircle2, CircleHelp } from "lucide-react";
import { projectMcpServerNameSchema, type ProjectMcpServerList } from "../../contracts/project-mcp";
import type { ProjectResult } from "../../contracts/project";
import type { AppError } from "../../contracts/result";
import {
  maskMcpServerConfig,
  mcpServerNamespace,
  parseMcpImportJson,
} from "../../lib/project-mcp-config";
import {
  removeProjectMcpServerFn,
  saveProjectMcpServersFn,
  setProjectMcpServerEnabledFn,
} from "../../server/functions/project-mcp";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Textarea } from "../ui/textarea";
import { ProjectMcpCard } from "./project-mcp-card";
import { ResultError } from "./result-error";
import { SettingsSection } from "./settings-section";

function clientFailure(message: string): AppError {
  return { code: "validation_failed", message, requestId: "client" };
}

function requestFailure(): AppError {
  return { code: "internal", message: "请求失败，请稍后重试。", requestId: "client" };
}

export function ProjectMcpPanel({
  projectId,
  initial,
}: {
  projectId: string;
  initial: ProjectResult<ProjectMcpServerList>;
}) {
  const [listResult, setListResult] = useState(initial);
  const [jsonText, setJsonText] = useState("");
  const [singleName, setSingleName] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<AppError | null>(null);
  const [pendingToggle, setPendingToggle] = useState<string | null>(null);
  const [actionError, setActionError] = useState<AppError | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<AppError | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [editorHeight, setEditorHeight] = useState<number>();

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const syncHeight = () => setEditorHeight(textarea.getBoundingClientRect().height);
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, []);

  const parsed = useMemo(() => (jsonText.trim() ? parseMcpImportJson(jsonText) : null), [jsonText]);
  const parseError = parsed && !parsed.ok ? parsed.message : null;
  const configuredServers = listResult.ok ? listResult.data.servers : [];
  const trimmedName = singleName.trim();

  const nameError = useMemo(() => {
    if (!parsed?.ok || parsed.kind !== "single" || !trimmedName) return undefined;
    const checked = projectMcpServerNameSchema.safeParse(trimmedName);
    if (!checked.success) return checked.error.issues[0]?.message ?? "MCP 名称不合法";
    const namespace = mcpServerNamespace(checked.data);
    const conflict = configuredServers.find(
      (server) => server.name !== checked.data && mcpServerNamespace(server.name) === namespace,
    );
    if (conflict) return `名称与已配置的 ${conflict.name} 冲突（- 和 _ 视为相同）`;
    return undefined;
  }, [configuredServers, parsed, trimmedName]);

  const singleNameReady =
    parsed?.ok !== true || parsed.kind !== "single" || (trimmedName.length > 0 && !nameError);
  const canSave = Boolean(parsed?.ok) && singleNameReady && !saving;

  const previewServers = useMemo(() => {
    if (!parsed?.ok) return [];
    if (parsed.kind === "wrapper") {
      return parsed.servers.map((server) => maskMcpServerConfig(server.name, server.config));
    }
    return [maskMcpServerConfig(trimmedName, parsed.config)];
  }, [parsed, trimmedName]);

  function clearDraft() {
    setJsonText("");
    setSingleName("");
    setSaveError(null);
  }

  async function saveDraft() {
    if (!parsed?.ok || !singleNameReady) return;
    if (parsed.kind === "single") {
      const checked = projectMcpServerNameSchema.safeParse(trimmedName);
      if (!checked.success) {
        setSaveError(clientFailure(checked.error.issues[0]?.message ?? "MCP 名称不合法"));
        return;
      }
      const namespace = mcpServerNamespace(checked.data);
      const conflict = configuredServers.find(
        (server) => server.name !== checked.data && mcpServerNamespace(server.name) === namespace,
      );
      if (conflict) {
        setSaveError(clientFailure(`名称与已配置的 ${conflict.name} 冲突（- 和 _ 视为相同）`));
        return;
      }
    }
    setSaving(true);
    setSaveError(null);
    try {
      const result = await saveProjectMcpServersFn({
        data: {
          projectId,
          json: jsonText,
          ...(parsed.kind === "single" ? { name: trimmedName } : {}),
        },
      });
      if (!result.ok) {
        setSaveError(result.error);
        return;
      }
      setListResult(result);
      clearDraft();
    } catch {
      setSaveError(requestFailure());
    } finally {
      setSaving(false);
    }
  }

  async function toggleServer(name: string, enabled: boolean) {
    setPendingToggle(name);
    setActionError(null);
    try {
      const result = await setProjectMcpServerEnabledFn({
        data: { projectId, name, enabled },
      });
      if (!result.ok) {
        setActionError(result.error);
        return;
      }
      setListResult(result);
    } catch {
      setActionError(requestFailure());
    } finally {
      setPendingToggle(null);
    }
  }

  async function removeServer() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await removeProjectMcpServerFn({
        data: { projectId, name: deleteTarget },
      });
      if (!result.ok) {
        setDeleteError(result.error);
        return;
      }
      setListResult(result);
      setDeleteTarget(null);
    } catch {
      setDeleteError(requestFailure());
    } finally {
      setDeleting(false);
    }
  }

  return (
    <SettingsSection
      title="MCP servers"
      description="从 Pi、Claude Code 或 Codex 的 JSON 导入 MCP server。保存后每个 server 以卡片展示，敏感值不会发送到页面。"
      testId="project-mcp-section"
      divided={false}
    >
      <div
        role="note"
        data-testid="project-mcp-warning"
        className="mb-5 flex gap-2.5 rounded-container border border-status-warning/40 bg-status-warning/5 px-4 py-3 text-xs leading-6"
      >
        <Icon as={AlertTriangle} className="mt-1 size-4 shrink-0 text-status-warning" />
        <p>MCP server 在宿主运行，不受 Sprout 租约限制。只添加你信任的 server。</p>
      </div>

      <div className="flex flex-col gap-8">
        <div className="grid gap-6 desktop:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
          <div className="min-w-0">
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void saveDraft();
              }}
            >
              <Field
                label="MCP JSON"
                labelAction={
                  <Popover.Root>
                    <Popover.Trigger
                      type="button"
                      aria-label="MCP JSON 格式说明"
                      data-testid="project-mcp-json-help-trigger"
                      className="grid size-6 shrink-0 cursor-pointer list-none place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <CircleHelp size={16} aria-hidden="true" />
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-50">
                        <Popover.Popup
                          className="w-80 max-w-[calc(100vw-3rem)] rounded-container border border-border bg-popover p-4 text-xs leading-6 text-popover-foreground shadow-md outline-none"
                          data-testid="project-mcp-json-help"
                        >
                          <p>
                            支持 Pi / Claude Code 的{" "}
                            <code className="rounded-sm bg-code-background px-1 py-0.5 font-mono text-[11px]">
                              {'{"mcpServers":{}}'}
                            </code>{" "}
                            与 Codex 的{" "}
                            <code className="rounded-sm bg-code-background px-1 py-0.5 font-mono text-[11px]">
                              {'{"mcp_servers":{}}'}
                            </code>
                            ，也支持直接粘贴单个 server 对象。
                          </p>
                        </Popover.Popup>
                      </Popover.Positioner>
                    </Popover.Portal>
                  </Popover.Root>
                }
                error={parseError ?? undefined}
              >
                <Textarea
                  ref={textareaRef}
                  value={jsonText}
                  onChange={(event) => {
                    setJsonText(event.target.value);
                    setSaveError(null);
                  }}
                  placeholder="粘贴 mcpServers、mcp_servers 或单个 server 配置 JSON…"
                  rows={14}
                  spellCheck={false}
                  autoComplete="off"
                  data-testid="project-mcp-json-input"
                  className="min-h-56 font-mono text-xs leading-5"
                />
              </Field>

              {parsed?.ok && (
                <p
                  role="status"
                  data-testid="project-mcp-json-status"
                  className="flex items-center gap-1.5 text-xs text-status-success"
                >
                  <Icon as={CheckCircle2} size={14} />
                  <span>
                    JSON 有效 ·{" "}
                    {parsed.kind === "wrapper"
                      ? `${parsed.servers.length} 个 server`
                      : "单个 server"}
                  </span>
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  disabled={!canSave}
                  loading={saving}
                  data-testid="project-mcp-save-button"
                >
                  {parsed?.ok && parsed.kind === "wrapper"
                    ? `保存 ${parsed.servers.length} 个 server`
                    : "保存"}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={saving || (!jsonText && !singleName)}
                  onClick={clearDraft}
                  data-testid="project-mcp-clear-button"
                >
                  清空
                </Button>
              </div>
              {saveError && <ResultError error={saveError} testId="project-mcp-save-error" />}
            </form>
          </div>

          <div className="min-w-0">
            <section data-testid="project-mcp-preview">
              <div className="mb-1.75 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">待保存预览</h3>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {previewServers.length} 个 server
                </span>
              </div>
              {parsed?.ok ? (
                <div className="flex flex-col gap-3" data-testid="project-mcp-preview-list">
                  {previewServers.map((server, index) => (
                    <ProjectMcpCard
                      key={parsed.kind === "single" ? "single" : `${server.name}-${index}`}
                      server={server}
                      preview
                      editableName={
                        parsed.kind === "single"
                          ? {
                              value: singleName,
                              onChange: (value) => {
                                setSingleName(value);
                                setSaveError(null);
                              },
                              error: nameError,
                              hint:
                                trimmedName.length === 0 ? "在标题填写 MCP 名称后保存" : undefined,
                            }
                          : undefined
                      }
                    />
                  ))}
                </div>
              ) : (
                <div
                  data-testid="project-mcp-preview-empty"
                  style={editorHeight === undefined ? undefined : { height: editorHeight }}
                  className={`flex items-center justify-center rounded-container border border-dashed border-border px-6 text-center text-xs leading-6 text-muted-foreground ${
                    editorHeight === undefined ? "h-72" : ""
                  }`}
                >
                  粘贴有效 JSON 后，这里会显示待保存的 MCP 卡片预览。
                </div>
              )}
            </section>
          </div>
        </div>

        <section className="border-t border-border pt-6" data-testid="project-mcp-configured">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">已配置</h3>
            <span className="font-mono text-[11px] text-muted-foreground">
              {configuredServers.length} 个 server
            </span>
          </div>
          {!listResult.ok && (
            <ResultError error={listResult.error} testId="project-mcp-list-error" />
          )}
          {listResult.ok && configuredServers.length === 0 && (
            <div className="rounded-container border border-dashed border-border px-4 py-8 text-center text-xs leading-6 text-muted-foreground">
              还没有配置 MCP server。在左侧粘贴 JSON 后保存。
            </div>
          )}
          {listResult.ok && configuredServers.length > 0 && (
            <>
              {actionError && (
                <div className="mb-3">
                  <ResultError error={actionError} testId="project-mcp-action-error" />
                </div>
              )}
              <ul className="flex flex-col gap-3" data-testid="project-mcp-configured-list">
                {configuredServers.map((server) => (
                  <li key={server.name} className="min-w-0">
                    <ProjectMcpCard
                      server={server}
                      toggling={pendingToggle !== null}
                      onToggle={(enabled) => void toggleServer(server.name, enabled)}
                      onDelete={() => {
                        setDeleteTarget(server.name);
                        setDeleteError(null);
                      }}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </div>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>删除 MCP server</DialogTitle>
          <DialogDescription>
            {deleteTarget && <span className="font-mono break-all">{deleteTarget}</span>}
          </DialogDescription>
          <p className="text-xs leading-6 text-muted-foreground">
            将从当前 Project 的 Pi profile 中移除该 MCP server，不会修改仓库文件。
          </p>
          {deleteError && <ResultError error={deleteError} testId="project-mcp-delete-error" />}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={deleting}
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
              loading={deleting}
              data-testid="project-mcp-delete-confirm"
              onClick={() => void removeServer()}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
