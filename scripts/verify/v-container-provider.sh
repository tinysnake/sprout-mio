#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-container-provider.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/container.sqlite"
export SPROUT_ENVIRONMENT_ROOT="$verification_dir/environments"
export SPROUT_FAKE_DOCKER_STATE="$verification_dir/docker"
export NODE_ENV=test
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
node --import tsx src/db/migrate.ts
pnpm exec vp test run tests/container-provider.test.ts
printf 'PASS container provider volume, labels, network default egress, incarnation and release policies\n'
