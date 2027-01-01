import { NATIVE_LANE_BUDGET, AH_GROUPS } from "./native-lanes.mjs";

export const SUITE_CAPACITY = Object.freeze({
  process: 6,
  native: NATIVE_LANE_BUDGET,
  browser: 3,
  unit: 2,
  development: 2,
  sdk: 1,
  light: 2,
  port3141: 1,
  port3142: 1,
  port3144: 1,
  timing: 1,
});

const server = ["install", "server"];
const worker = ["install", "server", "worker"];
const extension = ["install", "extension"];
const privateTree = ["install"];
function plan(seconds, resources, preparation = [], sandbox = false) {
  return Object.freeze({
    estimatedMs: Math.round(seconds * 1000),
    resources: Object.freeze({ process: 1, ...resources }),
    preparation: Object.freeze([...preparation]),
    sandbox,
  });
}

// Retired gates stay on disk so archived plans and evidence references still resolve.
// They are tombstones: never classified, never run, never listed in any target.
export const RETIRED_GATES = Object.freeze([
  "i2-group-chat",
  "i3-public-channel",
  "i4-agent-fanout",
  "ac-execution-recovery-log",
  "af-execution-cancel-authority",
  "ak-execution-accept-fixes-2",
  "assistant-core",
  "ba-task-domain",
  "bd-task-migration",
  "crew-delegation",
  "crew-resource",
  "cron-core",
  "p8a-lease-escrow",
  "p8b-timeout",
  "p8b-timeout-integration",
  "run-attention",
  "s-machine-contracts",
  "v-container-provider",
  "webhook-core",
  "z2-mcp-integration",
]);

export const MANUAL_GATES = Object.freeze(["p8d-windows-worker"]);

export const SUITE_PLAN = Object.freeze({
  "chat-skills": plan(8, { unit: 1, sdk: 1 }),
  "builtin-browser": plan(60, { browser: 1 }, server),
  "p7-client-navigation": plan(35, { browser: 1 }, server),
  "p7-client-pwa": plan(20, { browser: 1 }, server),
  "p7-service-baseline": plan(30, { light: 1, timing: 1 }, server),
  "p7-storage-recovery": plan(40, { unit: 1 }, server),
  "bf-p6b-pages": plan(27, { development: 1, browser: 1 }, privateTree, true),
  "a-base": plan(54.969, { development: 1, unit: 1 }, privateTree, true),
  "ah-execution-live-e2e": plan(96.803, { native: AH_GROUPS.length }, worker),
  "al-execution-exit-custody": plan(12.791, {
    process: SUITE_CAPACITY.process,
    unit: 1,
    native: 1,
  }),
  "b-tooling": plan(69.675, { process: SUITE_CAPACITY.process, unit: 1 }, privateTree, true),
  "c-auth-rate-limit": plan(2.16, { light: 1 }, server),
  "c-data-auth": plan(21.026, { development: 1, unit: 1, browser: 1 }, privateTree, true),
  "d-runtime": plan(34.501, { development: 1 }, privateTree, true),
  "drain-http": plan(22.57, { light: 1, port3144: 1 }, server),
  "e-project": plan(4.284, { light: 1, browser: 1, port3141: 1 }, server),
  "f-docs": plan(0.161, { light: 1 }),
  "g-identity-data": plan(11.336, { light: 1 }, server),
  "h-project-agents": plan(5.78, { light: 1, browser: 1, port3142: 1 }, server),
  "i-chat": plan(10.695, { light: 1, browser: 1 }, server),
  "i5-project-removal": plan(4, { light: 1 }),
  "p6c-member-removal": plan(4, { light: 1 }),
  "p8c-removal-integration": plan(3, { light: 1 }),
  "i6-chat-info": plan(10, { light: 1 }, server),
  "j-info-hub": plan(8.758, { light: 1, browser: 1, port3144: 1 }, server),
  "k-acceptance": plan(41.234, { browser: 1 }, server),
  "k2-cross-family-isolation": plan(5.636, { light: 1, browser: 1 }, server),
  "worker-artifact": plan(8, { light: 1 }),
  "deploy-leaks": plan(6, { light: 1 }),
  "deploy-selftest": plan(45, { light: 1 }),
  "deploy-rehearse": plan(180, { light: 2 }),
  "deploy-update": plan(300, { light: 2 }),
  "l-docs": plan(2.341, { light: 1 }),
  "l-docs-probes": plan(81.072, { light: 1 }),
  "m-error-mapping": plan(1.362, { light: 1 }, server),
  "n-pi-session": plan(14.426, { light: 1 }, server),
  "o-turn-semantics": plan(12.68, { light: 1, browser: 1 }, server),
  "p-repo-entry": plan(34.693, { light: 1, browser: 1 }, server),
  "q-info-hub-runs": plan(11.792, { light: 1, browser: 1, unit: 1 }, server),
  "r-ui-layout": plan(18.961, { browser: 1 }, server),
  "t-machine-worker": plan(67.424, { native: 1, browser: 1, development: 1 }, worker, true),
  "u-machine-ui": plan(75.372, { native: 1, browser: 1 }, worker),
  "p4a-machine-scenes": plan(90, { development: 1, browser: 1 }, privateTree, true),
  "v-lease-contracts": plan(2.619, { unit: 1 }),
  "p8a-lease-integration": plan(70, { native: 1, sdk: 1, timing: 1 }, worker),
  "v-mcp-contracts": plan(11.609, { unit: 1 }),
  "v-worktree-provider": plan(25, { unit: 1 }),
  "w-worker-remote": plan(66.076, { native: 1, browser: 1 }, worker),
  "p8d-windows-worker": plan(240, { light: 1 }, ["install"]),
  "ap-p4d-handoff-worker": plan(74, { native: 1, browser: 1 }, worker),
  "as-p5a-chat-ui": plan(45, { browser: 1 }, server),
  "as-p5b-task-pages": plan(30, { development: 1, browser: 1 }, privateTree, true),
  "rm2-attachments": plan(110, { browser: 1 }, server),
  "rm3-html": plan(95, { browser: 1 }, server),
  "approval-ui": plan(75, { browser: 1 }, server),
  "project-lead-collab-ui": plan(30, { browser: 1 }, server),
  "ui-scenarios": plan(60, { browser: 1 }, server),
  "x-remote-tools": plan(2.063, { unit: 1, sdk: 1 }),
  "x2-mcp-extension": plan(13.791, { unit: 1, native: 1, sdk: 1, timing: 1 }, extension),
  "x3-mcp-extension-surface": plan(2.805, { unit: 1, sdk: 1 }),
  "y-lease-ui": plan(60.044, { development: 1, browser: 1 }, privateTree, true),
  "y2-mcp-http-worker": plan(1.933, { unit: 1, native: 1, sdk: 1 }, ["install", "worker"]),
  "z-lease-integration": plan(52.166, { native: 1, browser: 1, sdk: 1, timing: 1 }, worker),
  "z3-mcp-acceptance": plan(27.517, { unit: 1, native: 2, sdk: 1, timing: 1 }, [
    ...worker,
    "extension",
  ]),
});

export function fitsResources(used, requested) {
  return Object.entries(requested).every(
    ([name, count]) => (used[name] ?? 0) + count <= SUITE_CAPACITY[name],
  );
}

export function allocateResources(used, requested, direction) {
  for (const [name, count] of Object.entries(requested))
    used[name] = (used[name] ?? 0) + count * direction;
}
