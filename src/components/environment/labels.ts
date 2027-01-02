import type { EnvironmentKind } from "../../contracts/environment";

export const ENVIRONMENT_KIND_OPTIONS: { value: EnvironmentKind; label: string; hint: string }[] = [
  {
    value: "remote_machine",
    label: "远程 Machine",
    hint: "在已加入的 Machine 上执行；资源由对应 Worker 管理。",
  },
  {
    value: "localmachine",
    label: "本机",
    hint: "在运行 Web 的主机上以当前用户身份直接执行。",
  },
  {
    value: "container",
    label: "容器",
    hint: "在本地 Docker 容器内执行；镜像必须固定 digest。",
  },
  {
    value: "worktree",
    label: "Worktree",
    hint: "在 Project 的 Git worktree 中执行；保留分支与未提交改动。",
  },
];

export function environmentKindLabel(kind: EnvironmentKind): string {
  return ENVIRONMENT_KIND_OPTIONS.find((option) => option.value === kind)?.label ?? kind;
}

export const LEASE_STATE_LABELS = {
  free: "空闲",
  held: "持有中",
  fencing: "隔离中",
} as const;

export const RESOURCE_STATE_LABELS = {
  creating: "创建中",
  ready: "可用",
  retained: "已保留",
  lost: "已丢失",
  destroyed: "已销毁",
} as const;

/** retained 工作空间的可判定性标签：unknown 必须显眼展示，不能隐藏或读成 clean。 */
export const WORKSPACE_CLEANLINESS_LABELS = {
  clean: "干净",
  dirty: "有改动",
  unknown: "无法判定",
} as const;

export const WORKSPACE_CLEANLINESS_REASON_LABELS: Record<string, string> = {
  working_tree_changes: "工作区有未提交改动",
  unique_commits: "包含未合入远端的分支提交",
  snapshot_dirty: "释放时容器工作区不干净",
  no_retention_snapshot: "旧容器没有保留快照",
  invalid_retention_snapshot: "保留快照损坏",
  missing_root: "缺少工作目录记录",
  root_missing: "工作目录不存在",
  branch_mismatch: "当前分支与记录不一致",
  git_status_failed: "Git 状态检查失败",
  git_head_failed: "Git HEAD 读取失败",
  git_contains_failed: "Git 远端包含检查失败",
  not_pooled_kind: "此类型不参与池化",
};

export function workspaceCleanlinessReasonLabel(reason: string | null): string | null {
  if (!reason) return null;
  return WORKSPACE_CLEANLINESS_REASON_LABELS[reason] ?? reason;
}

export function releasePolicyOptions(kind: EnvironmentKind): { value: string; label: string }[] {
  switch (kind) {
    case "container":
      return [
        { value: "keep", label: "保留运行中的容器" },
        { value: "stop", label: "停止容器并保留卷" },
        { value: "remove", label: "删除容器与卷" },
      ];
    case "worktree":
      return [
        { value: "keep", label: "保留 worktree（含未提交改动）" },
        { value: "remove", label: "销毁 worktree（保留分支）" },
      ];
    case "localmachine":
      return [
        { value: "keep", label: "保留本机目录" },
        { value: "remove", label: "销毁本机目录" },
      ];
    case "remote_machine":
      return [];
  }
}
