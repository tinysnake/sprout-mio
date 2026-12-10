#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-lease-contracts.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/contracts.sqlite"
export NODE_ENV=test
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
node --import tsx tests/fixtures/lease-contracts.ts
DATABASE_URL="$verification_dir/force.sqlite" node --import tsx tests/fixtures/lease-force-contracts.ts
node --import tsx src/db/migrate.ts
export SPROUT_ENVIRONMENT_ROOT="$verification_dir/environments"
if command -v sandbox-exec >/dev/null 2>&1; then
  node --import tsx tests/fixtures/local-provider-contracts.ts
  local_provider_note="localmachine provider"
else
  printf 'SKIP localmachine provider contracts: containment unavailable\n'
  local_provider_note="localmachine provider (skipped: no containment)"
fi
pnpm exec vp test run tests/lease-contracts.test.ts
pnpm exec vp test run tests/local-provider.test.ts
printf 'PASS lease contracts isolated migrations, SQL constraints, wire schemas and %s\n' "$local_provider_note"
