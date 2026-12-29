import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import {
  PINNED_CONTAINER_IMAGE,
  PINNED_CONTAINER_IMAGE_MESSAGE,
} from "../contracts/container-image";
import type { AppErrorCode } from "../contracts/result";
import { CONTAINER_BROWSER_ROOT } from "../contracts/container-browser";

/**
 * Docker CLI adapter for the container provider. Every failure is one of the three
 * provider-level facts the lease can act on: runtime unreachable, object missing, or a
 * conflicting object. There is deliberately no host-execution fallback.
 */
export class ContainerProviderError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message = code as string,
  ) {
    super(message);
    this.name = "ContainerProviderError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const SAFE_OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export type DockerExecOptions = {
  workdir?: string;
  stdin?: string | Buffer;
  timeoutMs?: number;
  maxBuffer?: number;
};

export type DockerResult = {
  status: number;
  stdout: string;
  stderr: string;
};

export type ContainerInspection = {
  Id: string;
  Name: string;
  Config: {
    Labels?: Record<string, string>;
    Image?: string;
    User?: string;
  };
  State: {
    Status: string;
    Running: boolean;
    ExitCode: number;
  };
  Mounts?: Array<{ Type?: string; Name?: string; Destination?: string; RW?: boolean }>;
};

export type ContainerSpec = {
  name: string;
  image: string;
  labels: Record<string, string>;
  uid: number;
  gid: number;
  pidsLimit: number;
  network: "none" | "egress";
  volumeName: string;
  browserVolume?: string | null;
};

export type VolumeInspection = {
  Name?: string;
  Driver?: string;
  Labels?: Record<string, string>;
};

export function dockerBin(): string {
  return process.env.SPROUT_DOCKER_BIN || "docker";
}

export function containerImage(override?: string | null): string {
  const image = override?.trim() || process.env.SPROUT_CONTAINER_IMAGE?.trim() || "";
  if (!PINNED_CONTAINER_IMAGE.test(image)) {
    throw new ContainerProviderError("conflict", PINNED_CONTAINER_IMAGE_MESSAGE);
  }
  return image;
}

export function imageDigestOf(image: string): string {
  const at = image.indexOf("@");
  if (at < 0) throw new ContainerProviderError("conflict", "镜像未固定到 digest");
  return image.slice(at + 1);
}

function isUnreachable(detail: string): boolean {
  return /cannot connect to the docker daemon|is the docker daemon running|error during connect|permission denied while trying to connect|docker daemon is not running|connect: no such file or directory/i.test(
    detail,
  );
}

function isMissing(detail: string): boolean {
  return /no such (?:object|container|volume|image)|not found/i.test(detail);
}

function failure(detail: string): never {
  if (isUnreachable(detail)) {
    throw new ContainerProviderError("machine_unavailable", detail.slice(0, 500));
  }
  if (isMissing(detail)) {
    throw new ContainerProviderError("directory_unavailable", detail.slice(0, 500));
  }
  throw new ContainerProviderError("conflict", detail.slice(0, 500));
}

function runDocker(args: string[], timeoutMs = DEFAULT_TIMEOUT_MS): DockerResult {
  const result = spawnSync(dockerBin(), args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: EXEC_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DOCKER_CLI_HINTS: "false" },
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ContainerProviderError("machine_unavailable", `找不到 Docker CLI：${dockerBin()}`);
    }
    if (code === "ETIMEDOUT") {
      throw new ContainerProviderError("machine_unavailable", "Docker CLI 超时");
    }
    throw new ContainerProviderError("machine_unavailable", result.error.message);
  }
  const status = result.status ?? 1;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (status !== 0) failure(`${stderr}\n${stdout}`.trim());
  return { status, stdout, stderr };
}

function runDockerResult(args: string[], timeoutMs = DEFAULT_TIMEOUT_MS): DockerResult {
  const result = spawnSync(dockerBin(), args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: EXEC_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DOCKER_CLI_HINTS: "false" },
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ContainerProviderError("machine_unavailable", `找不到 Docker CLI：${dockerBin()}`);
    }
    throw new ContainerProviderError("machine_unavailable", result.error.message);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function assertSafeObjectName(name: string): void {
  if (!SAFE_OBJECT_NAME.test(name)) {
    throw new ContainerProviderError("conflict", "Docker 对象名含非法字符");
  }
}

/** Pinned image digest verification: the local image must be exactly the requested digest. */
export function inspectImage(image: string): string {
  const expected = imageDigestOf(image);
  const result = runDocker([
    "image",
    "inspect",
    "--format",
    "{{range .RepoDigests}}{{println .}}{{end}}",
    image,
  ]);
  const references = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const match = references.find((reference) => reference.endsWith(`@${expected}`));
  if (!match) {
    throw new ContainerProviderError("conflict", "本机镜像不包含固定的 digest");
  }
  return match.slice(match.lastIndexOf("@") + 1);
}

