#!/usr/bin/env bash

set -uo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

root="${T3CODE_WORKTREE_PATH:-}"
if [ -z "$root" ]; then
  root="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "当前目录不在 git 工作区里，也没有 T3CODE_WORKTREE_PATH"
fi
main_checkout="$(git -C "$root" worktree list --porcelain | sed -n 's/^worktree //p' | sed -n '1p')"

[ -n "$main_checkout" ] || fail "找不到主 checkout"
[ "$root" = "$main_checkout" ] && fail "$root 是主 checkout，只用于 main 的集成与评审，不在这里准备开发环境"

normalize_pi_package_sources() {
  local settings="$root/.pi/settings.json"
  [ -f "$settings" ] || return 0
  node - "$settings" "$main_checkout/.pi" <<'NODE' || fail "规范化 .pi/settings.json 失败"
const fs = require("node:fs");
const path = require("node:path");
const [file, baseDir] = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(file, "utf8"));
if (!Array.isArray(settings.packages)) process.exit(0);
const normalize = (source) =>
  source.startsWith("./") || source.startsWith("../") ? path.resolve(baseDir, source) : source;
let changed = false;
settings.packages = settings.packages.map((entry) => {
  if (typeof entry === "string") {
    const source = normalize(entry);
    if (source !== entry) changed = true;
    return source;
  }
  if (entry && typeof entry === "object" && typeof entry.source === "string") {
    const source = normalize(entry.source);
    if (source !== entry.source) changed = true;
    return { ...entry, source };
  }
  return entry;
});
if (changed) fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
NODE
}

cd "$root" || fail "进入 $root 失败"

link_paths=(.env.local AGENTS.local.md .agents/dev-pipeline .pi orchestrate .obelisk/memories .sprout-pi-sessions .sprout-pi-workspaces)
for name in "${link_paths[@]}"; do
  if [ -L "$root/$name" ]; then
    printf 'link ok   %s\n' "$name"
    continue
  fi
  if [ -e "$root/$name" ]; then
    printf 'keep      %s（worktree 里已有实体，不覆盖）\n' "$name"
    continue
  fi
  if [ ! -e "$main_checkout/$name" ]; then
    printf 'skip      %s（主 checkout 里没有这个路径）\n' "$name"
    continue
  fi
  mkdir -p "$root/$(dirname "$name")" || fail "建 $name 的父目录失败"
  ln -s "$main_checkout/$name" "$root/$name" || fail "链接 $name 失败"
  printf 'linked    %s -> %s\n' "$name" "$main_checkout/$name"
done

normalize_pi_package_sources

pnpm install --prefer-offline || fail "pnpm install 失败"

mkdir -p data || fail "建 data/ 失败"
pnpm db:migrate >/dev/null || fail "本地库迁移失败（也未拷贝主 checkout 的种子库，见 docs/project-conventions.md）"

printf 'worktree ready: %s\nbranch: %s\n' "$root" "$(git branch --show-current)"
