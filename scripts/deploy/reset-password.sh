#!/usr/bin/env bash
# 为管理员生成一次性重置链接：只把令牌摘要写进数据库，明文链接只打印一次。
set -euo pipefail
set +x
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

instance="${1:-}"
[[ -n "$instance" ]] || fail "用法：reset-password.sh <instance>"
require_instance "$instance"
require_cmd node
app="$(instance_dir "$instance")/app"
require_db "$instance" >/dev/null
load_env "$instance"
[[ -d "$app/node_modules/tsx" ]] || fail "实例 $instance 还没部署代码：$app"
[[ -n "${APP_ORIGIN:-}" ]] || fail "实例 $instance 的 env 缺少 APP_ORIGIN"

url="$(
  cd "$app"
  node --import tsx --input-type=module -e '
    try {
      const { issueAdminPasswordReset } = await import("./src/domain/instance-setup.ts");
      const issued = issueAdminPasswordReset();
      const origin = process.env.APP_ORIGIN.replace(/\/+$/, "");
      process.stdout.write(origin + "/reset-password#token=" + issued.token);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  '
)"
say "PASS 一次性重置链接（15 分钟内有效，只显示一次）："
say "$url"
