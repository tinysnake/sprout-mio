#!/usr/bin/env bash
# 在临时运行根目录里把 init -> backup -> refresh -> verify 跑一遍，并验证负向用例。
# 这套脚本自己也要有门禁，否则「文档写了但脚本没做」没人发现。
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_cmd sqlite3
scratch="$(mktemp -d "${TMPDIR:-/tmp}/sprout-deploy-selftest.XXXXXX")"
export SPROUT_RUNTIME_ROOT="$scratch"
export SPROUT_PORT_PROD=3320
export SPROUT_PORT_DRILL=3321
export SPROUT_PORT_DEV=3300

cleanup() { rm -rf "$scratch"; }
trap cleanup EXIT

step() { printf '\n--- %s\n' "$*"; }

step "init prod 与 drill"
SPROUT_APP_ORIGIN=https://prod.selftest.test bash "$REPO_ROOT/scripts/deploy/init-instance.sh" prod >/dev/null
bash "$REPO_ROOT/scripts/deploy/init-instance.sh" drill >/dev/null

prod_db="$scratch/prod/data/sprout.sqlite"
drill_db="$scratch/drill/data/sprout.sqlite"
[[ -f "$prod_db" && -f "$drill_db" ]] || fail "init 没有建出数据库"
grep -qx 'APP_ORIGIN=https://prod.selftest.test' "$scratch/prod/env" || fail "init prod 没有写入显式 APP_ORIGIN"

