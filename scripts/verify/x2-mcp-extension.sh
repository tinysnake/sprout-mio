#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node scripts/verify/lib/host-pi-sdk.mjs x2-mcp-extension || exit $?

rand="$(od -An -N4 -tu4 /dev/urandom | tr -d ' ')"
dir=".verify/x2-mcp-extension-$rand"
mkdir -p "$dir"
export DATABASE_URL="$dir/x2.sqlite"
port="$(node --input-type=module -e 'const {createServer}=await import("node:net");const s=createServer();await new Promise(r=>s.listen(0,"127.0.0.1",r));console.log(s.address().port);await new Promise(r=>s.close(r));')"
export APP_ORIGIN="http://127.0.0.1:$port"
export SPROUT_PI_ENABLED=false
export BETTER_AUTH_SECRET="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
export X2_EVIDENCE="$PWD/$dir/evidence.json"
export X2_DIR="$PWD/$dir"
export NO_PROXY="localhost,127.0.0.1,::1"
export no_proxy="$NO_PROXY"
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy || true

trap 'printf "FAIL MCP extension (x2)\n" >&2' ERR
if pnpm exec tsx tests/fixtures/mcp-extension-live.ts > "$dir/probe.log" 2>&1; then
  cat "$dir/probe.log"
else
  probe_status=$?
  cat "$dir/probe.log"
  printf "FAIL MCP extension (x2)\n" >&2
  exit "$probe_status"
fi
node --input-type=module - "$X2_EVIDENCE" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const evidence = JSON.parse(readFileSync(process.argv[2], "utf8"));
assert(evidence.piMcpExports.includes("McpClient"), "real pi-mcp exports probed");
assert(evidence.piMcpExports.includes("parseJsonRpcMessage"), "parseJsonRpcMessage exported");
assert.equal(evidence.handlerOrder.at(-1), "connect", "handlers registered before connect");
assert(evidence.hostDrainsInTime, "mcp_session_exchange returns fast while draining");
assert.equal(evidence.catalogOnlyExplicitRegistrations, true, "catalog is explicit-only");
console.log(
  `PASS real Pi loaded the extension; pi-mcp ${evidence.piMcpVersion} exports=${evidence.piMcpExports.length}; handlers before connect; drain hold < 100 ms`,
);
console.log(
  `PASS catalog over real HTTP: ${evidence.catalogRegistrations} explicit registration(s), no implicit mcp.json scan`,
);
assert.equal(evidence.toolsListMatchesExpected, true, "tools/list must match the expected tool names");
assert.equal(evidence.endToEndToolsList, "pass", "end-to-end tools/list must have frames and the expected tool names");
console.log(
  `PASS end-to-end tools/list through the Sprout channel: ${evidence.toolCount} tools; expected names match`,
);
if (evidence.realServerToolsList === "pass") {
  console.log(
    `PASS real @modelcontextprotocol/server-everything@2.0.1 tools/list over the relay codec: ${evidence.realServerToolCount} tools (Machine-side dispatcher is a script stand-in, not r1-worker)`,
  );
}
// 工具数从实际 listTools 结果推导，不写死常量：pinned server 升级或多出来的工具不会变成过期断言。
assert.equal(evidence.toolCount, evidence.rawToolNames.length);
function atLeastSemver(actual, minimum) {
  const parse = (value, label) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    assert.ok(match, `${label} must be semver, got ${JSON.stringify(value)}`);
    return { numbers: match.slice(1, 4).map(Number), pre: match[4] ?? null };
  };
  const a = parse(actual, "probed Pi version");
  const b = parse(minimum, "minimum Pi version");
  for (let i = 0; i < 3; i++)
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i];
  if (a.pre !== b.pre) return a.pre === null;
  return true;
}
assert.equal(typeof evidence.nativePiVersion, "string", "Pi version probed from package.json");
assert.ok(
  atLeastSemver(evidence.nativePiVersion, "1.0.0"),
  `Pi ${evidence.nativePiVersion} must be >= 1.0.0`,
);
assert(evidence.realFrameWakes.some(t => t.holdEntered && t.newFrameCommitted && t.frames > 0 && t.elapsedMs < t.requestedHoldMs));
assert(evidence.workerDispatcherClientFrames > 0);
assert(evidence.workerDispatcherServerFrames > 0);
assert(evidence.attached.attached_at !== null);
assert(evidence.wakeControls.trials.find(t => t.mode === "with_remote_wake").elapsedMs < 1800);
assert(evidence.wakeControls.trials.find(t => t.mode === "without_remote_wake").elapsedMs >= 1800);
assert(evidence.wakeControls.trials.find(t => t.mode === "outer_rollback").frames === 0);
console.log(`PASS integration: Pi ${evidence.nativePiVersion} (>= 1.0.0), ${evidence.toolCount} tools through real Worker dispatcher; wake controls and rollback passed`);
NODE
printf 'PASS MCP extension verification (evidence %s)\n' "$X2_EVIDENCE"
