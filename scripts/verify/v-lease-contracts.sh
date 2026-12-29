#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-lease-contracts.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/contracts.sqlite"
export NODE_ENV=test
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
DATABASE_URL="$verification_dir/force.sqlite" node --import tsx tests/fixtures/lease-force-contracts.ts
node --import tsx src/db/migrate.ts
export SPROUT_ENVIRONMENT_ROOT="$verification_dir/environments"
export SPROUT_REPO_DIR="$verification_dir/repos"
if node --import tsx --input-type=module -e 'import { containmentStatus } from "./src/server/local-sandbox"; const status = containmentStatus(); if (!status.available) { console.error(status.detail); process.exit(77); }'; then
  node --import tsx tests/fixtures/local-provider-contracts.ts
  printf 'PASS lease force constraints and localmachine provider\n'
else
  rc=$?
  if [ "$rc" = 77 ]; then
    printf 'SKIP localmachine provider contracts: containment unavailable\n'
    exit 77
  fi
  exit "$rc"
fi
