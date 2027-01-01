#!/usr/bin/env bash
# 激活已下载到 app.next 的新版本：备份、停实例、迁移、换目录、重启、校验。
# 任一步失败都恢复数据库备份与旧目录并重启旧版本。
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

instance="${1:-}"
require_instance "${instance:-x}"
require_cmd node
load_env "$instance"

dir="$(instance_dir "$instance")"
app="$dir/app"
next="$dir/app.next"
prev="$dir/app.prev"
broken="$dir/app.broken"
state="$dir/state/update"
log="$dir/logs/update.log"
mkdir -p "$state" "$dir/logs"

read_stage() {
  node -e '
    const fs = require("node:fs");
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write(`${j.status}\t${j.sha ?? ""}`);
    } catch {
      process.stdout.write("none\t");
    }
  ' "$state/stage.json"
}
IFS=$'\t' read -r stage_status sha <<<"$(read_stage)"
[[ "$stage_status" == "staged" ]] || fail "没有已下载好的新版本（stage=${stage_status}）"
[[ -d "$next/.git" ]] || fail "缺少已下载目录：$next"
[[ -d "$app/.git" ]] || fail "缺少当前代码目录：$app"

previous_sha="$(git -C "$app" rev-parse --short=8 HEAD 2>/dev/null || echo none)"

write_last() { # status error
  local tmp="$state/last.json.tmp.$$"
  printf '{"status":"%s","sha":"%s","previousSha":"%s","error":"%s","updatedAt":%s,"backup":"%s"}\n' \
    "$1" "$sha" "$previous_sha" "$(json_escape "$2")" "$(($(date +%s) * 1000))" "$(json_escape "$backup")" \
    > "$tmp"
  mv -f "$tmp" "$state/last.json"
}

if [[ "$previous_sha" == "${sha:0:8}" ]]; then
  rm -f "$state/stage.json"
  rm -rf "$next"
  say "PASS 已经是 ${sha:0:8}，无需更新"
  exit 0
fi

backup="$(bash "$REPO_ROOT/scripts/deploy/backup.sh" "$instance" | tail -1)"
swapped=0

restore() {
  local reason="$1"
  printf 'FAIL %s\n' "$reason" >&2
  bash "$REPO_ROOT/scripts/deploy/stop.sh" "$instance" >/dev/null 2>&1 || true
  cp "$backup" "$(db_path "$instance")"
  rm -f "$(db_path "$instance")-wal" "$(db_path "$instance")-shm"
  if (( swapped )); then
    rm -rf "$broken"
    mv "$app" "$broken" 2>/dev/null || true
    mv "$prev" "$app" 2>/dev/null || true
    rm -rf "$broken"
  fi
  rm -f "$state/stage.json"
  rm -rf "$next"
  bash "$REPO_ROOT/scripts/deploy/start.sh" "$instance" >/dev/null 2>&1 || true
  bash "$REPO_ROOT/scripts/deploy/verify.sh" "$instance" >/dev/null 2>&1 || true
  write_last failed "$reason"
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$reason" >> "$log"
  fail "$reason（已恢复备份 $backup 与代码 ${previous_sha}）"
}

# 给页面把确认请求的响应收完留一点时间，再停实例。
sleep 1

bash "$REPO_ROOT/scripts/deploy/stop.sh" "$instance" >/dev/null 2>&1 || true
DATABASE_URL="$(db_path "$instance")" pnpm --dir "$next" db:migrate >>"$log" 2>&1 \
  || restore "正式库迁移失败"
bash "$REPO_ROOT/scripts/deploy/rekey-ids.sh" "$instance" >>"$log" 2>&1 \
  || restore "ID 短格式重写失败"

rm -rf "$prev"
mv "$app" "$prev" || restore "旧目录让位失败"
swapped=1
mv "$next" "$app" || restore "新目录换位失败"
bash "$REPO_ROOT/scripts/deploy/start.sh" "$instance" >>"$log" 2>&1 || restore "启动失败"
bash "$REPO_ROOT/scripts/deploy/verify.sh" "$instance" >>"$log" 2>&1 || restore "升级后校验失败"

printf '%s\n' "$previous_sha" > "$(state_dir "$instance")/previous-deploy"
printf '%s\n' "$sha" > "$(state_dir "$instance")/current-deploy"
rm -f "$state/stage.json"
rm -rf "$prev"
write_last done ""
say "PASS 实例 ${instance} 已更新到 ${sha:0:8}（原 ${previous_sha}），备份 $backup"