export function inspectVolume(name: string): VolumeInspection | null {
  assertSafeObjectName(name);
  const result = runDockerResult(["volume", "inspect", "--format", "{{json .}}", name]);
  if (result.status !== 0) {
    const detail = `${result.stderr}\n${result.stdout}`.trim();
    if (isMissing(detail)) return null;
    failure(detail);
  }
  try {
    const parsed = JSON.parse(result.stdout) as VolumeInspection;
    if (parsed.Name !== name) {
      throw new ContainerProviderError("conflict", "Docker 返回了另一个 volume");
    }
    return parsed;
  } catch (error) {
    if (error instanceof ContainerProviderError) throw error;
    throw new ContainerProviderError("conflict", "Docker volume inspect 返回了无效 JSON");
  }
}

export function createVolume(name: string, labels: Record<string, string>): void {
  assertSafeObjectName(name);
  const args = ["volume", "create"];
  for (const [key, value] of Object.entries(labels)) args.push("--label", `${key}=${value}`);
  args.push(name);
  runDocker(args);
}

export function removeVolume(name: string): void {
  assertSafeObjectName(name);
  const result = runDockerResult(["volume", "rm", "-f", name]);
  if (result.status !== 0 && !isMissing(`${result.stderr}\n${result.stdout}`)) {
    failure(`${result.stderr}\n${result.stdout}`.trim());
  }
}

export function inspectVolumeLabels(name: string): Record<string, string> | null {
  assertSafeObjectName(name);
  const result = runDockerResult(["volume", "inspect", name]);
  if (result.status !== 0) {
    const detail = `${result.stderr}\n${result.stdout}`.trim();
    if (isMissing(detail)) return null;
    failure(detail);
  }
  try {
    const parsed = JSON.parse(result.stdout) as
      | { Labels?: Record<string, string> | null }
      | Array<{ Labels?: Record<string, string> | null }>;
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    return entry?.Labels ?? {};
  } catch {
    throw new ContainerProviderError("conflict", "Docker volume inspect 返回了无效 JSON");
  }
}

export function inspectContainer(id: string): ContainerInspection | null {
  const result = runDockerResult(["inspect", "--format", "{{json .}}", id]);
  if (result.status !== 0) {
    const detail = `${result.stderr}\n${result.stdout}`.trim();
    if (isMissing(detail)) return null;
    failure(detail);
  }
  try {
    return JSON.parse(result.stdout) as ContainerInspection;
  } catch {
    throw new ContainerProviderError("conflict", "Docker inspect 返回了无效 JSON");
  }
}

const SAFE_VOLUME_SOURCE = "[A-Za-z0-9][A-Za-z0-9_.-]*";
const WORKSPACE_MOUNT = new RegExp(
  `^type=volume,source=${SAFE_VOLUME_SOURCE},target=\\/workspace$`,
);
const BROWSER_ROOT_MOUNT = new RegExp(
  `^type=volume,source=${SAFE_VOLUME_SOURCE},target=${CONTAINER_BROWSER_ROOT.replace("/", "\\/")},readonly(?:=true)?$`,
);

function assertSafeCreateArgs(args: string[], allowChownCapability = false): void {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (
      arg === "--privileged" ||
      arg === "-v" ||
      arg === "--volume" ||
      arg.startsWith("--volume=") ||
      arg === "--device" ||
      arg.startsWith("--device=") ||
      (arg === "--cap-add" &&
        !(
          allowChownCapability &&
          (args[index + 1] === "CHOWN" || args[index + 1] === "DAC_OVERRIDE")
        )) ||
      arg.startsWith("--cap-add=") ||
      arg === "--pid" ||
      arg.startsWith("--pid=") ||
      arg === "--ipc" ||
      arg.startsWith("--ipc=") ||
      arg === "--userns" ||
      arg.startsWith("--userns=") ||
      arg.includes("/var/run/docker.sock")
    ) {
      throw new ContainerProviderError("conflict", `拒绝不安全的 Docker 参数：${arg}`);
    }
    if (arg === "--network" && args[index + 1] === "host") {
      throw new ContainerProviderError("conflict", "拒绝 host network");
    }
    if (arg === "--mount") {
      const mount = args[index + 1] ?? "";
      if (!WORKSPACE_MOUNT.test(mount) && !BROWSER_ROOT_MOUNT.test(mount)) {
        throw new ContainerProviderError("conflict", "容器只允许私有 volume 挂载到固定路径");
      }
    }
  }
}

export function initializeVolumeOwnership(spec: {
  volumeName: string;
  image: string;
  uid: number;
  gid: number;
}): void {
  assertSafeObjectName(spec.volumeName);
  const args = [
    "run",
    "--rm",
    "--user",
    "0:0",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=16m",
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "CHOWN",
    "--cap-add",
    "DAC_OVERRIDE",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "16",
    "--mount",
    `type=volume,source=${spec.volumeName},target=/workspace`,
    "--entrypoint",
    "/bin/sh",
    spec.image,
    "-ec",
    'owner="$1"; chown "$owner" /workspace; : > /workspace/.sprout-volume; chown "$owner" /workspace/.sprout-volume; chown "$owner" /workspace',
    "sh",
    `${spec.uid}:${spec.gid}`,
  ];
  assertSafeCreateArgs(args, true);
  runDocker(args, 30_000);
}