step "prod 拒绝回环或非 HTTPS 的 APP_ORIGIN"
if ( APP_ORIGIN=http://localhost:3320; require_prod_origin ) >/dev/null 2>&1; then
  fail "require_prod_origin 接受了 http 回环地址"
fi
if ( APP_ORIGIN=https://127.0.0.1:3320; require_prod_origin ) >/dev/null 2>&1; then
  fail "require_prod_origin 接受了 https 回环地址"
fi

step "往 prod 里放一条真实数据与一条登录态"
now_ms=$(( $(date +%s) * 1000 ))
sqlite3 "$prod_db" <<SQL
insert into user (id, name, email, email_verified, created_at, updated_at)
  values ('usr_selftest', '自检用户', 'selftest@sprout.test', 1, $now_ms, $now_ms);
insert into machine (id, name, root_directory, root_revision, created_by, created_at, updated_at)
  values ('mch_selftest', '自检机器', '$scratch/prod/repos', 1, 'usr_selftest', $now_ms, $now_ms);
insert into machine_credential (machine_id, ticket_hash, ticket_expires_at, secret_hash, activated_at)
  values ('mch_selftest', '$(printf 'a%.0s' {1..64})', $now_ms, '$(printf 'b%.0s' {1..64})', $now_ms);
insert into session (id, expires_at, token, created_at, updated_at, user_id)
  values ('ses_selftest', $now_ms, 'prod-token', $now_ms, $now_ms, 'usr_selftest');
SQL

step "backup prod"
backup_path="$(bash "$REPO_ROOT/scripts/deploy/backup.sh" prod | tail -1)"
[[ -f "$backup_path" ]] || fail "backup 没有产出文件：$backup_path"
[[ "$(sqlite_scalar "$backup_path" "PRAGMA integrity_check;")" == "ok" ]] || fail "备份不可用"

step "refresh drill"
bash "$REPO_ROOT/scripts/deploy/refresh-data.sh" drill >/dev/null

step "断言数据过来了、登录态没过来、凭据换成了本实例的"
email="$(sqlite_scalar "$drill_db" "select email from user where id='usr_selftest'")"
[[ "$email" == "selftest@sprout.test" ]] || fail "业务数据没有拷过来：$email"
sessions="$(sqlite_scalar "$drill_db" "select count(*) from session")"
[[ "$sessions" == "0" ]] || fail "演练库里还留着 $sessions 条登录态"
drill_secret="$(. "$scratch/drill/env" >/dev/null 2>&1; printf '%s' "$SPROUT_DRILL_MACHINE_SECRET")"
expected="$(credential_hash "$drill_secret")"
actual="$(sqlite_scalar "$drill_db" "select secret_hash from machine_credential where machine_id='mch_selftest'")"
[[ "$actual" == "$expected" ]] || fail "演练库的机器凭据没有被改写：$actual"

step "断言 prod 没有被 refresh 动过"
prod_sessions="$(sqlite_scalar "$prod_db" "select count(*) from session")"
[[ "$prod_sessions" == "1" ]] || fail "prod 的登录态被动了：$prod_sessions"
prod_secret="$(sqlite_scalar "$prod_db" "select secret_hash from machine_credential where machine_id='mch_selftest'")"
[[ "$prod_secret" == "$(printf 'b%.0s' {1..64})" ]] || fail "prod 的机器凭据被动了：$prod_secret"

step "迁移演练只碰副本"
before_rows="$(sqlite_scalar "$prod_db" "select count(*) from user")"
bash "$REPO_ROOT/scripts/deploy/check-migration.sh" "$prod_db" >/dev/null
after_rows="$(sqlite_scalar "$prod_db" "select count(*) from user")"
[[ "$before_rows" == "$after_rows" ]] || fail "迁移演练改动了源库"

step "负向用例：没申报的丢表必须让迁移演练变红"
mig="$scratch/migrate-drop"
mkdir -p "$mig/bin" "$mig/app/scripts/deploy"
# 假的 pnpm：所谓迁移就是删掉一张表。用它验证判据真的接在演练结果上，而不是只测了函数。
cat >"$mig/bin/pnpm" <<'SH'
#!/usr/bin/env bash
last=""
for arg in "$@"; do last="$arg"; done
if [[ "$last" == "db:migrate" ]]; then
  sqlite3 "$DATABASE_URL" "drop table if exists legacy_orphan"
fi
SH
chmod +x "$mig/bin/pnpm"
sqlite3 "$mig/source.sqlite" "create table keep_me (id text); create table legacy_orphan (id text);"
run_check() { PATH="$mig/bin:$PATH" bash "$REPO_ROOT/scripts/deploy/check-migration.sh" "$mig/source.sqlite" "$mig/app"; }
: >"$mig/app/scripts/deploy/declared-drops.txt"
if run_check >/dev/null 2>&1; then
  fail "没申报的丢表没有被迁移演练拦下"
fi
printf 'legacy_orphan\n' >"$mig/app/scripts/deploy/declared-drops.txt"
run_check >/dev/null || fail "申报过的丢表不该被迁移演练拦下"
printf 'legacy_orphan\nkeep_me\n' >"$mig/app/scripts/deploy/declared-drops.txt"
stale_out="$(run_check 2>&1)" || fail "过期的申报条目不该让迁移演练失败：${stale_out}"
printf '%s' "$stale_out" | grep -q '可以清理' || fail "过期的申报条目没有被提示出来：${stale_out}"

step "运行根目录可以由指针文件指定，不必在仓库旁边"
printf '%s\n' "$scratch" > "$scratch/root-pointer"
SPROUT_RUNTIME_ROOT= SPROUT_RUNTIME_ROOT_FILE="$scratch/root-pointer" bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null

step "verify 两个实例"
bash "$REPO_ROOT/scripts/deploy/verify.sh" prod >/dev/null
bash "$REPO_ROOT/scripts/deploy/verify.sh" drill >/dev/null

step "负向用例：探不通的远端必须让 verify 变红"
sqlite3 "$prod_db" "insert into project_profile (project_id, git_remote, default_branch) values ('prj_selftest_egress', 'https://127.0.0.1:1/egress.git', 'main');"
egress_out="$(SPROUT_VERIFY_EGRESS=1 bash "$REPO_ROOT/scripts/deploy/verify.sh" prod 2>&1 >/dev/null || true)"
printf '%s' "$egress_out" | grep -q '探不通远端' || fail "verify.sh 没为探不通的远端变红：${egress_out}"
sqlite3 "$prod_db" "delete from project_profile where project_id='prj_selftest_egress';"

step "负向用例：不应答的远端必须在上界内被强杀"
port_file="$scratch/silent-port"
node -e 'const net = require("net"), fs = require("fs"); const server = net.createServer(() => {}); server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[1], String(server.address().port)));' "$port_file" &
silent_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ -s "$port_file" ]] && break
  sleep 0.2
done
[[ -s "$port_file" ]] || fail "没能起一个不应答的本地监听"
silent_port="$(cat "$port_file")"
sqlite3 "$prod_db" "insert into project_profile (project_id, git_remote, default_branch) values ('prj_selftest_silent', 'https://127.0.0.1:${silent_port}/egress.git', 'main');"
silent_start="$SECONDS"
egress_out="$(SPROUT_VERIFY_EGRESS=1 bash "$REPO_ROOT/scripts/deploy/verify.sh" prod 2>&1 >/dev/null || true)"
silent_elapsed=$(( SECONDS - silent_start ))
kill "$silent_pid" 2>/dev/null || true
sqlite3 "$prod_db" "delete from project_profile where project_id='prj_selftest_silent';"
printf '%s' "$egress_out" | grep -q '探不通远端' || fail "verify.sh 没为不应答的远端变红：${egress_out}"
(( silent_elapsed >= 20 )) || fail "不应答的远端在 ${silent_elapsed} 秒就变红，强杀上界没被验证到"
(( silent_elapsed < 45 )) || fail "不应答的远端没有上界，用了 ${silent_elapsed} 秒"

