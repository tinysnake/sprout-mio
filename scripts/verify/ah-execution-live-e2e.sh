#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export NODE_ENV=test
export SPROUT_PI_ENABLED=false
export NO_PROXY=localhost,127.0.0.1,::1
export no_proxy="$NO_PROXY"
node --input-type=module -e 'import { selectAhGroups } from "./scripts/verify/lib/ah-manifest.mjs"; selectAhGroups(process.argv.slice(1));' -- "$@"
NODE_ENV=production node scripts/verify/prepare.mjs server >/dev/null
NODE_ENV=production node scripts/verify/prepare.mjs worker >/dev/null
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy || true
node scripts/verify/ah-groups.mjs "$@"
printf 'PASS execution live e2e (execution id ↔ process, dedupe, cursor, disconnect, cancels, restarts)\n'
