import { basename } from "node:path";

// 真实 POSIX Worker 门禁的先决条件：这些门禁的夹具按 macOS/Linux 的 POSIX 环境断言并启动真实 Worker。
// 非 POSIX 宿主时以 77 退出，runner 记为 skipped：不计失败、不产生通过结论。
export const HOST_POSIX_WORKER_EXIT = 77;
export const HOST_POSIX_WORKER_GATES = Object.freeze([
  "ah-execution-live-e2e",
  "t-machine-worker",
  "ap-p4d-handoff-worker",
  "u-machine-ui",
  "w-worker-remote",
  "y2-mcp-http-worker",
  "z-lease-integration",
  "p8a-lease-integration",
  "z3-mcp-acceptance",
]);
const hostPosixWorkerGates = new Set(HOST_POSIX_WORKER_GATES);

export function hostPosixWorkerUnsupported(gate, platform = process.platform) {
  return platform !== "darwin" && platform !== "linux" && hostPosixWorkerGates.has(gate);
}

export function posixWorkerSkipLines(gate, platform = process.platform) {
  return [
    `SKIP ${gate} 需要真实 POSIX Worker：当前平台 ${platform}`,
    `     门禁脚本：scripts/verify/${gate}.sh（先决条件检查见 scripts/verify/lib/host-posix-worker.mjs）`,
    `     在 macOS 或 Linux 上运行才会真正执行；跳过不产生通过结论。`,
  ];
}

if (basename(process.argv[1] ?? "") === "host-posix-worker.mjs") {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !hostPosixWorkerGates.has(args[0])) {
    console.error("usage: node scripts/verify/lib/host-posix-worker.mjs <gate-id>");
    process.exit(2);
  }
  const [gate] = args;
  if (process.platform === "darwin" || process.platform === "linux") process.exit(0);
  for (const line of posixWorkerSkipLines(gate)) console.log(line);
  process.exit(HOST_POSIX_WORKER_EXIT);
}
