#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export ASSISTANT_BENCH_MODEL="${ASSISTANT_BENCH_MODEL:-${SPROUT_VERIFY_PI_MODEL:-}}"
if [ -z "$ASSISTANT_BENCH_MODEL" ]; then
  echo 'ASSISTANT_BENCH_MODEL or SPROUT_VERIFY_PI_MODEL must explicitly name a model' >&2
  exit 2
fi
export SPROUT_VERIFY_PI_MODEL="$ASSISTANT_BENCH_MODEL"
source scripts/verify/lib/live-model.sh
sprout_live_model
exec node --import tsx scripts/verify-live/assistant-bench/bench.ts "$@"
