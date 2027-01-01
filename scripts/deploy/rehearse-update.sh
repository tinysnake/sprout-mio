#!/usr/bin/env bash
# 在临时运行根目录里演练自更新：下载、激活失败回滚、激活成功、构建失败不落地。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
REPO_ROOT="$PWD"
source scripts/deploy/lib.sh

work="$(mktemp -d "${TMPDIR:-/tmp}/sprout-update-rehearse.XXXXXX")"
trap 'bash "$REPO_ROOT/scripts/deploy/stop.sh" prod >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

export SPROUT_RUNTIME_ROOT="$work/runtime"
export SPROUT_PORT_PROD=3323
export SPROUT_DEPLOY_REMOTE="$work/remote.git"

assert_port_free "$(port_for prod)"
git init --quiet --bare --initial-branch=main "$SPROUT_DEPLOY_REMOTE"
git clone --quiet --shared . "$work/src"
# 从当前分支克隆时 HEAD 指向该分支，演练基线必须是 main，再把工作树覆盖上去验证待提交改动。
git -C "$work/src" checkout --quiet -B main refs/remotes/origin/main
git -C "$work/src" remote set-url origin "$SPROUT_DEPLOY_REMOTE"
# 以当前工作树（含未提交改动）作为更新源，演练的就是这份待验代码。
tar --exclude=.git --exclude=node_modules --exclude=.output --exclude=.verify \
  --exclude=./data --exclude=./dist --exclude=.env --exclude=.env.local -cf - . \
  | tar -xf - -C "$work/src"
git -C "$work/src" add -A
git -C "$work/src" -c user.name=rehearse -c user.email=rehearse@example.test \
  commit --quiet -m "rehearsal a"
git -C "$work/src" tag deploy-a

printf 'rehearsal b\n' > "$work/src/REHEARSAL-UPDATE.md"
git -C "$work/src" add REHEARSAL-UPDATE.md
git -C "$work/src" -c user.name=rehearse -c user.email=rehearse@example.test \
  commit --quiet -m "rehearsal b"
git -C "$work/src" tag deploy-b

node -e '
const fs = require("node:fs");
const path = process.argv[1];
const pkg = JSON.parse(fs.readFileSync(path, "utf8"));
pkg.scripts.build = "exit 1";
fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + "\n");
' "$work/src/package.json"
git -C "$work/src" -c user.name=rehearse -c user.email=rehearse@example.test \
  commit --quiet -am "rehearsal c: broken build"
git -C "$work/src" tag deploy-c

git -C "$work/src" push --quiet origin refs/heads/main refs/tags/deploy-a refs/tags/deploy-b refs/tags/deploy-c
echo "PASS 本地远端就绪（deploy-a / deploy-b / deploy-c）"

sha_a="$(git -C "$work/src" rev-parse deploy-a)"
sha_b="$(git -C "$work/src" rev-parse deploy-b)"
sha_c="$(git -C "$work/src" rev-parse deploy-c)"

bash "$REPO_ROOT/scripts/deploy/init-instance.sh" prod >/dev/null
bash "$REPO_ROOT/scripts/deploy/promote.sh" deploy-a >/dev/null
app="$SPROUT_RUNTIME_ROOT/prod/app"
state="$SPROUT_RUNTIME_ROOT/prod/state/update"
[[ "$(git -C "$app" rev-parse HEAD)" == "$sha_a" ]] || fail "首次部署没有停在 deploy-a"
echo "PASS 首次部署 deploy-a"

read_json() { node -e 'const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j[process.argv[2]] ?? ""))' "$1" "$2"; }

