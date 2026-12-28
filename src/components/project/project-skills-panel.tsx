import { useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  LoaderCircle,
  RefreshCw,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import type {
  ProjectSkillArchiveInspection,
  ProjectSkillInstallResult,
  ProjectSkillsList,
} from "../../contracts/project-skills";
import type { AppError } from "../../contracts/result";
import {
  inspectProjectSkillsZipFn,
  installProjectSkillsNpxFn,
  installProjectSkillsZipFn,
  listProjectSkillsFn,
  setProjectGlobalSkillsEnabledFn,
} from "../../server/functions/project-skills";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { ResultError } from "./result-error";
import { SettingsSection } from "./settings-section";

const MAX_ZIP_BYTES = 4 * 1024 * 1024;

function requestFailure(): AppError {
  return { code: "internal", message: "请求失败，请稍后重试。", requestId: "client" };
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const SOURCE_LABELS = {
  project: "项目",
  workspace: "工作区",
  global: "全局",
} as const;

const SOURCE_BADGE_CLASSES = {
  project: "border-status-success/40 bg-status-success/10 text-status-success",
  workspace: "border-border bg-muted text-foreground",
  global: "border-border bg-background text-muted-foreground",
} as const;

function ZipInstallDialog({
  projectId,
  open,
  onOpenChange,
  onInstalled,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInstalled: (result: ProjectSkillInstallResult) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [archiveBase64, setArchiveBase64] = useState<string | null>(null);
  const [inspection, setInspection] = useState<ProjectSkillArchiveInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) return;
    setFile(null);
    setArchiveBase64(null);
    setInspection(null);
    setInspecting(false);
    setInstalling(false);
    setError(null);
    setFileError(null);
  }, [open]);

  async function selectFile(nextFile: File) {
    setError(null);
    setFileError(null);
    setInspection(null);
    setArchiveBase64(null);
    setFile(nextFile);
    if (!nextFile.name.toLowerCase().endsWith(".zip")) {
      setFileError("请选择 .zip 压缩包");
      return;
    }
    if (nextFile.size === 0) {
      setFileError("压缩包为空");
      return;
    }
    if (nextFile.size > MAX_ZIP_BYTES) {
      setFileError("压缩包过大（最多 4MB）");
      return;
    }
    setInspecting(true);
    try {
      const base64 = await fileToBase64(nextFile);
      setArchiveBase64(base64);
      const result = await inspectProjectSkillsZipFn({
        data: { projectId, archiveBase64: base64 },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setInspection(result.data);
    } catch {
      setError(requestFailure());
    } finally {
      setInspecting(false);
    }
  }

  async function install() {
    if (!archiveBase64 || !inspection?.valid || installing) return;
    setInstalling(true);
    setError(null);
    try {
      const result = await installProjectSkillsZipFn({
        data: { projectId, archiveBase64 },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onInstalled(result.data);
      onOpenChange(false);
    } catch {
      setError(requestFailure());
    } finally {
      setInstalling(false);
    }
  }

  function clearFile() {
    setFile(null);
    setArchiveBase64(null);
    setInspection(null);
    setFileError(null);
    setError(null);
    setInspecting(false);
    if (inputRef.current) inputRef.current.value = "";
  }

  const validationError = inspection && !inspection.valid ? inspection.error : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="project-skills-zip-dialog">
        <DialogTitle>从 ZIP 安装技能</DialogTitle>
        <DialogDescription>确认压缩包符合技能规范后，技能会放入项目技能目录。</DialogDescription>
        <div className="flex flex-col gap-3">
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip"
            className="sr-only"
            data-testid="project-skills-zip-input"
            onChange={(event) => {
              const selected = event.target.files?.[0];
              if (selected) void selectFile(selected);
            }}
          />
          {file ? (
            <div className="flex items-center justify-between gap-3 rounded-container border border-border px-3 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-xs font-medium">{file.name}</p>
                <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                  {formatFileSize(file.size)}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="移除文件"
                disabled={installing}
                onClick={clearFile}
              >
                <Icon as={X} />
              </Button>
            </div>
          ) : (
            <button
              type="button"
              data-testid="project-skills-zip-dropzone"
              className="flex min-h-28 w-full flex-col items-center justify-center gap-1.5 rounded-container border border-dashed border-border bg-muted/20 px-4 py-5 text-center outline-none transition-colors hover:border-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={() => inputRef.current?.click()}
              onDragOver={(event) => {
                event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                const dropped = event.dataTransfer.files?.[0];
                if (dropped) void selectFile(dropped);
              }}
            >
              <Icon as={Upload} size={18} className="text-muted-foreground" />
              <span className="text-xs font-medium">选择 ZIP 文件</span>
              <span className="text-[11px] leading-5 text-muted-foreground">
                包含 SKILL.md 的技能压缩包
              </span>
            </button>
          )}
          {inspecting && (
            <p
              role="status"
              data-testid="project-skills-zip-inspecting"
              className="flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              <Icon as={LoaderCircle} size={14} className="animate-spin" />
              正在校验 SKILL.md…
            </p>
          )}
          {fileError && (
            <p role="alert" className="text-xs leading-6 text-destructive">
              {fileError}
            </p>
          )}
          {inspection?.valid && (
            <p
              data-testid="project-skills-zip-validation"
              className="flex items-start gap-1.5 text-xs leading-6 text-status-success"
            >
              <Icon as={CheckCircle2} size={14} className="mt-1 shrink-0" />
              SKILL.md 校验通过 · {inspection.skills.map((skill) => skill.name).join(", ")}
            </p>
          )}
          {validationError && (
            <p
              role="alert"
              data-testid="project-skills-zip-validation-error"
              className="rounded-control border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-6 text-destructive"
            >
              {validationError}
            </p>
          )}
          {error && <ResultError error={error} testId="project-skills-zip-error" />}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={installing}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            loading={installing}
            disabled={!inspection?.valid || !archiveBase64 || inspecting}
            onClick={() => void install()}
          >
            安装
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NpxInstallDialog({
  projectId,
  open,
  onOpenChange,
  onInstalled,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInstalled: (result: ProjectSkillInstallResult) => void;
}) {
  const [source, setSource] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);

  useEffect(() => {
    if (open) return;
    setSource("");
    setInstalling(false);
    setInstalled(null);
    setError(null);
    setFieldError(null);
  }, [open]);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && installing) return;
    onOpenChange(nextOpen);
  }

  async function install() {
    if (installing || installed) return;
    const trimmed = source.trim();
    setError(null);
    if (!trimmed) {
      setFieldError("请填写技能来源");
      return;
    }
    setFieldError(null);
    setInstalling(true);
    try {
      const result = await installProjectSkillsNpxFn({ data: { projectId, source: trimmed } });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onInstalled(result.data);
      setInstalled(result.data.installed);
    } catch {
      setError(requestFailure());
    } finally {
      setInstalling(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent data-testid="project-skills-npx-dialog" showCloseButton={!installing}>
        <DialogTitle>用 npx skills 安装</DialogTitle>
        <DialogDescription>
          在宿主上运行 npx skills，完成后技能会加入项目技能目录。
        </DialogDescription>
        <div className="flex flex-col gap-3">
          <Field label="来源" hint="填写 npx skills 可识别的来源。" error={fieldError ?? undefined}>
            <Input
              value={source}
              placeholder="vercel-labs/agent-skills"
              disabled={installing || installed !== null}
              autoComplete="off"
              data-testid="project-skills-npx-source"
              onChange={(event) => {
                setSource(event.target.value);
                if (fieldError) setFieldError(null);
                if (error) setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void install();
                }
              }}
            />
          </Field>
          <p
            role="note"
            className="rounded-container border border-border bg-muted/20 px-3 py-2 text-[11px] leading-5 text-muted-foreground"
          >
            命令在宿主机上以受限环境执行，不经过 Project
            环境；安装结果通过校验后才会写入项目技能目录。
          </p>
          {installing && (
            <div
              role="status"
              aria-live="polite"
              data-testid="project-skills-npx-progress"
              className="flex flex-col gap-1.5 rounded-container border border-border bg-background px-3 py-2.5 text-xs"
            >
              <p className="flex items-center gap-1.5 font-medium">
                <Icon as={LoaderCircle} size={14} className="animate-spin" />
                正在安装技能…
              </p>
              <p className="leading-5 text-muted-foreground">
                在宿主机上运行 npx skills，正在等待安装结果。
              </p>
            </div>
          )}
          {installed && (
            <div
              role="status"
              aria-live="polite"
              data-testid="project-skills-npx-success"
              className="flex flex-col gap-1.5 rounded-container border border-status-success/40 bg-status-success/10 px-3 py-2.5 text-xs"
            >
              <p className="flex items-center gap-1.5 font-medium text-status-success">
                <Icon as={CheckCircle2} size={14} />
                安装成功
              </p>
              <p className="leading-5 text-muted-foreground">
                已安装：{installed.join("、")}，项目技能列表已更新。
              </p>
            </div>
          )}
          {error && <ResultError error={error} testId="project-skills-npx-error" />}
        </div>
        <DialogFooter>
          {installed ? (
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              关闭
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={installing}
                onClick={() => onOpenChange(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                loading={installing}
                disabled={!source.trim() || installing}
                onClick={() => void install()}
              >
                {error ? "重新安装" : "安装"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectSkillsPanel({ projectId }: { projectId: string }) {
  const [list, setList] = useState<ProjectSkillsList | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [togglePending, setTogglePending] = useState(false);
  const [optimisticToggle, setOptimisticToggle] = useState<boolean | null>(null);
  const [toggleError, setToggleError] = useState<AppError | null>(null);
  const [copied, setCopied] = useState(false);
  const [zipOpen, setZipOpen] = useState(false);
  const [npxOpen, setNpxOpen] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setList(null);
    setLoadError(null);
    void listProjectSkillsFn({ data: { projectId } })
      .then((result) => {
        if (cancelled) return;
        if (result.ok) setList(result.data);
        else setLoadError(result.error);
      })
      .catch(() => {
        if (!cancelled) setLoadError(requestFailure());
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, [projectId]);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    setLoadError(null);
    try {
      const result = await listProjectSkillsFn({ data: { projectId, refresh: true } });
      if (!result.ok) {
        setLoadError(result.error);
        return;
      }
      setList(result.data);
    } catch {
      setLoadError(requestFailure());
    } finally {
      setRefreshing(false);
    }
  }

  async function toggleGlobal(enabled: boolean) {
    if (togglePending || !list) return;
    setTogglePending(true);
    setOptimisticToggle(enabled);
    setToggleError(null);
    try {
      const result = await setProjectGlobalSkillsEnabledFn({
        data: { projectId, enabled },
      });
      if (!result.ok) {
        setToggleError(result.error);
        return;
      }
      setList(result.data);
    } catch {
      setToggleError(requestFailure());
    } finally {
      setOptimisticToggle(null);
      setTogglePending(false);
    }
  }

  async function copyDirectory() {
    if (!list) return;
    try {
      await navigator.clipboard.writeText(list.skillsDirectory);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  function applyInstall(result: ProjectSkillInstallResult) {
    setList(result.list);
    setLoadError(null);
  }

  const skills = list?.skills ?? [];
  const globalChecked = optimisticToggle ?? list?.globalSkillsEnabled ?? false;

  return (
    <>
      <SettingsSection
        title="Pi 技能"
        description="项目内同名技能优先于全局技能。"
        testId="project-skills-section"
        divided={false}
      >
        <div className="flex items-center justify-between gap-4 rounded-container border border-border px-4 py-3">
          <div className="min-w-0">
            <p className="text-xs font-medium">使用全局 Pi 技能</p>
            <p className="mt-1 text-xs leading-6 text-muted-foreground">
              同时加载 <code className="font-mono text-[11px]">~/.agents/skills</code> 和{" "}
              <code className="font-mono text-[11px]">~/.pi/agent/skills</code>。
            </p>
          </div>
          <Switch
            aria-label="使用全局 Pi 技能"
            data-testid="project-skills-global-toggle"
            checked={globalChecked}
            disabled={!list || togglePending}
            onCheckedChange={(checked) => void toggleGlobal(checked)}
          />
        </div>
        {toggleError && (
          <div className="mt-3">
            <ResultError error={toggleError} testId="project-skills-toggle-error" />
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title="项目技能"
        actions={
          <>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="project-skills-install-zip"
              onClick={() => setZipOpen(true)}
            >
              <Icon as={Upload} size={14} />
              从 ZIP 安装
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="project-skills-install-npx"
              onClick={() => setNpxOpen(true)}
            >
              <Icon as={Terminal} size={14} />
              npx skills 安装
            </Button>
          </>
        }
        testId="project-skills-project-section"
      >
        <div className="rounded-container border border-border bg-muted/20 px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium">项目技能目录</p>
              {list ? (
                <code
                  data-testid="project-skills-directory"
                  className="mt-1 block font-mono text-[11px] leading-5 break-all text-muted-foreground"
                >
                  {list.skillsDirectory}
                </code>
              ) : (
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {loading ? "正在读取…" : "目录暂不可用"}
                </p>
              )}
            </div>
            {list && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="复制项目技能目录"
                data-testid="project-skills-copy-directory"
                onClick={() => void copyDirectory()}
              >
                <Icon as={copied ? Check : Copy} />
              </Button>
            )}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-muted-foreground">
            也可以把技能文件夹直接拷贝到这个目录。
          </p>
        </div>
      </SettingsSection>

      <SettingsSection
        title="可用技能"
        actions={
          <>
            {list && (
              <span
                data-testid="project-skills-count"
                className="font-mono text-[11px] text-muted-foreground"
              >
                {skills.length} 个
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={refreshing}
              data-testid="project-skills-refresh"
              onClick={() => void refresh()}
            >
              {!refreshing && <Icon as={RefreshCw} size={14} />}
              重新扫描
            </Button>
          </>
        }
        testId="project-skills-list-section"
      >
        <div className="flex flex-col gap-3" aria-busy={loading || refreshing}>
          {loadError && <ResultError error={loadError} testId="project-skills-error" />}
          {loading && !list ? (
            <div
              data-testid="project-skills-loading"
              className="flex items-center gap-2 rounded-container border border-dashed border-border px-4 py-5 text-xs text-muted-foreground"
            >
              <Icon as={LoaderCircle} size={14} className="animate-spin" />
              正在读取技能…
            </div>
          ) : skills.length === 0 ? (
            <div
              data-testid="project-skills-empty"
              className="rounded-container border border-dashed border-border px-4 py-5 text-xs leading-6 text-muted-foreground"
            >
              还没有可用技能。可以把技能文件夹拷贝到上面的目录，或使用上方安装按钮。
            </div>
          ) : (
            <ul
              data-testid="project-skills-list"
              className="flex flex-col divide-y divide-border overflow-hidden rounded-container border border-border"
            >
              {skills.map((skill) => (
                <li
                  key={skill.name}
                  data-testid={`project-skill-${skill.name}`}
                  className="flex flex-col gap-1 px-4 py-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-medium">{skill.name}</span>
                    <span
                      data-testid={`project-skill-${skill.name}-source`}
                      className={`rounded-full border px-1.5 py-0.5 text-[10px] leading-4 ${SOURCE_BADGE_CLASSES[skill.source]}`}
                    >
                      {SOURCE_LABELS[skill.source]}
                    </span>
                    {skill.overridesGlobal && (
                      <span
                        data-testid={`project-skill-${skill.name}-override`}
                        className="text-[11px] text-muted-foreground"
                      >
                        覆盖全局同名项
                      </span>
                    )}
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">{skill.description}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingsSection>

      <ZipInstallDialog
        projectId={projectId}
        open={zipOpen}
        onOpenChange={setZipOpen}
        onInstalled={applyInstall}
      />
      <NpxInstallDialog
        projectId={projectId}
        open={npxOpen}
        onOpenChange={setNpxOpen}
        onInstalled={applyInstall}
      />
    </>
  );
}
