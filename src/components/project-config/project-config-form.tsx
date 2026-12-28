import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { EnvironmentKind } from "../../contracts/environment";
import { gitRemoteInput } from "../../contracts/project-config";
import type { ProjectProfile, ProjectSourcePreview } from "../../contracts/project-config";
import type { FieldErrors, ProjectResult } from "../../contracts/project";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { toAppError } from "../../contracts/result";
import type { AppError } from "../../contracts/result";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { ResultError } from "../project/result-error";
import { SettingsSection } from "../project/settings-section";
import { ENVIRONMENT_KIND_OPTIONS } from "../environment/labels";

export type ProjectConfigDraft = {
  source: string;
  defaultBranch: string;
  environmentKind: EnvironmentKind;
  containerImage: string;
};

function draftFrom(profile: ProjectProfile): ProjectConfigDraft {
  return {
    source: profile.workDirectory ?? profile.gitRemote ?? "",
    defaultBranch: profile.defaultBranch,
    environmentKind: profile.environmentKind,
    containerImage: profile.containerImage ?? "",
  };
}

export function ProjectConfigForm({
  profile,
  preview,
  submit,
  onSaved,
}: {
  profile: ProjectProfile;
  preview: (draft: ProjectConfigDraft) => Promise<ProjectResult<ProjectSourcePreview>>;
  submit: (
    draft: ProjectConfigDraft,
    source?: { value: string; initializeGit?: boolean },
  ) => Promise<ProjectResult<ProjectProfile>>;
  onSaved: () => void;
}) {
  const initial = draftFrom(profile);
  const [draft, setDraft] = useState(initial);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [dialog, setDialog] = useState<{ kind: "init"; path: string } | { kind: "remote" }>();
  const [remote, setRemote] = useState("");
  // 以 projectId 为同步主键，同 timestamp 的不同 Project 不会互相串草稿。
  const synced = useRef({ id: profile.projectId, draft: initial });
  const currentId = useRef(profile.projectId);
  currentId.current = profile.projectId;

  useEffect(() => {
    const next = draftFrom(profile);
    const sameObject = synced.current.id === profile.projectId;
    const unchanged =
      synced.current.draft.source === next.source &&
      synced.current.draft.defaultBranch === next.defaultBranch &&
      synced.current.draft.environmentKind === next.environmentKind &&
      synced.current.draft.containerImage === next.containerImage;
    if (sameObject && unchanged) return;
    synced.current = { id: profile.projectId, draft: next };
    setDraft(next);
    if (!sameObject) {
      setSaved(false);
      setError(null);
      setFieldErrors({});
    }
  }, [profile]);

  const sourceChanged =
    draft.source.trim() !== initial.source || draft.environmentKind !== initial.environmentKind;
  const dirty =
    sourceChanged ||
    draft.defaultBranch !== initial.defaultBranch ||
    draft.containerImage !== initial.containerImage;
  const usesRemote =
    draft.environmentKind === "container" || draft.environmentKind === "remote_machine";
  const showBranch =
    usesRemote ||
    gitRemoteInput.safeParse(draft.source).success ||
    draft.source.startsWith("file://");

  function change<K extends keyof ProjectConfigDraft>(field: K, value: ProjectConfigDraft[K]) {
    setDraft((current) => ({ ...current, [field]: value }));
    setSaved(false);
    setError(null);
  }

  async function save(confirmed?: { value: string; initializeGit?: boolean }) {
    if (pending || !dirty) return;
    setPending(true);
    setError(null);
    setSaved(false);
    setFieldErrors({});
    const targetId = profile.projectId;
    try {
      let selection = confirmed;
      if (!selection && sourceChanged) {
        const result = await preview(draft);
        if (currentId.current !== targetId) return;
        if (!result.ok) {
          setError(result.error);
          setFieldErrors(result.fieldErrors ?? {});
          return;
        }
        if (result.data.kind === "needs_init") {
          setDialog({ kind: "init", path: result.data.path });
          return;
        }
        if (result.data.kind === "needs_remote") {
          setRemote("");
          setDialog({ kind: "remote" });
          return;
        }
        if (result.data.kind === "remote" && result.data.url !== draft.source.trim()) {
          setDraft({ ...draft, source: result.data.url });
          return;
        }
        selection = { value: draft.source.trim() };
      }
      const result = await submit(draft, selection);
      if (currentId.current !== targetId) return;
      if (!result.ok) {
        setError(result.error);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      setDialog(undefined);
      setDraft(draftFrom(result.data));
      setSaved(true);
      onSaved();
    } catch (cause) {
      if (currentId.current !== targetId) return;
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      if (currentId.current === targetId) setPending(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save();
  }

  return (
    <SettingsSection title="协作配置" description="选择项目文件的来源和 Agent 的执行环境。">
      <form
        onSubmit={handleSubmit}
        aria-busy={pending}
        className="flex max-w-[40rem] flex-col gap-5"
      >
        <Field
          label="环境类型"
          htmlFor="config-environment-kind"
          hint={
            ENVIRONMENT_KIND_OPTIONS.find((option) => option.value === draft.environmentKind)?.hint
          }
        >
          <Select
            id="config-environment-kind"
            data-testid="config-environment-kind"
            value={draft.environmentKind}
            disabled={pending}
            onChange={(event) => change("environmentKind", event.target.value as EnvironmentKind)}
          >
            {ENVIRONMENT_KIND_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
        {draft.environmentKind !== initial.environmentKind && (
          <p className="text-xs leading-6 text-muted-foreground">
            保存后会在新类型下创建环境。旧环境资源不会自动删除；仍有租约时不能切换。
          </p>
        )}
        {draft.environmentKind === "container" && (
          <Field
            label="容器镜像"
            htmlFor="config-container-image"
            hint="必须固定到 sha256 digest；留空使用服务器 SPROUT_CONTAINER_IMAGE。"
            error={fieldErrors.containerImage}
          >
            <Input
              id="config-container-image"
              data-testid="config-container-image"
              placeholder="name@sha256:..."
              value={draft.containerImage}
              maxLength={500}
              disabled={pending}
              onChange={(event) => change("containerImage", event.target.value)}
            />
          </Field>
        )}
        <Field
          label="项目来源"
          htmlFor="config-project-source"
          hint={
            usesRemote
              ? "输入 Git URL，或输入带有 origin 的本地仓库路径。"
              : "输入宿主机上的本地文件夹（绝对路径）或 Git URL。留空时，Sprout 为该 Project 分配目录。"
          }
          error={fieldErrors.source}
        >
          <Input
            id="config-project-source"
            data-testid="config-project-source"
            placeholder="本地文件夹或 Git URL"
            value={draft.source}
            maxLength={2000}
            disabled={pending}
            onChange={(event) => change("source", event.target.value)}
          />
        </Field>
        {showBranch && (
          <Field label="默认分支" htmlFor="config-default-branch" error={fieldErrors.defaultBranch}>
            <Input
              id="config-default-branch"
              data-testid="config-default-branch"
              value={draft.defaultBranch}
              maxLength={200}
              disabled={pending}
              onChange={(event) => change("defaultBranch", event.target.value)}
            />
          </Field>
        )}
        {error && <ResultError error={error} testId="config-form-error" />}
        <div className="flex items-center gap-3.5">
          <Button type="submit" data-testid="config-save" loading={pending} disabled={!dirty}>
            {pending ? "正在保存…" : "保存配置"}
          </Button>
          {saved && (
            <span
              role="status"
              data-testid="config-saved"
              className="text-xs text-muted-foreground"
            >
              已保存。
            </span>
          )}
        </div>
      </form>
      <Dialog
        open={dialog !== undefined}
        onOpenChange={(open) => {
          if (!open && !pending) setDialog(undefined);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogTitle>{dialog?.kind === "init" ? "初始化 Git 仓库" : "填写 Git URL"}</DialogTitle>
          <DialogDescription>
            {dialog?.kind === "init"
              ? `将在 ${dialog.path} 初始化 Git。创建首个提交后，可获取工作副本并启用 Worktree。`
              : "所选执行环境需要可访问的 Git 远端。请输入仓库的 Git URL。"}
          </DialogDescription>
          {dialog?.kind === "remote" && (
            <Field label="Git URL" htmlFor="config-dialog-git-url">
              <Input
                id="config-dialog-git-url"
                value={remote}
                disabled={pending}
                onChange={(event) => setRemote(event.target.value)}
              />
            </Field>
          )}
          {error && dialog && <ResultError error={error} />}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setDialog(undefined)}
            >
              取消
            </Button>
            <Button
              type="button"
              loading={pending}
              disabled={dialog?.kind === "remote" && !gitRemoteInput.safeParse(remote).success}
              onClick={() =>
                void save(
                  dialog?.kind === "init"
                    ? { value: draft.source.trim(), initializeGit: true }
                    : { value: remote.trim() },
                )
              }
            >
              {dialog?.kind === "init" ? "初始化并保存" : "使用 URL 并保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