step "负向用例：refresh 不许碰 prod"
if bash "$REPO_ROOT/scripts/deploy/refresh-data.sh" prod >/dev/null 2>&1; then
  fail "refresh-data.sh 接受了 prod，正式数据可能被覆盖"
fi

step "负向用例：凭据不对时 verify 必须红"
sqlite3 "$drill_db" "update machine_credential set secret_hash='$(printf 'c%.0s' {1..64})';"
if bash "$REPO_ROOT/scripts/deploy/verify.sh" drill >/dev/null 2>&1; then
  fail "verify.sh 没发现演练库的机器凭据不对"
fi

# 注释掉的行不算步骤：只看真正会执行的那一行。
step_line() {
  local file="$1" pattern="$2"
  grep -n "$pattern" "$file" | grep -vE '^[0-9]+:[[:space:]]*#' | head -1 | cut -d: -f1
}

check_rekey_order() {
  local name="$1" file="$2" instance="$3" start_pattern="$4"
  local migrate_line rekey_line start_line
  migrate_line="$(step_line "$file" 'db:migrate')"
  rekey_line="$(step_line "$file" "rekey-ids.sh\" $instance")"
  start_line="$(step_line "$file" "$start_pattern")"
  [[ -n "$migrate_line" && -n "$rekey_line" && -n "$start_line" ]] \
    || fail "$name 里找不到 migrate / rekey-ids.sh / start.sh 三个步骤"
  (( migrate_line < rekey_line )) || fail "$name 的 id 重写没有排在迁移之后"
  (( rekey_line < start_line )) || fail "$name 的 id 重写没有排在启动之前"
}

step "promote 必须在迁移之后、启动之前跑 id 重写"
check_rekey_order promote "$REPO_ROOT/scripts/deploy/promote.sh" prod 'start.sh" prod >/dev/null || restore'
if bash "$REPO_ROOT/scripts/deploy/rekey-ids.sh" nosuch >/dev/null 2>&1; then
  fail "rekey-ids.sh 接受了未知实例"
fi


step "文档与脚本必须一一对应"
documented="$(grep -oE 'scripts/deploy/[a-z-]+\.sh' "$REPO_ROOT/docs/deployment.md" | sort -u)"
listed="$(cd "$REPO_ROOT/scripts/deploy" && ls *.sh | sed 's|^|scripts/deploy/|' | sort)"
entries="$(printf '%s\n' "$listed" | grep -v 'scripts/deploy/lib.sh$')"
missing="$(comm -13 <(printf '%s\n' "$documented") <(printf '%s\n' "$entries"))"
unlisted="$(comm -23 <(printf '%s\n' "$documented") <(printf '%s\n' "$entries"))"
[[ -z "$missing" ]] || fail "这些脚本没有写进 docs/deployment.md：$(printf '%s ' $missing)"
[[ -z "$unlisted" ]] || fail "文档里提到但不存在或写错名的脚本：$(printf '%s ' $unlisted)"
worker_listed="$(cd "$REPO_ROOT/scripts/worker" && ls *.sh | sed 's|^|scripts/worker/|' | sort)"
worker_documented="$(grep -oE 'scripts/worker/[a-z-]+\.sh' "$REPO_ROOT/docs/deployment.md" | sort -u)"
[[ -z "$(comm -13 <(printf '%s\n' "$worker_documented") <(printf '%s\n' "$worker_listed"))" ]] \
  || fail "worker 脚本没有写进 docs/deployment.md：$(comm -13 <(printf '%s\n' "$worker_documented") <(printf '%s\n' "$worker_listed"))"
[[ -z "$(comm -23 <(printf '%s\n' "$worker_documented") <(printf '%s\n' "$worker_listed"))" ]] \
  || fail "文档里提到的 worker 脚本不存在：$(comm -23 <(printf '%s\n' "$worker_documented") <(printf '%s\n' "$worker_listed"))"

for script in $listed $worker_listed; do
  [[ -x "$REPO_ROOT/$script" ]] || fail "$script 没有执行权限"
done

say ""
say "PASS deploy selftest：init / backup / refresh / verify 与每个负向用例都符合预期，文档与脚本一一对应"
