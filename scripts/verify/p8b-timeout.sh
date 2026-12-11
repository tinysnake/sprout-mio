#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# I-P8b 挂靠超时提醒 / 升级（T1–T12）与申请遇阻等待（N1–N8）的验收门禁（契约 + 域层）。
# 真实 SQLite、真实 Project/Group/分身身份与真实租约；时限由 Project 覆盖压到秒级，
# 所以这里跑的是同一套产品代码路径。私有库与会话都留在 mktemp 目录里。
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-p8b-timeout.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export NODE_ENV=test
export SPROUT_PI_ENABLED=false
export BETTER_AUTH_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
export NO_PROXY=localhost,127.0.0.1,::1
export no_proxy="$NO_PROXY"

DATABASE_URL="$verification_dir/domain.sqlite" \
  pnpm exec vp test run tests/p8b-timeout-integration.test.ts tests/p8b-lease-wait.test.ts
