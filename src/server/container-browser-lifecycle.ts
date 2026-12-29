import { environmentIdSchema } from "../contracts/environment";
import { CONTAINER_BROWSER_TMP_ROOT } from "../contracts/container-browser";
import { ContainerProviderError, execContainer } from "./container-runtime";

export interface ContainerBrowserHostLifecycle {
  stopSync(): void;
  close(): Promise<void>;
}

type RegistryEntry = {
  client: ContainerBrowserHostLifecycle;
  containerId: string | null;
};

const registry = new Map<string, RegistryEntry>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function containerBrowserRuntimeRoot(environmentId: string): string {
  const parsed = environmentIdSchema.safeParse(environmentId);
  if (!parsed.success) {
    throw new ContainerProviderError("conflict", "container browser environment id 无效");
  }
  return `${CONTAINER_BROWSER_TMP_ROOT}/${parsed.data}`;
}

export function registerContainerBrowserHost(
  environmentId: string,
  client: ContainerBrowserHostLifecycle,
): void {
  const existing = registry.get(environmentId);
  if (existing && existing.client !== client) {
    existing.client.stopSync();
    if (existing.containerId) {
      try {
        cleanupContainerBrowserRuntimeSync(existing.containerId, environmentId);
      } catch {}
    }
  }
  registry.set(environmentId, { client, containerId: null });
}

export function bindContainerBrowserHost(
  environmentId: string,
  client: ContainerBrowserHostLifecycle,
  containerId: string,
): void {
  const entry = registry.get(environmentId);
  if (!entry || entry.client !== client) {
    registry.set(environmentId, { client, containerId });
    return;
  }
  entry.containerId = containerId;
}

export function unregisterContainerBrowserHost(
  environmentId: string,
  client: ContainerBrowserHostLifecycle,
): void {
  const entry = registry.get(environmentId);
  if (entry?.client === client) registry.delete(environmentId);
}

export function containerBrowserHostForEnvironment(
  environmentId: string,
): ContainerBrowserHostLifecycle | undefined {
  return registry.get(environmentId)?.client;
}

function containerExecStatus(
  containerId: string,
  command: string[],
): { status: number; stdout: string; stderr: string } {
  return execContainer(containerId, command, { workdir: "/workspace" });
}

function containerProcessAlive(containerId: string, pid: number): boolean {
  const result = containerExecStatus(containerId, [
    "/bin/sh",
    "-c",
    'if [ -r "/proc/$1/stat" ]; then state=$(cut -d" " -f3 "/proc/$1/stat" 2>/dev/null); [ "$state" = "Z" ] && exit 1; fi; kill -0 "$1" 2>/dev/null',
    "sh",
    String(pid),
  ]);
  return result.status === 0;
}

function containerProcesses(containerId: string): Array<{ pid: number; command: string }> {
  const result = containerExecStatus(containerId, [
    "/bin/sh",
    "-c",
    'for d in /proc/[0-9]*; do pid=${d#/proc/}; cmd=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null); [ -n "$cmd" ] && printf "%s\\t%s\\n" "$pid" "$cmd"; done',
  ]);
  if (result.status !== 0) return [];
  const items: Array<{ pid: number; command: string }> = [];
  for (const line of result.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const pid = Number(line.slice(0, tab));
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    items.push({ pid, command: line.slice(tab + 1).trim() });
  }
  return items;
}

function signalContainerProcess(containerId: string, pid: number, signal: "TERM" | "KILL") {
  if (pid <= 1) return;
  containerExecStatus(containerId, [
    "/bin/sh",
    "-c",
    'kill -s "$1" "$2" 2>/dev/null || true',
    "sh",
    signal,
    String(pid),
  ]);
}

function waitForPidsGone(
  containerId: string,
  pids: number[],
  timeoutMs: number,
  now: () => number = Date.now,
): number[] {
  const deadline = now() + timeoutMs;
  let alive = [...pids];
  while (now() < deadline) {
    alive = alive.filter((pid) => containerProcessAlive(containerId, pid));
    if (alive.length === 0) return [];
    sleepSync(50);
  }
  return alive;
}

function stopPids(
  containerId: string,
  pids: number[],
  termTimeoutMs: number,
  killTimeoutMs: number,
): void {
  const unique = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  if (unique.length === 0) return;
  for (const pid of unique) signalContainerProcess(containerId, pid, "TERM");
  let alive = waitForPidsGone(containerId, unique, termTimeoutMs);
  if (alive.length > 0) {
    for (const pid of alive) signalContainerProcess(containerId, pid, "KILL");
    alive = waitForPidsGone(containerId, alive, killTimeoutMs);
  }
  if (alive.length > 0) {
    throw new ContainerProviderError("conflict", "容器内 Browser 进程仍存活，拒绝释放");
  }
}

export function cleanupContainerBrowserRuntimeSync(
  containerId: string,
  environmentId: string,
): void {
  const runtimeRoot = containerBrowserRuntimeRoot(environmentId);
  const pidResult = containerExecStatus(containerId, [
    "/bin/sh",
    "-c",
    'cat "$1" 2>/dev/null',
    "sh",
    `${runtimeRoot}/host.pid`,
  ]);
  const hostPid = pidResult.status === 0 ? Number(pidResult.stdout.trim()) : NaN;
  const processes = containerProcesses(containerId);
  const pids: number[] = [];
  if (
    Number.isSafeInteger(hostPid) &&
    hostPid > 1 &&
    processes.some((entry) => entry.pid === hostPid && entry.command.includes(runtimeRoot))
  )
    pids.push(hostPid);
  for (const entry of processes) {
    if (entry.command.includes(runtimeRoot)) pids.push(entry.pid);
  }
  stopPids(containerId, pids, 2_000, 2_000);
  const remaining = containerProcesses(containerId)
    .filter((entry) => entry.command.includes(runtimeRoot))
    .map((entry) => entry.pid);
  stopPids(containerId, remaining, 1_000, 1_000);
  const remove = containerExecStatus(containerId, [
    "/bin/sh",
    "-c",
    'rm -rf "$1" && test ! -e "$1"',
    "sh",
    runtimeRoot,
  ]);
  if (remove.status !== 0) {
    throw new ContainerProviderError("conflict", "无法清理容器内 Browser runtime 目录");
  }
}

export function stopContainerBrowserHostSync(environmentId: string, containerId: string): void {
  const entry = registry.get(environmentId);
  registry.delete(environmentId);
  if (entry) {
    try {
      entry.client.stopSync();
    } catch {}
  }
  cleanupContainerBrowserRuntimeSync(containerId, environmentId);
}

export function disposeContainerBrowserHostSync(environmentId: string): void {
  const entry = registry.get(environmentId);
  registry.delete(environmentId);
  if (entry) {
    try {
      entry.client.stopSync();
    } catch {}
  }
}

export async function closeAllContainerBrowserHosts(): Promise<void> {
  const entries = [...registry.entries()];
  registry.clear();
  await Promise.allSettled(
    entries.map(async ([environmentId, entry]) => {
      await entry.client.close().catch(() => undefined);
      if (entry.containerId) {
        try {
          cleanupContainerBrowserRuntimeSync(entry.containerId, environmentId);
        } catch {}
      }
    }),
  );
}
