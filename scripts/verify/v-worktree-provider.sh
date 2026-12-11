#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-worktree-provider.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/worktree.sqlite"
export SPROUT_ENVIRONMENT_ROOT="$verification_dir/environments"
export NODE_ENV=test
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
node --import tsx src/db/migrate.ts
if command -v sandbox-exec >/dev/null 2>&1; then
  pnpm exec vp test run tests/worktree-provider.test.ts
  printf 'PASS worktree provider base clone, broker lock, dirty retention, repair and confinement\n'
else
  printf 'SKIP worktree provider: containment unavailable\n'
fi
