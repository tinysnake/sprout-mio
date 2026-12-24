#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
pnpm exec vp test run tests/feishu.test.ts tests/feishu-risk.test.ts tests/channel-delivery.test.ts tests/channel-actions.test.ts tests/feishu-ingress.test.ts tests/feishu-server-boundary.test.ts tests/assistant-core.test.ts tests/assistant-watch-windows.test.ts tests/assistant-gateway.test.ts tests/chat-side-stage-2-migration.test.ts tests/chat-side-stage2-observe.test.ts tests/chat-side-stage2-runner.test.ts tests/automation-core.test.ts tests/automation-http.test.ts tests/cron-core.test.ts tests/cron-schedule.test.ts tests/agent-run-turn.test.ts tests/chat-governance.test.ts tests/runtime.test.ts
