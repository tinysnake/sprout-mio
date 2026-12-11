#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
pnpm exec vp test run tests/cron-core.test.ts tests/cron-schedule.test.ts tests/automation-core.test.ts tests/automation-http.test.ts tests/chat.test.ts tests/agent-run-turn.test.ts tests/task-migration.test.ts tests/runtime.test.ts
