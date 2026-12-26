#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
node scripts/verify/lib/host-posix-worker.mjs t-machine-worker || exit $?
source "$(dirname "${BASH_SOURCE[0]}")/lib/ensure-worker-artifact.sh"
ensure_worker_artifact
export NO_PROXY=localhost,127.0.0.1,::1
export no_proxy="$NO_PROXY"
node tests/fixtures/machine-http.mjs
