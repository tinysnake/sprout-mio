#!/usr/bin/env bash
# 旧库有多个账号时，由运维明确选择管理员；不按注册时间猜测归属。
set -euo pipefail
set +x
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

instance="${1:-}"
email="${2:-}"
[[ -n "$instance" && -n "$email" ]] || fail "用法：select-admin.sh <instance> <email>"
require_instance "$instance"
require_cmd node
app="$(instance_dir "$instance")/app"
require_db "$instance" >/dev/null
load_env "$instance"
[[ -d "$app/node_modules/tsx" ]] || fail "实例 $instance 还没部署代码：$app"

selected="$(
  cd "$app"
  node --import tsx --input-type=module -e '
    try {
      const { selectLegacyAdministrator } = await import("./src/domain/instance-setup.ts");
      const selected = selectLegacyAdministrator(process.argv[1]);
      process.stdout.write(selected.email);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  ' "$email"
)"
say "PASS 已选择管理员 $selected，所有旧会话已退出。"
say "下一步：运行 scripts/deploy/reset-password.sh $instance 为新管理员设置密码。"
