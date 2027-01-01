#!/usr/bin/env bash
# 下载并构建新版本到 app.next：抓取提交、克隆、装依赖、构建、迁移演练。
# 只在旁边准备，不碰正在服务的 app 与正式库。
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

instance="${1:-}"
sha="${2:-}"
require_instance "${instance:-x}"
[[ -n "$sha" ]] || fail "用法：stage-update.sh <instance> <sha>"
case "$sha" in "" | *[!0-9a-f]*) fail "sha 不合法：$sha" ;; esac
require_cmd git
require_cmd node

load_env "$instance"
dir="$(instance_dir "$instance")"
app="$dir/app"
next="$dir/app.next"
state="$dir/state/update"
log="$dir/logs/stage.log"
mkdir -p "$state" "$dir/logs"

write_stage() { # status error
  local tmp="$state/stage.json.tmp.$$"
  printf '{"status":"%s","sha":"%s","error":"%s","updatedAt":%s,"log":"%s"}\n' \
    "$1" "$sha" "$(json_escape "$2")" "$(($(date +%s) * 1000))" "$(json_escape "$log")" > "$tmp"
  mv -f "$tmp" "$state/stage.json"
}

lock="$state/stage.lock"
if ! mkdir "$lock" 2>/dev/null; then
  old_pid="$(cat "$lock/pid" 2>/dev/null || true)"
  if [[ -n "$old_pid" ]] && kill -0 "$old_pid" 2>/dev/null; then
    fail "已有下载在进行（pid $old_pid）"
  fi
  rm -rf "$lock"
  mkdir "$lock" || fail "已有下载在进行"
fi
printf '%s\n' "$$" > "$lock/pid"
trap 'rm -rf "$lock"' EXIT

[[ -d "$app/.git" ]] || fail "实例 $instance 没有可用的 app 代码目录：$app"

write_stage staging ""

# 构建步骤放进子 shell 并显式开 errexit，失败时由子 shell 的退出码判定。
# 不能直接 `if ( set -e; ... )`：condition 上下文会让 bash 把子 shell 里的 errexit 也关掉。
set +e
(
  set -euo pipefail
  git -C "$app" fetch --quiet origin main
  rm -rf "$next"
  git clone --quiet --no-hardlinks --no-checkout "$app" "$next"
  git -C "$next" remote set-url origin "$(git -C "$app" remote get-url origin)"
  git -C "$next" checkout --quiet --detach "$sha"
  pnpm --dir "$next" install --frozen-lockfile
  pnpm --dir "$next" build
  bash "$REPO_ROOT/scripts/deploy/check-migration.sh" "$(db_path "$instance")" "$next"
) >"$log" 2>&1
stage_rc=$?
set -e
if (( stage_rc == 0 )); then
  write_stage staged ""
  say "PASS 新版本 ${sha:0:8} 已构建到 $next"
else
  reason="$(tail -c 2000 "$log" | tr '\n' ' ')"
  rm -rf "$next"
  write_stage failed "$reason"
  fail "下载新版本失败，见 $log"
fi
