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
    hint: "在运行 Web 的主机上隔离执行；macOS 使用 sandbox-exec。",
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
        { value: "keep", label: "保留 worktree 与分支" },
        { value: "remove_if_clean", label: "干净时删除 worktree" },
        { value: "force_remove", label: "强制删除 worktree" },
      ];
    case "localmachine":
      return [
        { value: "keep", label: "保留本机目录" },
        { value: "remove", label: "删除本机目录" },
      ];
    case "remote_machine":
      return [];
  }
}
