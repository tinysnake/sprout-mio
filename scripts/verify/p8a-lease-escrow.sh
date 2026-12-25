#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-p8a-lease-escrow.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export NODE_ENV=test
export SPROUT_PI_ENABLED=false
export BETTER_AUTH_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
export NO_PROXY=localhost,127.0.0.1,::1
export no_proxy="$NO_PROXY"

DATABASE_URL="$verification_dir/contracts.sqlite" node --import tsx src/db/migrate.ts
DATABASE_URL="$verification_dir/contracts.sqlite" \
  pnpm exec vp test run tests/lease-contracts.test.ts

printf 'PASS lease escrow schema and migration contracts\n'
