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
if command -v sandbox-exec >/dev/null 2>&1; then
  node --import tsx tests/fixtures/local-provider-contracts.ts
  local_provider_note="localmachine provider"
else
  printf 'SKIP localmachine provider contracts: containment unavailable\n'
  local_provider_note="localmachine provider (skipped: no containment)"
fi
printf 'PASS lease force constraints and %s\n' "$local_provider_note"