export function createContainer(spec: ContainerSpec): string {
  assertSafeObjectName(spec.name);
  assertSafeObjectName(spec.volumeName);
  if (spec.browserVolume) {
    assertSafeObjectName(spec.browserVolume);
    if (spec.browserVolume === spec.volumeName) {
      throw new ContainerProviderError("conflict", "browser volume 不能与 workspace volume 相同");
    }
  }
  if (!Number.isSafeInteger(spec.uid) || spec.uid <= 0) {
    throw new ContainerProviderError("conflict", "容器 uid 必须是非零整数");
  }
  if (!Number.isSafeInteger(spec.gid) || spec.gid <= 0) {
    throw new ContainerProviderError("conflict", "容器 gid 必须是非零整数");
  }
  if (!Number.isSafeInteger(spec.pidsLimit) || spec.pidsLimit < 16) {
    throw new ContainerProviderError("conflict", "pids limit 过小");
  }
  const args = [
    "create",
    "--name",
    spec.name,
    ...Object.entries(spec.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--user",
    `${spec.uid}:${spec.gid}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--network",
    spec.network === "none" ? "none" : "bridge",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(spec.pidsLimit),
    "--workdir",
    "/workspace",
    "--mount",
    `type=volume,source=${spec.volumeName},target=/workspace`,
    ...(spec.browserVolume
      ? [
          "--mount",
          `type=volume,source=${spec.browserVolume},target=${CONTAINER_BROWSER_ROOT},readonly`,
        ]
      : []),
    "--entrypoint",
    "/bin/sh",
    spec.image,
    "-c",
    "trap 'exit 0' TERM INT; while :; do sleep 3600; done",
  ];
  assertSafeCreateArgs(args);
  const result = runDocker(["container", ...args]);
  const id = result.stdout.trim().split("\n").at(-1) ?? "";
  if (!/^[0-9a-f]{12,64}$/.test(id)) {
    throw new ContainerProviderError("conflict", "Docker create 未返回容器 id");
  }
  return id;
}

export function startContainer(id: string): void {
  runDocker(["start", id]);
}

export function stopContainer(id: string): void {
  const inspection = inspectContainer(id);
  if (!inspection || !inspection.State.Running) return;
  runDocker(["stop", "--time", "5", id]);
}

export function removeContainer(id: string): void {
  const result = runDockerResult(["rm", "-f", id]);
  if (result.status !== 0 && !isMissing(`${result.stderr}\n${result.stdout}`)) {
    failure(`${result.stderr}\n${result.stdout}`.trim());
  }
}

export function execContainer(
  id: string,
  command: string[],
  options: DockerExecOptions = {},
): DockerResult {
  const args = ["exec"];
  if (options.stdin !== undefined) args.push("-i");
  if (options.workdir !== undefined) args.push("--workdir", options.workdir);
  args.push(id, ...command);
  const result = spawnSync(dockerBin(), args, {
    encoding: "utf8",
    input: options.stdin,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? EXEC_MAX_BUFFER,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, DOCKER_CLI_HINTS: "false" },
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ContainerProviderError("machine_unavailable", `找不到 Docker CLI：${dockerBin()}`);
    }
    if (code === "ETIMEDOUT") {
      throw new ContainerProviderError("machine_unavailable", "docker exec 超时");
    }
    throw new ContainerProviderError("machine_unavailable", result.error.message);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function spawnContainerExec(
  id: string,
  command: string[],
  options: { workdir?: string } = {},
): ChildProcess {
  const args = ["exec"];
  if (options.workdir !== undefined) args.push("--workdir", options.workdir);
  args.push(id, ...command);
  return spawn(dockerBin(), args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, DOCKER_CLI_HINTS: "false" },
  });
}

export function spawnContainerExecInteractive(
  id: string,
  command: string[],
  options: { workdir?: string } = {},
): ChildProcessWithoutNullStreams {
  const args = ["exec", "-i"];
  if (options.workdir !== undefined) args.push("--workdir", options.workdir);
  args.push(id, ...command);
  return spawn(dockerBin(), args, {
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
    env: { ...process.env, DOCKER_CLI_HINTS: "false" },
  }) as ChildProcessWithoutNullStreams;
}

/** `docker top` is exposed for diagnostics; execution uses /proc inside the container. */
export function containerTop(id: string): string {
  return runDocker(["top", id]).stdout;
}

/** Names of containers matching a label filter, used by diagnostics and tests. */
export function containerListNames(labelFilters: string[]): string[] {
  const args = ["ps", "-a"];
  for (const filter of labelFilters) args.push("--filter", `label=${filter}`);
  args.push("--format", "{{.Names}}");
  return runDocker(args)
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
