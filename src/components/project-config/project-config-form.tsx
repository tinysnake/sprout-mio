import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { EnvironmentKind } from "../../contracts/environment";
import type { ProjectProfile } from "../../contracts/project-config";
import type { FieldErrors, ProjectResult } from "../../contracts/project";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { toAppError } from "../../contracts/result";
import type { AppError } from "../../contracts/result";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Select } from "../ui/select";
import { ResultError } from "../project/result-error";
import { SettingsSection } from "../project/settings-section";
import { ENVIRONMENT_KIND_OPTIONS } from "../environment/labels";

export type ProjectConfigDraft = {
  gitRemote: string;
  defaultBranch: string;
  workDirectory: string;
  environmentKind: EnvironmentKind;
  containerImage: string;
};

function draftFrom(profile: ProjectProfile): ProjectConfigDraft {
  return {
    gitRemote: profile.gitRemote ?? "",
    defaultBranch: profile.defaultBranch,
    workDirectory: profile.workDirectory ?? "",
    environmentKind: profile.environmentKind,
    containerImage: profile.containerImage ?? "",
  };
}

/**
 * Git remote 与工作目录是局部 patch：留空即清空，分支名必须非空。
 * 提交函数由调用方注入，正式页面接 updateProjectProfile。
 */
export function ProjectConfigForm({
  profile,
  submit,
  onSaved,
}: {
  profile: ProjectProfile;
  submit: (draft: ProjectConfigDraft) => Promise<ProjectResult<ProjectProfile>>;
  onSaved: () => void;
}) {
  const initial = draftFrom(profile);
  const [draft, setDraft] = useState(initial);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  // 以 projectId 为同步主键，同 timestamp 的不同 Project 不会互相串草稿。
  const synced = useRef({ id: profile.projectId, draft: initial });
  const currentId = useRef(profile.projectId);
  currentId.current = profile.projectId;

  useEffect(() => {
    const next = draftFrom(profile);
    const sameObject = synced.current.id === profile.projectId;
    const unchanged =
      synced.current.draft.gitRemote === next.gitRemote &&
      synced.current.draft.defaultBranch === next.defaultBranch &&
      synced.current.draft.workDirectory === next.workDirectory &&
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

  const dirty =
    draft.gitRemote !== initial.gitRemote ||
    draft.defaultBranch !== initial.defaultBranch ||
    draft.workDirectory !== initial.workDirectory ||
    draft.environmentKind !== initial.environmentKind ||
    draft.containerImage !== initial.containerImage;
  const missingWorktreeSource =
    draft.environmentKind === "worktree" &&
    draft.gitRemote.trim().length === 0 &&
    draft.workDirectory.trim().length === 0;

  function change<K extends keyof ProjectConfigDraft>(field: K, value: ProjectConfigDraft[K]) {
    setDraft((current) => ({ ...current, [field]: value }));
    setSaved(false);
    setError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !dirty || missingWorktreeSource) return;
    setPending(true);
    setError(null);
    setSaved(false);
    setFieldErrors({});
    const targetId = profile.projectId;
    try {
      const result = await submit(draft);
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

  return (
    <SettingsSection
      title="协作配置"
      description="环境类型决定执行隔离；Git remote、分支与工作目录描述 Chat 使用的工作副本。"
    >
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
        {draft.environmentKind === "worktree" && missingWorktreeSource && (
          <p
            className="text-xs leading-6 text-destructive"
            data-testid="config-worktree-requires-repo"
          >
            使用 worktree 前必须配置 Git remote 或工作目录，并获取仓库工作副本。
          </p>
        )}
        <Field
          label="Git remote"
          htmlFor="config-git-remote"
          hint="https:// 或 ssh:// URL；留空表示不使用托管克隆。"
          error={fieldErrors.gitRemote}
        >
          <Input
            id="config-git-remote"
            data-testid="config-git-remote"
            value={draft.gitRemote}
            disabled={pending}
            onChange={(event) => change("gitRemote", event.target.value)}
          />
        </Field>
        <div className="grid gap-5 desktop:grid-cols-2">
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
          <Field
            label="工作目录"
            htmlFor="config-work-directory"
            hint="相对路径，留空表示使用托管目录。"
            error={fieldErrors.workDirectory}
          >
            <Input
              id="config-work-directory"
              data-testid="config-work-directory"
              value={draft.workDirectory}
              maxLength={500}
              disabled={pending}
              onChange={(event) => change("workDirectory", event.target.value)}
            />
          </Field>
        </div>
        {error && <ResultError error={error} testId="config-form-error" />}
        <div className="flex items-center gap-3.5">
          <Button
            type="submit"
            data-testid="config-save"
            loading={pending}
            disabled={!dirty || missingWorktreeSource}
          >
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
    </SettingsSection>
  );
}
