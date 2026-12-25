#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export NODE_ENV=production
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
node scripts/verify/prepare.mjs server
node --import tsx scripts/p7/storage/measure-service.ts .verify/p7-service-baseline.json