backups_before="$(ls "$SPROUT_RUNTIME_ROOT/prod/backups"/sprout-*.sqlite 2>/dev/null | wc -l | tr -d ' ')"
bash "$REPO_ROOT/scripts/deploy/stage-update.sh" prod "$sha_b" >/dev/null
[[ "$(read_json "$state/stage.json" status)" == "staged" ]] || fail "下载后 stage 状态不是 staged"
[[ "$(read_json "$state/stage.json" sha)" == "$sha_b" ]] || fail "stage 记录的 sha 不对"
[[ "$(git -C "$app" rev-parse HEAD)" == "$sha_a" ]] || fail "下载阶段改动了正在服务的 app"
echo "PASS 下载 deploy-b 到 app.next，在服务的 app 未动"

# 故意破坏已下载产物，让激活在启动时失败，验证回滚。
rm -rf "$SPROUT_RUNTIME_ROOT/prod/app.next/.output"
if bash "$REPO_ROOT/scripts/deploy/activate-update.sh" prod >/dev/null 2>&1; then
  fail "缺少构建产物时激活应当失败"
fi
[[ "$(git -C "$app" rev-parse HEAD)" == "$sha_a" ]] || fail "激活失败后没有回到 deploy-a"
[[ "$(read_json "$state/last.json" status)" == "failed" ]] || fail "激活失败没有记 last.json failed"
[[ "$(read_json "$state/last.json" previousSha)" == "${sha_a:0:8}" ]] || fail "last.json 的 previousSha 不对"
[[ ! -e "$state/stage.json" ]] || fail "激活失败后 stage.json 应当被清掉"
[[ ! -e "$SPROUT_RUNTIME_ROOT/prod/app.next" ]] || fail "激活失败后 app.next 应当被清掉"
bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null || fail "激活失败回滚后校验失败"
echo "PASS 激活失败回滚到 deploy-a 并通过校验"

bash "$REPO_ROOT/scripts/deploy/stage-update.sh" prod "$sha_b" >/dev/null
bash "$REPO_ROOT/scripts/deploy/activate-update.sh" prod >/dev/null
[[ "$(git -C "$app" rev-parse HEAD)" == "$sha_b" ]] || fail "激活后没有换到 deploy-b"
[[ "$(read_json "$state/last.json" status)" == "done" ]] || fail "激活成功没有记 last.json done"
[[ "$(read_json "$state/last.json" previousSha)" == "${sha_a:0:8}" ]] || fail "last.json 的 previousSha 不对"
[[ ! -e "$state/stage.json" ]] || fail "激活成功后 stage.json 应当被清掉"
[[ "$(cat "$SPROUT_RUNTIME_ROOT/prod/state/current-deploy")" == "$sha_b" ]] || fail "current-deploy 没有写成 deploy-b"
[[ ! -e "$SPROUT_RUNTIME_ROOT/prod/app.prev" ]] || fail "激活成功后旧目录应当被清理"
bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null || fail "更新到 deploy-b 后校验失败"
backups_after="$(ls "$SPROUT_RUNTIME_ROOT/prod/backups"/sprout-*.sqlite 2>/dev/null | wc -l | tr -d ' ')"
(( backups_after > backups_before )) || fail "更新没有留下数据库备份"
echo "PASS 激活 deploy-b，校验通过并留下备份（$backups_before -> $backups_after）"

if bash "$REPO_ROOT/scripts/deploy/stage-update.sh" prod "$sha_c" >/dev/null 2>&1; then
  fail "构建失败时下载应当失败"
fi
[[ "$(read_json "$state/stage.json" status)" == "failed" ]] || fail "构建失败没有记 stage.json failed"
[[ -n "$(read_json "$state/stage.json" error)" ]] || fail "构建失败没有记失败原因"
[[ ! -e "$SPROUT_RUNTIME_ROOT/prod/app.next" ]] || fail "构建失败后 app.next 应当被清掉"
[[ "$(git -C "$app" rev-parse HEAD)" == "$sha_b" ]] || fail "构建失败改动了正在服务的 app"
bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null || fail "构建失败后校验失败"
echo "PASS 构建失败只留下失败状态，在服务的 deploy-b 不受影响"

echo "PASS deploy update rehearse：下载、失败回滚、激活、构建失败四条路径都走通"
