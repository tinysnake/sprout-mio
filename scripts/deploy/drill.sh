#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

tag="${1:-}"
[[ -n "$tag" ]] || fail "用法：drill.sh <tag>"
require_cmd git

dir="$(instance_dir drill)"
mkdir -p "$dir/logs" "$dir/state"
app="$dir/app"
bash "$REPO_ROOT/scripts/deploy/stop.sh" drill >/dev/null 2>&1 || true
bash "$REPO_ROOT/scripts/deploy/refresh-data.sh" drill >/dev/null

if [[ ! -d "$app/.git" ]]; then
  git clone --quiet "$(deploy_remote)" "$app"
fi
git -C "$app" fetch --quiet origin --tags
git -C "$app" checkout --quiet "$tag"
pnpm --dir "$app" install --frozen-lockfile >/dev/null
pnpm --dir "$app" build >/dev/null

load_env drill
DATABASE_URL="$(db_path drill)" pnpm --dir "$app" db:migrate >"$dir/logs/migrate.log" 2>&1
bash "$REPO_ROOT/scripts/deploy/start.sh" drill >/dev/null
bash "$REPO_ROOT/scripts/deploy/verify.sh" drill >/dev/null
say "PASS 演练实例已按 $tag 起在 $(port_for drill) 上（数据来自 prod，运行时开关按实例 env）"
