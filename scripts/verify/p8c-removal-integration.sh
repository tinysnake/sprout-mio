#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

wiring=src/server/functions/agent.ts
grep -q 'export const forceRemoveProjectMemberFn = createServerFn({ method: "POST" })' "$wiring"
grep -q 'domain.forceRemoveProjectMember(' "$wiring"
grep -q 'machineRuntimeContext()' "$wiring"
if sed -n '/^export async function forceRemoveProjectMemberBoundary/,/^}/p' "$wiring" |
  grep -Eq 'sqlite\.transaction|db\.transaction|\.immediate\(|db\.(insert|update|delete)'; then
  echo "FAIL force removal boundary writes or opens its own transaction" >&2
  exit 1
fi
echo "PASS p8c force removal RPC is pure wiring"

verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-p8c-removal-integration.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/handoff.sqlite"
export NODE_ENV=test SPROUT_PI_ENABLED=false
node --import tsx tests/fixtures/p8c-forced-removal.ts handoff | tee "$verification_dir/handoff.log"

if ! grep -q '^p8c handoff target gate: refused (safe)' "$verification_dir/handoff.log"; then
  echo "FAIL p8c pending-handoff gate: 交接确认门没有拒绝已被移除的目标" >&2
  grep -n 'KNOWN-GAP' "$verification_dir/handoff.log" >&2 || true
  exit 1
fi
if grep -q '^KNOWN-GAP' "$verification_dir/handoff.log"; then
  echo "FAIL p8c pending-handoff gate: 租约落到了已移除的实例名下" >&2
  exit 1
fi

echo "PASS p8c forced removal integration"
