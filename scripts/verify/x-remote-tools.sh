#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

node scripts/verify/lib/host-pi-sdk.mjs x-remote-tools || exit $?

pnpm exec vp test run tests/remote-tools.test.ts tests/execution-wait.test.ts tests/current-time.test.ts tests/host-tools.test.ts
node --import tsx tests/fixtures/remote-tools-runner.mjs
node --import tsx tests/fixtures/approval-pi-runner.mjs
