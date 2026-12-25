#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-p8b-timeout-int.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export NODE_ENV=test
export SPROUT_PI_ENABLED=false
export BETTER_AUTH_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
export NO_PROXY=localhost,127.0.0.1,::1
export no_proxy="$NO_PROXY"

pnpm exec vp test run tests/remote-tools.test.ts

DATABASE_URL="$verification_dir/integration.sqlite" \
  pnpm exec vp test run tests/p8b-timeout-integration.test.ts

printf 'PASS P8b tool wiring + real-chain timeout acceptance: sprout_lease_wait over the existing\n'
printf '     lease_get channel (failure with reason at deadline, never pending-as-failure), holder\n'
printf '     invisible and lease untouched while waiting, agent-owner wake run vs human-owner\n'
printf '     chat-only reminder, remind-once, reminder/escalation, 2h\n'
printf '     escalation with paused owner attempts, and lease never released by timeout\n'
