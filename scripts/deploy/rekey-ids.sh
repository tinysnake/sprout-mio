#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

name="${1:-}"
[[ -n "$name" ]] || fail "用法：rekey-ids.sh <instance>"
require_instance "$name"
require_cmd node

dir="$(instance_dir "$name")"
app="$dir/app"
script="$app/scripts/maintenance/rekey-short-ids.ts"
[[ -f "$script" ]] || fail "实例 $name 的部署目录里没有重写脚本：${script}（先部署含它的 tag）"
load_env "$name"

run() {
  local log
  log="$(mktemp)"
  DATABASE_URL="$(db_path "$name")" node --import tsx "$script" \
    --db "$(db_path "$name")" \
    --repo-root "${SPROUT_REPO_DIR}" \
    --pi-data-root "${SPROUT_PI_DATA_DIR}" "$@" | tee "$log"
  grep -q '状态：' "$log" || fail "重写脚本没有报出状态行，这次调用实际没跑"
  rm -f "$log"
}

say "ID 重写干跑"
run

say "ID 重写应用（数据库与文件系统）"
run --apply --fs
