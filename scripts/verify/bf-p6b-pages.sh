#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node --import tsx tests/fixtures/p6b-pages.ts
node scripts/verify/p6b-wiring-pages.mjs
