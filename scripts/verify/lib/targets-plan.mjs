import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MANUAL_GATES, RETIRED_GATES, SUITE_PLAN } from "./suite-plan.mjs";

export const PORTABLE_GROUPS = Object.freeze(["tooling", "base", "contracts", "docs"]);
export const CONTAINER_GROUPS = Object.freeze([
  "api-a",
  "turns",
  "browser-b",
  "api-b",
  "browser-c",
  "browser-a",
]);

export const CI_GROUPS = Object.freeze({
  "api-a": ["d-runtime", "drain-http", "i-chat", "ui-scenarios"],
  turns: [
    "k2-cross-family-isolation",
    "m-error-mapping",
    "n-pi-session",
    "o-turn-semantics",
    "p-repo-entry",
    "q-info-hub-runs",
  ],
  "browser-b": ["k-acceptance", "r-ui-layout", "rm2-attachments"],
  "api-b": [
    "c-auth-rate-limit",
    "e-project",
    "h-project-agents",
    "i5-project-removal",
    "i6-chat-info",
    "j-info-hub",
    "p4a-machine-scenes",
    "p6c-member-removal",
    "p7-service-baseline",
    "p7-storage-recovery",
    "p8c-removal-integration",
  ],
  "browser-c": [
    "as-p5a-chat-ui",
    "as-p5b-task-pages",
    "builtin-browser",
    "c-data-auth",
    "p7-client-navigation",
    "p7-client-pwa",
    "rm3-html",
  ],
  "browser-a": ["bf-p6b-pages", "y-lease-ui", "approval-ui", "project-lead-collab-ui"],
  tooling: ["b-tooling", "deploy-selftest", "worker-artifact", "g-identity-data"],
  base: ["a-base"],
  contracts: [
    "v-lease-contracts",
    "v-mcp-contracts",
    "v-worktree-provider",
    "al-execution-exit-custody",
  ],
  docs: ["f-docs", "l-docs", "l-docs-probes", "deploy-leaks"],
});

export const LOCAL_GATES = Object.freeze({
  "chat-skills":
    "真实已安装 Pi SDK 的 scoped skills catalog、SQLite span、prompt/steer 投递与故障边界",
  "a-base": "真实已安装 Pi CLI；其他 A 检查由 CI 执行",
  "b-tooling": "已安装 Pi SDK/CLI 测试文件与真实 POSIX Worker 用例；其他 B 检查由 CI 执行",
  "ah-execution-live-e2e": "真实 POSIX Worker 生命周期",
  "t-machine-worker": "真实 POSIX 环境及 shell 探测",
  "ap-p4d-handoff-worker": "真实 POSIX Worker、生产服务与 Agent HTTP 边界",
  "u-machine-ui": "真实 POSIX Worker 的页面链路",
  "w-worker-remote": "真实 POSIX Worker 的 lease force 与进程存续",
  "y2-mcp-http-worker": "真实 Worker 初始化及环境探测",
  "x-remote-tools": "真实已安装 Pi SDK 的 remote tools",
  "x2-mcp-extension": "真实 Pi McpClient/DefaultResourceLoader 与 Worker dispatcher 转发",
  "x3-mcp-extension-surface": "真实 Pi extension 运行环境",
  "z-lease-integration": "真实 POSIX Worker、已安装 Pi SDK 的 runner/model/tool 链路",
  "p8a-lease-integration": "真实 POSIX Worker、已安装 Pi SDK 与生产 HTTP 的挂靠/撤销链路",
  "z3-mcp-acceptance": "内嵌真实 Pi MCP 验收及历史证据校验（含 y2 真实 POSIX Worker）",
  "deploy-rehearse": "本机端口与 pnpm 构建：首次部署、升级、回滚演练",
  "deploy-update": "本机端口与 pnpm 构建：下载、激活、失败回滚的自更新演练",
});

export function validateGateTargets(root) {
  const actual = readdirSync(join(root, "scripts/verify"))
    .filter((name) => name.endsWith(".sh"))
    .map((name) => name.slice(0, -3))
    .filter((name) => !RETIRED_GATES.includes(name))
    .sort();
  const remote = Object.values(CI_GROUPS).flat();
  if (new Set(remote).size !== remote.length) throw new Error("Duplicate CI gate assignment");
  const covered = [...new Set([...remote, ...Object.keys(LOCAL_GATES), ...MANUAL_GATES])].sort();
  if (JSON.stringify(actual) !== JSON.stringify(covered))
    throw new Error(
      "Verification gate inventory changed; classify every gate before running targets",
    );
  const shared = remote.filter((id) => Object.hasOwn(LOCAL_GATES, id)).sort();
  if (JSON.stringify(shared) !== JSON.stringify(["a-base", "b-tooling"]))
    throw new Error("Only explicitly split A/B gates may have two targets");
  // The plan says which gates need the isolated tree; lib/sandbox.mjs decides which gates it will
  // accept. Two modules own one fact, so read the whitelist as text and compare it here: a
  // sandbox:true gate the sandbox refuses must fail before any command spawns, not at spawn time.
  const whitelist = sandboxGates(root);
  const sandboxed = Object.entries(SUITE_PLAN)
    .filter(([, plan]) => plan.sandbox)
    .map(([id]) => id)
    .sort();
  const missing = sandboxed.filter((id) => !whitelist.includes(id));
  if (missing.length)
    throw new Error(
      `Suite plan sandboxes ${missing.join(",")} but lib/sandbox.mjs does not whitelist it`,
    );
  return { ci: remote, local: Object.keys(LOCAL_GATES), manual: [...MANUAL_GATES] };
}

export function sandboxGates(root) {
  const source = readFileSync(join(root, "scripts/verify/lib/sandbox.mjs"), "utf8");
  const block = source.match(/const gates = new Set\(\[([\s\S]*?)\]\);/);
  if (!block) throw new Error("Cannot read the verification sandbox gate whitelist");
  return [...block[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}
