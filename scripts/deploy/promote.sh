#!/usr/bin/env bash
# 把某个 tag 部署到 prod：备份 -> 取代码 -> 安装构建 -> 迁移演练 -> 迁移 -> 重启。
# 任何一步失败都恢复备份并重起旧代码。
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

tag="${1:-}"
[[ -n "$tag" ]] || fail "用法：promote.sh <tag>"
require_cmd git

dir="$(instance_dir prod)"
app="$dir/app"
load_env prod
require_prod_origin
port="$(port_for prod)"

mkdir -p "$dir/backups" "$dir/logs" "$dir/state"
# 出网在这里先查一次：后面的 clone 与 fetch 都要靠它，而且此时还没动 prod，失败不需要回滚。
if [[ -f "$(db_path prod)" ]]; then
  SPROUT_VERIFY_EGRESS=1 bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null \
    || fail "部署前校验失败：实例状态或出网不通，见 docs/deployment.md 实例出网"
fi
if [[ ! -d "$app/.git" ]]; then
  say "首次部署：克隆到 $app"
  git clone --quiet "$(deploy_remote)" "$app"
fi

previous="$(git -C "$app" rev-parse --short HEAD 2>/dev/null || echo none)"
backup="$(bash "$REPO_ROOT/scripts/deploy/backup.sh" prod | tail -1)"
say "部署前备份：$backup"

restore() {
  printf 'FAIL %s\n' "$1" >&2
  bash "$REPO_ROOT/scripts/deploy/stop.sh" prod >/dev/null 2>&1 || true
  cp "$backup" "$(db_path prod)"
  if [[ "$previous" != "none" ]]; then
    git -C "$app" checkout --quiet "$previous"
    pnpm --dir "$app" install --frozen-lockfile >/dev/null 2>&1 || true
    pnpm --dir "$app" build >/dev/null 2>&1 || true
    bash "$REPO_ROOT/scripts/deploy/start.sh" prod >/dev/null 2>&1 || true
  fi
  fail "$1（已恢复备份 ${backup} 与提交 ${previous}）"
}

git -C "$app" fetch --quiet origin --tags
# 部署目录里只该有构建产物与依赖：本地改动与未跟踪文件都会挡住 checkout。
git -C "$app" reset --hard --quiet
git -C "$app" clean -qfd
git -C "$app" checkout --quiet "$tag" || restore "取不到 tag $tag"
pnpm --dir "$app" install --frozen-lockfile >/dev/null || restore "依赖安装失败"
pnpm --dir "$app" build >/dev/null || restore "构建失败"

bash "$REPO_ROOT/scripts/deploy/check-migration.sh" "$(db_path prod)" "$app" || restore "迁移演练未通过"

bash "$REPO_ROOT/scripts/deploy/stop.sh" prod >/dev/null 2>&1 || true
DATABASE_URL="$(db_path prod)" pnpm --dir "$app" db:migrate >"$dir/logs/migrate.log" 2>&1 || restore "正式库迁移失败"
# 短 id 重写必须紧跟在迁移后、启动前：新代码只接受 前缀_8 位 hex，旧库还是 前缀_UUID。
# 脚本幂等，已应用的库零变更；文件系统阶段中断时可单独重跑 --fs 续上。
bash "$REPO_ROOT/scripts/deploy/rekey-ids.sh" prod >"$dir/logs/rekey.log" 2>&1 || restore "ID 短格式重写失败"
bash "$REPO_ROOT/scripts/deploy/start.sh" prod >/dev/null || restore "启动失败"
bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null || restore "部署后校验失败"

printf '%s\n' "$previous" > "$dir/state/previous-deploy"
printf '%s\n' "$tag" > "$dir/state/current-deploy"
say "PASS prod 已部署 ${tag}（原 ${previous}），备份 ${backup}"
