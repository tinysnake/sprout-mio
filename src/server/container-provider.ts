import { createHash, randomBytes } from "node:crypto";
import { gitRemoteInput } from "../contracts/project-config";
import { posix } from "node:path";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  PINNED_CONTAINER_IMAGE,
  PINNED_CONTAINER_IMAGE_MESSAGE,
} from "../contracts/container-image";
import type { EnvironmentHealth } from "../contracts/environment";
import { APP_VERSION } from "../contracts/version";
import { BROWSER_HOST_PROTOCOL_VERSION } from "../contracts/browser-host";
import { BROWSER_VERSION } from "../browser-host/release";
import {
  CONTAINER_BROWSER_ROOT,
  CONTAINER_BROWSER_VOLUME_DRIVER,
  containerBrowserMetadataSchema,
  containerBrowserVolumeLabels,
  containerBrowserVolumeNameSchema,
  type ContainerBrowserCapability,
} from "../contracts/container-browser";
import type { RemoteOperation, RemoteResultPayload } from "../contracts/remote";
import type { REMOTE_FAILURE_REASONS } from "../contracts/remote";
import { db } from "../db";
import {
  environment,
  environmentBoundary,
  environmentLease,
  environmentResource,
  localExecution,
  projectEnvironment,
  projectProfile,
} from "../db/schema";
import { environmentTarget } from "./environment-target";
import {
  ContainerProviderError,
  containerImage,
  createContainer,
  createVolume,
  execContainer,
  imageDigestOf,
  initializeVolumeOwnership,
  inspectContainer,
  inspectImage,
  inspectVolume,
  inspectVolumeLabels,
  removeContainer,
  removeVolume,
  startContainer,
  stopContainer,
} from "./container-runtime";
import type { ContainerInspection } from "./container-runtime";
import {
  containerBrowserRuntimeRoot,
  disposeContainerBrowserHostSync,
  stopContainerBrowserHostSync,
} from "./container-browser-lifecycle";
export { ContainerProviderError } from "./container-runtime";

type FailureReason = (typeof REMOTE_FAILURE_REASONS)[number];
type TargetKey = { projectId: string; environmentId: string };
type Resource = typeof environmentResource.$inferSelect;

const PATH_MAX_LENGTH = 4096;
const PROCESS_LIST_LIMIT = 200;
const COMMAND_LIMIT = 1024;
const FILE_CONTENT_LIMIT = 262_144;

export type ContainerProviderRef = {
  kind: "container";
  projectId: string;
  environmentId: string;
  incarnation: number;
  containerId: string;
  containerName: string;
  volumeName: string;
  image: string;
  imageDigest: string;
  uid: number;
  gid: number;
  pidsLimit: number;
  network: "none" | "egress";
  workDirectory: string;
  browserVolume: string | null;
};

export type ContainerProvision = {
  incarnation: number;
  created: boolean;
  containerId: string;
  volumeName: string;
  workDirectory: string;
  providerRef: ContainerProviderRef;
};

export type ContainerSettings = {
  image: string | null;
  uid: number;
  gid: number;
  pidsLimit: number;
  network: "none" | "egress";
  workDirectory: string;
  browserVolume: string | null;
};

const containerSettingsSchema = z.object({
  kind: z.literal("container"),
  image: z
    .string()
    .regex(PINNED_CONTAINER_IMAGE, { message: PINNED_CONTAINER_IMAGE_MESSAGE })
    .optional(),
  container: z
    .object({
      uid: z.number().int().min(1).max(2_000_000_000).optional(),
      gid: z.number().int().min(1).max(2_000_000_000).optional(),
      pidsLimit: z.number().int().min(16).max(4096).optional(),
      network: z.enum(["none", "egress"]).optional(),
      workDirectory: z.string().min(1).max(PATH_MAX_LENGTH).optional(),
      browserVolume: containerBrowserVolumeNameSchema.optional(),
    })
    .optional(),
});

/**
 * Container paths are root-relative to the workspace mount. Reject anything that could
 * escape it before the value reaches a Docker argv.
 */
export function containerRelativePath(input: string): string {
  if (input.length === 0) {
    throw new ContainerProviderError("directory_unavailable", "路径不能为空");
  }
  if (input.length > PATH_MAX_LENGTH) {
    throw new ContainerProviderError("directory_unavailable", "路径过长");
  }
  if (input.includes("\0") || /[\r\n]/.test(input)) {
    throw new ContainerProviderError("directory_unavailable", "路径含非法字符");
  }
  if (input.startsWith("/")) {
    throw new ContainerProviderError("directory_unavailable", "路径必须是相对 Project root 的路径");
  }
  if (input.split("/").includes("..")) {
    throw new ContainerProviderError("directory_unavailable", "路径不能包含 ..");
  }
  const normalized = posix.normalize(input);
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    throw new ContainerProviderError("directory_unavailable", "路径逃出 Project root");
  }
  return normalized === "" ? "." : normalized;
}

function containerWorkdir(workDirectory: string): string {
  return workDirectory === "." ? "/workspace" : `/workspace/${workDirectory}`;
}

export function readContainerSettings(projectId: string): ContainerSettings {
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, projectId))
    .get();
  if (!profile || profile.environmentKind !== "container") {
    throw new ContainerProviderError("conflict", "Project 当前环境类型不是 container");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(profile.environmentSettingsJson);
  } catch {
    throw new ContainerProviderError("conflict", "Project container 设置不是有效 JSON");
  }
  const result = containerSettingsSchema.safeParse(parsed);
  if (!result.success) {
    throw new ContainerProviderError("conflict", "Project container 设置无效");
  }
  const container = result.data.container;
  const workDirectory = containerRelativePath(container?.workDirectory ?? ".");
  return {
    image: result.data.image ?? null,
    uid: container?.uid ?? 1000,
    gid: container?.gid ?? 1000,
    pidsLimit: container?.pidsLimit ?? 256,
    network: container?.network ?? "egress",
    workDirectory,
    browserVolume: container?.browserVolume ?? null,
  };
}

function browserVolumeProblem(
  name: string,
): { reason: "not_installed" | "start_failed"; message: string } | null {
  const parsed = containerBrowserVolumeNameSchema.safeParse(name);
  if (!parsed.success) {
    return { reason: "start_failed", message: "Browser volume must be a Docker named volume." };
  }
  let volume;
  try {
    volume = inspectVolume(parsed.data);
  } catch (error) {
    return {
      reason: "start_failed",
      message: error instanceof Error ? error.message : "Browser volume inspection failed.",
    };
  }
  if (!volume) {
    return {
      reason: "not_installed",
      message: `Container browser volume ${parsed.data} does not exist.`,
    };
  }
  if (volume.Driver !== CONTAINER_BROWSER_VOLUME_DRIVER) {
    return {
      reason: "start_failed",
      message: `Container browser volume ${parsed.data} must use the local Docker driver.`,
    };
  }
  const expected = containerBrowserVolumeLabels();
  const labels = volume.Labels ?? {};
  for (const [key, value] of Object.entries(expected)) {
    if (labels[key] !== value) {
      return {
        reason: "start_failed",
        message: `Container browser volume ${parsed.data} is missing label ${key}=${value}.`,
      };
    }
  }
  return null;
}

function assertBrowserVolume(name: string | null, workspaceVolume?: string): void {
  if (name === null) return;
  if (workspaceVolume !== undefined && name === workspaceVolume) {
    throw new ContainerProviderError("conflict", "browser volume 不能与 workspace volume 相同");
  }
  const problem = browserVolumeProblem(name);
  if (problem) throw new ContainerProviderError("conflict", problem.message);
}

function latestResource(environmentId: string, projectId?: string): Resource[] {
  return db
    .select()
    .from(environmentResource)
    .where(
      projectId === undefined
        ? eq(environmentResource.environmentId, environmentId)
        : and(
            eq(environmentResource.projectId, projectId),
            eq(environmentResource.environmentId, environmentId),
          ),
    )
    .orderBy(desc(environmentResource.incarnation))
    .all();
}

function liveResource(environmentId: string, projectId?: string): Resource | undefined {
  return latestResource(environmentId, projectId).find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
}

function readContainerRef(value: Record<string, unknown> | null): ContainerProviderRef {
  if (
    !value ||
    value.kind !== "container" ||
    typeof value.projectId !== "string" ||
    typeof value.environmentId !== "string" ||
    typeof value.incarnation !== "number" ||
    typeof value.containerId !== "string" ||
    typeof value.containerName !== "string" ||
    typeof value.volumeName !== "string" ||
    typeof value.image !== "string" ||
    typeof value.imageDigest !== "string" ||
    typeof value.uid !== "number" ||
    typeof value.gid !== "number" ||
    typeof value.pidsLimit !== "number" ||
    (value.network !== "none" && value.network !== "egress") ||
    typeof value.workDirectory !== "string" ||
    !(
      value.browserVolume === undefined ||
      value.browserVolume === null ||
      typeof value.browserVolume === "string"
    )
  ) {
    throw new ContainerProviderError("conflict", "container resource 缺少 provider ref");
  }
  containerRelativePath(value.workDirectory);
  if (typeof value.browserVolume === "string") {
    const volume = containerBrowserVolumeNameSchema.safeParse(value.browserVolume);
    if (!volume.success) {
      throw new ContainerProviderError("conflict", "container resource browser volume 无效");
    }
  }
  return {
    ...value,
    browserVolume: typeof value.browserVolume === "string" ? value.browserVolume : null,
  } as ContainerProviderRef;
}

function assertRefBinding(ref: ContainerProviderRef, key: TargetKey, incarnation: number): void {
  if (
    ref.projectId !== key.projectId ||
    ref.environmentId !== key.environmentId ||
    ref.incarnation !== incarnation
  ) {
    throw new ContainerProviderError("conflict", "container provider ref 指向另一个 target");
  }
}

function targetFor(key: TargetKey) {
  const target = environmentTarget(key.projectId, key.environmentId);
  if (!target || target.kind !== "container") {
    throw new ContainerProviderError("conflict", "目标不是 container environment");
  }
  if (target.hostScope !== "local") {
    throw new ContainerProviderError("conflict", "container provider 目前只支持本机 Docker");
  }
  return target;
}

function labelsFor(
  key: TargetKey,
  incarnation: number,
  imageDigest: string,
): Record<string, string> {
  return {
    "sprout.managed": "true",
    "sprout.provider": "container",
    "sprout.project.id": key.projectId,
    "sprout.environment.id": key.environmentId,
    "sprout.environment.incarnation": String(incarnation),
    "sprout.image.digest": imageDigest,
  };
}

function assertRefIdentity(inspection: ContainerInspection, ref: ContainerProviderRef): void {
  if (inspection.Id !== ref.containerId) {
    throw new ContainerProviderError("conflict", "Docker 返回了另一个容器 id");
  }
  const labels = inspection.Config.Labels ?? {};
  const expected = labelsFor(
    { projectId: ref.projectId, environmentId: ref.environmentId },
    ref.incarnation,
    ref.imageDigest,
  );
  for (const [name, value] of Object.entries(expected)) {
    if (labels[name] !== value) {
      throw new ContainerProviderError("conflict", `容器 label ${name} 不匹配`);
    }
  }
  const mounts = inspection.Mounts ?? [];
  if (mounts.some((entry) => entry.Type !== "volume")) {
    throw new ContainerProviderError("conflict", "容器包含非 volume 挂载");
  }
  if (
    mounts.some(
      (entry) => entry.Destination !== "/workspace" && entry.Destination !== CONTAINER_BROWSER_ROOT,
    )
  ) {
    throw new ContainerProviderError("conflict", "容器包含未授权的挂载路径");
  }
  const mount = mounts.find((entry) => entry.Destination === "/workspace");
  if (!mount || mount.Name !== ref.volumeName) {
    throw new ContainerProviderError("conflict", "容器 workspace volume 与 resource 不一致");
  }
  const browserMount = mounts.find((entry) => entry.Destination === CONTAINER_BROWSER_ROOT);
  if (ref.browserVolume) {
    if (!browserMount || browserMount.Name !== ref.browserVolume || browserMount.RW === true) {
      throw new ContainerProviderError("conflict", "容器 browser volume 与 resource 不一致");
    }
  } else if (browserMount) {
    throw new ContainerProviderError("conflict", "容器包含未授权的 browser volume 挂载");
  }
}

function claimBoundary(key: TargetKey, hostId: string, boundaryKey: string, now: Date): void {
  const existing = db
    .select()
    .from(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, key.projectId),
        eq(environmentBoundary.environmentId, key.environmentId),
      ),
    )
    .get();
  if (existing) {
    if (existing.hostId === hostId && existing.boundaryKey === boundaryKey) return;
    throw new ContainerProviderError("conflict", "environment 已被另一个容器认领");
  }
  try {
    db.insert(environmentBoundary)
      .values({
        projectId: key.projectId,
        environmentId: key.environmentId,
        hostId,
        boundaryKey,
        claimedAt: now,
      })
      .run();
  } catch {
    throw new ContainerProviderError("conflict", "容器已被其它 environment 认领");
  }
}

function clearBoundary(key: TargetKey): void {
  db.delete(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, key.projectId),
        eq(environmentBoundary.environmentId, key.environmentId),
      ),
    )
    .run();
}

function markResourceState(resource: Resource, state: Resource["state"], now: Date): void {
  db.update(environmentResource)
    .set({ state, changedAt: now })
    .where(
      and(
        eq(environmentResource.projectId, resource.projectId),
        eq(environmentResource.environmentId, resource.environmentId),
        eq(environmentResource.incarnation, resource.incarnation),
      ),
    )
    .run();
}

/**
 * Provisions one container incarnation. A live resource is reused only after its
 * immutable id, labels, image digest and volume pass verification; otherwise the next
 * incarnation starts from a fresh named volume.
 */
function prepareContainerRepository(
  ref: ContainerProviderRef,
  repository: { checkout: string; url: string; branch: string },
): void {
  const { checkout, url, branch } = repository;
  const {
    containerId,
    containerName,
    environmentId,
    projectId,
    incarnation,
    image,
    imageDigest,
    volumeName,
    uid,
    gid,
    pidsLimit,
    network,
  } = ref;
  const options = { workdir: "/workspace" };
  const existing = execContainer(
    containerId,
    ["git", "-C", checkout, "config", "--local", "--get", "remote.origin.url"],
    options,
  );
  if (existing.status === 0 && existing.stdout.trim() === url) return;
  const bootstrapId =
    network === "egress"
      ? containerId
      : createContainer({
          name: `${containerName}-git-${randomBytes(4).toString("hex")}`,
          labels: labelsFor({ environmentId, projectId }, incarnation, imageDigest),
          image,
          volumeName,
          uid,
          gid,
          pidsLimit,
          network: "egress",
        });
  try {
    if (bootstrapId !== containerId) startContainer(bootstrapId);
    const result = execContainer(
      bootstrapId,
      [
        "/bin/sh",
        "-ec",
        `
        test ! -e "$1" && test ! -L "$1"
        staging=$(mktemp -d .sprout-clone.XXXXXXXX)
        trap 'rm -rf "$staging"' EXIT
        GIT_TERMINAL_PROMPT=0 git -c protocol.ext.allow=never clone --single-branch --branch "$2" -- "$3" "$staging"
        mv "$staging" "$1"
      `,
        "sh",
        checkout,
        branch,
        url,
      ],
      { ...options, timeoutMs: 45000 },
    );
    if (result.status !== 0) {
      throw new ContainerProviderError(
        "directory_unavailable",
        "容器无法检出配置的 Git 分支。请检查镜像中的 Git、远端权限及分支名称。",
      );
    }
  } finally {
    if (bootstrapId !== containerId) removeContainer(bootstrapId);
  }
}

export function provisionContainerTarget(key: TargetKey, now: Date): ContainerProvision {
  const target = targetFor(key);
  const settings = readContainerSettings(key.projectId);
  const profile = db
    .select()
    .from(projectProfile)
    .where(eq(projectProfile.projectId, key.projectId))
    .get();
  const url = gitRemoteInput.safeParse(profile?.gitRemote);
  const repository =
    profile && !profile.workDirectory && url.success
      ? {
          url: url.data,
          branch: profile.defaultBranch,
          checkout: `sprout-project-${createHash("sha256").update(url.data).update("\0").update(profile.defaultBranch).digest("hex").slice(0, 24)}`,
        }
      : undefined;
  const workDirectory = repository
    ? posix.join(repository.checkout, settings.workDirectory)
    : settings.workDirectory;
  assertBrowserVolume(settings.browserVolume);
  const image = containerImage(settings.image);
  const digest = imageDigestOf(image);
  const actual = inspectImage(image);
  if (actual !== digest) {
    throw new ContainerProviderError("conflict", "本机镜像 digest 与固定引用不一致");
  }
  const rows = latestResource(key.environmentId, key.projectId);
  const live = rows.find(
    (row) => row.state === "ready" || row.state === "retained" || row.state === "creating",
  );
  if (live && (live.state === "ready" || live.state === "retained")) {
    let ref: ContainerProviderRef;
    try {
      ref = readContainerRef(live.providerRef);
      assertRefBinding(ref, key, live.incarnation);
    } catch (error) {
      markResourceState(live, "lost", now);
      clearBoundary(key);
      throw error;
    }
    if (ref.browserVolume !== settings.browserVolume) {
      throw new ContainerProviderError(
        "conflict",
        "container browserVolume 与现有容器不一致，请先移除环境",
      );
    }
    const inspection = inspectContainer(ref.containerId);
    if (inspection) {
      assertRefIdentity(inspection, ref);
      const nextRef = { ...ref, workDirectory };
      let startAttempted = false;
      try {
        if (!inspection.State.Running) {
          startAttempted = true;
          startContainer(ref.containerId);
        }
        if (repository) prepareContainerRepository(ref, repository);
        claimBoundary(key, target.hostId, `container:${ref.containerId}`, now);
        db.update(environmentResource)
          .set({ state: "ready", providerRef: nextRef, changedAt: now })
          .where(
            and(
              eq(environmentResource.projectId, key.projectId),
              eq(environmentResource.environmentId, key.environmentId),
              eq(environmentResource.incarnation, live.incarnation),
            ),
          )
          .run();
      } catch (error) {
        if (startAttempted) {
          try {
            stopContainer(ref.containerId);
          } catch {
            // Preserve the original failure.
          }
        }
        throw error;
      }
      return {
        incarnation: live.incarnation,
        created: false,
        containerId: ref.containerId,
        volumeName: ref.volumeName,
        workDirectory,
        providerRef: nextRef,
      };
    }
    // Confirmed absence. Keep the old volume for recovery; only explicit human
    // destruction removes it. Revoke the boundary before opening the next incarnation.
    markResourceState(live, "lost", now);
    clearBoundary(key);
  } else if (live) {
    // A previous acquire never reached ready. Its boundary/resource cannot be inherited.
    markResourceState(live, "lost", now);
    clearBoundary(key);
  }

  const incarnation = (rows[0]?.incarnation ?? 0) + 1;
  const suffix = `${incarnation}-${randomBytes(4).toString("hex")}`;
  const containerName = `sprout-${key.environmentId}-${suffix}`;
  const volumeName = `sprout-vol-${key.environmentId}-${suffix}`;
  const labels = labelsFor(key, incarnation, digest);
  let containerId: string | null = null;
  try {
    createVolume(volumeName, labels);
    containerId = createContainer({
      name: containerName,
      image,
      labels,
      uid: settings.uid,
      gid: settings.gid,
      pidsLimit: settings.pidsLimit,
      network: settings.network,
      volumeName,
      browserVolume: settings.browserVolume,
    });
    // Docker copies the image's /workspace ownership when it creates the container.
    // Fix the volume owner after that copy and before the non-root workload starts.
    initializeVolumeOwnership({
      volumeName,
      image,
      uid: settings.uid,
      gid: settings.gid,
    });
    startContainer(containerId);
    const inspection = inspectContainer(containerId);
    if (!inspection || !inspection.State.Running) {
      throw new ContainerProviderError("conflict", "容器启动后未进入 running");
    }
    const ref: ContainerProviderRef = {
      kind: "container",
      projectId: key.projectId,
      environmentId: key.environmentId,
      incarnation,
      containerId,
      containerName,
      volumeName,
      image,
      imageDigest: digest,
      uid: settings.uid,
      gid: settings.gid,
      pidsLimit: settings.pidsLimit,
      network: settings.network,
      workDirectory,
      browserVolume: settings.browserVolume,
    };
    assertRefIdentity(inspection, ref);
    if (repository) prepareContainerRepository(ref, repository);
    claimBoundary(key, target.hostId, `container:${containerId}`, now);
    db.insert(environmentResource)
      .values({
        projectId: key.projectId,
        environmentId: key.environmentId,
        incarnation,
        state: "ready",
        providerRef: { ...ref },
        settingsSnapshot: {
          kind: "container",
          container: {
            uid: settings.uid,
            gid: settings.gid,
            pidsLimit: settings.pidsLimit,
            network: settings.network,
            workDirectory: settings.workDirectory,
            browserVolume: settings.browserVolume,
          },
        },
        profileRevision: profile?.environmentRevision ?? 1,
        createdAt: now,
        changedAt: now,
      })
      .run();
    return { incarnation, created: true, containerId, volumeName, workDirectory, providerRef: ref };
  } catch (error) {
    if (containerId !== null) {
      try {
        removeContainer(containerId);
      } catch {
        // Preserve the original failure.
      }
    }
    try {
      removeVolume(volumeName);
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

export function containerHealth(projectId: string, environmentId: string): EnvironmentHealth {
  const env = db
    .select()
    .from(environment)
    .where(and(eq(environment.projectId, projectId), eq(environment.id, environmentId)))
    .get();
  if (!env || env.kind !== "container") {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "missing",
      detail: "容器环境不存在",
    };
  }
  if (env.hostScope !== "local") {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "unreachable",
      detail: "container provider 目前只支持本机 Docker",
    };
  }
  const resource = liveResource(environmentId, projectId);
  if (!resource) {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "missing",
      detail: null,
    };
  }
  if (resource.state === "creating") {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "stopped",
      detail: null,
    };
  }
  let ref: ContainerProviderRef;
  try {
    ref = readContainerRef(resource.providerRef);
    if (ref.environmentId !== environmentId) {
      throw new ContainerProviderError("conflict", "provider ref 指向另一个 environment");
    }
  } catch {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "ambiguous",
      detail: "provider ref 无效",
    };
  }
  let inspection: ContainerInspection | null;
  try {
    inspection = inspectContainer(ref.containerId);
  } catch (error) {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "unreachable",
      detail: error instanceof ContainerProviderError ? error.message : "Docker 不可达",
    };
  }
  if (!inspection) {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "missing",
      detail: "容器已不存在",
    };
  }
  try {
    assertRefIdentity(inspection, ref);
  } catch {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "ambiguous",
      detail: "容器身份不匹配",
    };
  }
  if (!inspection.State.Running) {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "stopped",
      detail: null,
    };
  }
  const boundary = db
    .select()
    .from(environmentBoundary)
    .where(
      and(
        eq(environmentBoundary.projectId, projectId),
        eq(environmentBoundary.environmentId, environmentId),
      ),
    )
    .get();
  if (!boundary || boundary.boundaryKey !== `container:${ref.containerId}`) {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "missing",
      detail: "容器未被认领",
    };
  }
  const lease = db
    .select()
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, projectId),
        eq(environmentLease.environmentId, environmentId),
      ),
    )
    .get();
  if (lease && lease.state !== "free" && lease.incarnation !== resource.incarnation) {
    return {
      environmentId: environmentId as EnvironmentHealth["environmentId"],
      state: "missing",
      detail: "held lease 指向另一个 incarnation",
    };
  }
  return {
    environmentId: environmentId as EnvironmentHealth["environmentId"],
    state: "ready",
    detail: null,
  };
}

/** Fail-closed execution gate: health, current incarnation, and provider ref must agree. */
export function readyContainerTarget(key: TargetKey): {
  containerId: string;
  incarnation: number;
  workDirectory: string;
} {
  const health = containerHealth(key.projectId, key.environmentId);
  if (health.state !== "ready") {
    throw new ContainerProviderError(
      health.state === "unreachable" ? "machine_unavailable" : "directory_unavailable",
      health.detail ?? health.state,
    );
  }
  const lease = db
    .select()
    .from(environmentLease)
    .where(
      and(
        eq(environmentLease.projectId, key.projectId),
        eq(environmentLease.environmentId, key.environmentId),
      ),
    )
    .get();
  if (!lease) throw new ContainerProviderError("directory_unavailable", "租约不存在");
  const resource = liveResource(key.environmentId, key.projectId);
  if (!resource || resource.incarnation !== lease.incarnation) {
    throw new ContainerProviderError(
      "directory_unavailable",
      "lease 的 incarnation 没有对应 resource",
    );
  }
  const ref = readContainerRef(resource.providerRef);
  assertRefBinding(ref, key, resource.incarnation);
  return {
    containerId: ref.containerId,
    incarnation: resource.incarnation,
    workDirectory: ref.workDirectory,
  };
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return { text: value, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] ?? 0) >= 0x80 && (buffer[end] ?? 0) < 0xc0) end -= 1;
  return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}

function workdirFor(workDirectory: string, path?: string): string {
  if (path === undefined) return containerWorkdir(workDirectory);
  return containerWorkdir(containerRelativePath(path));
}

function browserUnavailable(
  reason: Extract<ContainerBrowserCapability, { state: "unavailable" }>["reason"],
  message: string,
): ContainerBrowserCapability {
  return { state: "unavailable", reason, message: message.slice(0, 500) };
}

function containerArch(containerId: string): string | null {
  const result = execContainer(containerId, ["/bin/sh", "-c", "uname -m"], {
    workdir: "/workspace",
  });
  if (result.status !== 0) return null;
  const machine = result.stdout.trim();
  if (machine === "x86_64" || machine === "amd64") return "x64";
  if (machine === "aarch64" || machine === "arm64") return "arm64";
  return machine;
}

export function containerBrowserCapability(
  projectId: string,
  environmentId: string,
): ContainerBrowserCapability {
  const health = containerHealth(projectId, environmentId);
  if (health.state !== "ready") {
    return browserUnavailable(
      "start_failed",
      health.detail ?? "The container environment is not ready for BrowserHost.",
    );
  }
  const project = db
    .select({ projectId: projectEnvironment.projectId })
    .from(projectEnvironment)
    .where(
      and(
        eq(projectEnvironment.projectId, projectId),
        eq(projectEnvironment.environmentId, environmentId),
      ),
    )
    .get();
  const resource = liveResource(environmentId, projectId);
  if (!project || !resource) {
    return browserUnavailable("start_failed", "The container environment resource is missing.");
  }
  let ref: ContainerProviderRef;
  try {
    ref = readContainerRef(resource.providerRef);
    assertRefBinding(ref, { projectId: project.projectId, environmentId }, resource.incarnation);
  } catch (error) {
    return browserUnavailable(
      "start_failed",
      error instanceof Error ? error.message : "The container provider reference is invalid.",
    );
  }
  try {
    inspectImage(ref.image);
  } catch (error) {
    return browserUnavailable(
      "not_installed",
      `The container image is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (ref.browserVolume) {
    const problem = browserVolumeProblem(ref.browserVolume);
    if (problem) return browserUnavailable(problem.reason, problem.message);
  }
  let arch: string | null;
  try {
    arch = containerArch(ref.containerId);
  } catch (error) {
    return browserUnavailable(
      "start_failed",
      `Could not inspect the container platform: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (arch === null) {
    return browserUnavailable("start_failed", "Could not inspect the container platform.");
  }
  if (arch !== "x64" && arch !== "arm64") {
    return browserUnavailable("unsupported_arch", `Containers on ${arch} cannot run BrowserHost.`);
  }
  const metadataPath = `${CONTAINER_BROWSER_ROOT}/metadata.json`;
  let metadataRead;
  try {
    metadataRead = execContainer(
      ref.containerId,
      [
        "/bin/sh",
        "-c",
        'p="$1"; if [ ! -f "$p" ]; then exit 3; fi; if [ ! -r "$p" ]; then exit 4; fi; cat "$p"',
        "sh",
        metadataPath,
      ],
      { workdir: "/workspace" },
    );
  } catch (error) {
    return browserUnavailable(
      "start_failed",
      `Could not inspect BrowserHost metadata: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (metadataRead.status === 3) {
    return browserUnavailable(
      "not_installed",
      `The container image or browser volume does not provide ${metadataPath}.`,
    );
  }
  if (metadataRead.status === 4) {
    return browserUnavailable(
      "start_failed",
      `${metadataPath} is not readable by the container user; check browser volume ownership and permissions.`,
    );
  }
  if (metadataRead.status !== 0) {
    return browserUnavailable(
      "start_failed",
      `Could not read ${metadataPath}: ${metadataRead.stderr.slice(0, 200)}`,
    );
  }
  let parsedMetadata: unknown;
  try {
    parsedMetadata = JSON.parse(metadataRead.stdout);
  } catch {
    return browserUnavailable("protocol_mismatch", "BrowserHost metadata is not valid JSON.");
  }
  const metadata = containerBrowserMetadataSchema.safeParse(parsedMetadata);
  if (!metadata.success) {
    return browserUnavailable(
      "protocol_mismatch",
      "BrowserHost metadata does not match the layout contract.",
    );
  }
  if (metadata.data.protocolVersion !== BROWSER_HOST_PROTOCOL_VERSION) {
    return browserUnavailable(
      "protocol_mismatch",
      `BrowserHost metadata speaks protocol ${metadata.data.protocolVersion}, expected ${BROWSER_HOST_PROTOCOL_VERSION}.`,
    );
  }
  if (metadata.data.platform !== "linux") {
    return browserUnavailable(
      "unsupported_platform",
      `BrowserHost metadata platform ${metadata.data.platform} cannot run in a Linux container.`,
    );
  }
  if (metadata.data.arch !== arch) {
    return browserUnavailable(
      "unsupported_arch",
      `BrowserHost metadata arch ${metadata.data.arch} does not match container arch ${arch}.`,
    );
  }
  if (metadata.data.hostVersion !== APP_VERSION) {
    return browserUnavailable(
      "version_mismatch",
      `BrowserHost version ${metadata.data.hostVersion} does not match server ${APP_VERSION}.`,
    );
  }
  if (metadata.data.browserVersion !== BROWSER_VERSION) {
    return browserUnavailable(
      "version_mismatch",
      `BrowserHost browser ${metadata.data.browserVersion} does not match pinned ${BROWSER_VERSION}.`,
    );
  }
  const nodePath = posix.join(CONTAINER_BROWSER_ROOT, metadata.data.paths.node);
  const entryPath = posix.join(CONTAINER_BROWSER_ROOT, metadata.data.paths.entry);
  const executablePath = posix.join(CONTAINER_BROWSER_ROOT, metadata.data.paths.executable);
  let permissions;
  try {
    permissions = execContainer(
      ref.containerId,
      [
        "/bin/sh",
        "-c",
        'while [ "$#" -gt 0 ]; do kind="$1"; path="$2"; shift 2; if [ ! -e "$path" ]; then printf "%s\\tmissing\\n" "$kind"; elif [ "$kind" = "entry" ]; then if [ -r "$path" ]; then printf "%s\\tok\\n" "$kind"; else printf "%s\\tunreadable\\n" "$kind"; fi; else if [ -x "$path" ]; then printf "%s\\tok\\n" "$kind"; else printf "%s\\tnot_executable\\n" "$kind"; fi; fi; done',
        "sh",
        "node",
        nodePath,
        "entry",
        entryPath,
        "executable",
        executablePath,
      ],
      { workdir: "/workspace" },
    );
  } catch (error) {
    return browserUnavailable(
      "start_failed",
      `Could not inspect BrowserHost files: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (permissions.status !== 0) {
    return browserUnavailable(
      "start_failed",
      `Could not inspect BrowserHost files: ${permissions.stderr.slice(0, 200)}`,
    );
  }
  const checks = new Map<string, string>();
  for (const line of permissions.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    checks.set(line.slice(0, tab), line.slice(tab + 1).trim());
  }
  for (const [kind, path] of [
    ["node", nodePath],
    ["entry", entryPath],
    ["executable", executablePath],
  ] as const) {
    const status = checks.get(kind);
    if (status === "missing") {
      return browserUnavailable("not_installed", `BrowserHost ${kind} is missing at ${path}.`);
    }
    if (status !== "ok") {
      return browserUnavailable(
        "start_failed",
        `BrowserHost ${kind} at ${path} is not accessible (${status ?? "unknown"}).`,
      );
    }
  }
  const dependency = execContainer(
    ref.containerId,
    [
      nodePath,
      "-e",
      'const {createRequire}=require("node:module"); createRequire(process.argv[1]+"/").resolve("playwright-core");',
      CONTAINER_BROWSER_ROOT,
    ],
    { workdir: "/workspace" },
  );
  if (dependency.status !== 0) {
    return browserUnavailable(
      "not_installed",
      `BrowserHost playwright-core dependency is missing or unreadable under ${CONTAINER_BROWSER_ROOT}.`,
    );
  }
  return {
    state: "ready",
    containerId: ref.containerId,
    runtimeRoot: containerBrowserRuntimeRoot(environmentId),
    nodePath,
    entryPath,
    executablePath,
    hostVersion: metadata.data.hostVersion,
    browserVersion: metadata.data.browserVersion,
    platform: "linux",
    arch,
  };
}

/** Container id for cancellation/drain plumbing; never falls back to the host. */
export function containerIdForExecution(key: TargetKey): string | null {
  const resource = liveResource(key.environmentId, key.projectId);
  if (!resource) return null;
  try {
    const ref = readContainerRef(resource.providerRef);
    assertRefBinding(ref, key, resource.incarnation);
    return ref.containerId;
  } catch {
    return null;
  }
}

export function containerReadFile(
  containerId: string,
  workDirectory: string,
  path: string,
  maxBytes: number,
): { content: string; truncated: boolean } {
  const relative = containerRelativePath(path);
  const limit = Math.min(maxBytes + 1, FILE_CONTENT_LIMIT + 1);
  const result = execContainer(
    containerId,
    ["/bin/sh", "-c", 'p="./$2"; exec head -c "$1" "$p"', "sh", String(limit), relative],
    { workdir: workdirFor(workDirectory), maxBuffer: limit + 4096 },
  );
  if (result.status !== 0) {
    throw new ContainerProviderError("directory_unavailable", result.stderr.slice(0, 500));
  }
  const bytes = Buffer.from(result.stdout, "utf8");
  if (bytes.byteLength <= maxBytes) return { content: result.stdout, truncated: false };
  const truncated = truncateUtf8(result.stdout, maxBytes);
  return { content: truncated.text, truncated: true };
}

export function containerWriteFile(
  containerId: string,
  workDirectory: string,
  path: string,
  content: string,
  mode: "overwrite" | "append",
): number {
  const relative = containerRelativePath(path);
  const bytes = Buffer.byteLength(content);
  if (bytes > FILE_CONTENT_LIMIT) {
    throw new ContainerProviderError("directory_unavailable", "写入内容超过限制");
  }
  const redirect = mode === "append" ? ">>" : ">";
  const result = execContainer(
    containerId,
    [
      "/bin/sh",
      "-c",
      `p="./$1"; d=$(dirname "$p"); mkdir -p "$d" && cat ${redirect} "$p"`,
      "sh",
      relative,
    ],
    { workdir: workdirFor(workDirectory), stdin: content },
  );
  if (result.status !== 0) {
    throw new ContainerProviderError("directory_unavailable", result.stderr.slice(0, 500));
  }
  return bytes;
}

export function containerProcessList(
  containerId: string,
  limit: number,
): { items: Array<{ pid: number; command: string }>; truncated: boolean } {
  const result = execContainer(
    containerId,
    [
      "/bin/sh",
      "-c",
      'for d in /proc/[0-9]*; do pid=${d#/proc/}; cmd=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null); [ -n "$cmd" ] && printf "%s\\t%s\\n" "$pid" "$cmd"; done',
    ],
    { workdir: "/workspace", maxBuffer: 4 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new ContainerProviderError("machine_unavailable", result.stderr.slice(0, 500));
  }
  const seen = new Set<number>();
  const items: Array<{ pid: number; command: string }> = [];
  for (const line of result.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const pid = Number(line.slice(0, tab));
    const command = line.slice(tab + 1).trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    if (command.includes("/proc/[0-9]*")) continue;
    seen.add(pid);
    items.push({ pid, command: truncateUtf8(command, COMMAND_LIMIT).text });
  }
  items.sort((left, right) => left.pid - right.pid);
  const truncated = items.length > Math.min(limit, PROCESS_LIST_LIMIT);
  return { items: items.slice(0, Math.min(limit, PROCESS_LIST_LIMIT)), truncated };
}

export function containerSignalProcess(
  containerId: string,
  pid: number,
  signal: "TERM" | "INT" | "KILL",
): void {
  if (pid === 1) {
    throw new ContainerProviderError("conflict", "不能向容器 init 发送信号");
  }
  const result = execContainer(
    containerId,
    ["/bin/sh", "-c", 'kill -s "$1" "$2"', "sh", signal, String(pid)],
    { workdir: "/workspace" },
  );
  if (result.status !== 0) {
    throw new ContainerProviderError("directory_unavailable", "容器进程不存在或信号投递失败");
  }
}

/** The pid that the in-container supervisor wrote for this execution. */
export function containerExecutionPid(containerId: string, executionId: string): number | null {
  const result = execContainer(
    containerId,
    ["/bin/sh", "-c", 'cat "$1" 2>/dev/null', "sh", `.sprout/exec/${executionId}.pid`],
    { workdir: "/workspace" },
  );
  if (result.status !== 0) return null;
  const pid = Number(result.stdout.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function terminalFailure(
  operation: RemoteOperation,
  now: Date,
  failureReason: FailureReason,
): {
  state: "failed";
  failureReason: FailureReason;
  terminalAt: Date;
  resultJson: RemoteResultPayload;
} {
  return {
    state: "failed",
    failureReason,
    terminalAt: now,
    resultJson: { kind: operation.kind, failureReason },
  };
}

function failNonterminalRows(key: TargetKey, now: Date): void {
  const rows = db
    .select()
    .from(localExecution)
    .where(
      and(
        eq(localExecution.projectId, key.projectId),
        eq(localExecution.environmentId, key.environmentId),
        isNull(localExecution.terminalAt),
      ),
    )
    .all();
  for (const row of rows) {
    db.update(localExecution)
      .set(terminalFailure(row.operationJson, now, "cancelled"))
      .where(and(eq(localExecution.id, row.id), isNull(localExecution.terminalAt)))
      .run();
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function containerProcessAlive(containerId: string, pid: number): boolean {
  try {
    const result = execContainer(
      containerId,
      ["/bin/sh", "-c", 'kill -0 "$1" 2>/dev/null', "sh", String(pid)],
      { workdir: "/workspace" },
    );
    return result.status === 0;
  } catch (error) {
    if (error instanceof ContainerProviderError && error.code === "machine_unavailable")
      throw error;
    return false;
  }
}

function waitForContainerPidsGone(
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
    sleepSync(Math.min(100, Math.max(1, deadline - now())));
  }
  return alive;
}

/**
 * Drains admitted executions before releasing. If the container is confirmed absent there
 * are no live processes; any ambiguous inspection keeps the lease in fencing.
 */
export function drainContainerTarget(key: TargetKey, now: Date): void {
  const rows = db
    .select()
    .from(localExecution)
    .where(
      and(
        eq(localExecution.projectId, key.projectId),
        eq(localExecution.environmentId, key.environmentId),
        isNull(localExecution.terminalAt),
      ),
    )
    .orderBy(localExecution.createdAt)
    .all();
  if (rows.length === 0) return;
  const resource = liveResource(key.environmentId, key.projectId);
  let containerId: string | null = null;
  if (resource) {
    try {
      const ref = readContainerRef(resource.providerRef);
      assertRefBinding(ref, key, resource.incarnation);
      containerId = ref.containerId;
    } catch {
      throw new ContainerProviderError("conflict", "container resource 无法识别，拒绝释放");
    }
  }
  if (containerId === null) {
    failNonterminalRows(key, now);
    return;
  }
  let inspection: ContainerInspection | null;
  try {
    inspection = inspectContainer(containerId);
  } catch (error) {
    throw error instanceof ContainerProviderError
      ? error
      : new ContainerProviderError("machine_unavailable", "Docker 不可达");
  }
  if (!inspection) {
    failNonterminalRows(key, now);
    return;
  }
  const pending: Array<{ id: string; operation: RemoteOperation; pid: number }> = [];
  for (const row of rows) {
    if (row.state === "queued") {
      db.update(localExecution)
        .set(terminalFailure(row.operationJson, now, "cancelled"))
        .where(and(eq(localExecution.id, row.id), isNull(localExecution.terminalAt)))
        .run();
      continue;
    }
    db.update(localExecution)
      .set({ state: "draining" })
      .where(and(eq(localExecution.id, row.id), isNull(localExecution.terminalAt)))
      .run();
    const pid = containerExecutionPid(containerId, row.id);
    if (pid === null) {
      throw new ContainerProviderError("conflict", "无法证明容器内进程已停止，拒绝释放");
    }
    pending.push({ id: row.id, operation: row.operationJson, pid });
  }
  if (pending.length === 0) return;
  for (const entry of pending) {
    try {
      containerSignalProcess(containerId, entry.pid, "TERM");
    } catch (error) {
      if (!(error instanceof ContainerProviderError && error.code === "directory_unavailable")) {
        throw error;
      }
    }
  }
  let alive = waitForContainerPidsGone(
    containerId,
    pending.map((entry) => entry.pid),
    2000,
  );
  if (alive.length > 0) {
    for (const entry of pending) {
      if (!alive.includes(entry.pid)) continue;
      try {
        containerSignalProcess(containerId, entry.pid, "KILL");
      } catch (error) {
        if (!(error instanceof ContainerProviderError && error.code === "directory_unavailable")) {
          throw error;
        }
      }
    }
    alive = waitForContainerPidsGone(containerId, alive, 3000);
  }
  if (alive.length > 0) {
    throw new ContainerProviderError("conflict", "容器内执行仍有进程存活，拒绝释放");
  }
  for (const entry of pending) {
    db.update(localExecution)
      .set(terminalFailure(entry.operation, now, "cancelled"))
      .where(and(eq(localExecution.id, entry.id), isNull(localExecution.terminalAt)))
      .run();
  }
}

function removeVolumeIfOwnedBy(ref: ContainerProviderRef): void {
  const labels = inspectVolumeLabels(ref.volumeName);
  if (!labels) return;
  const expected = labelsFor(
    { projectId: ref.projectId, environmentId: ref.environmentId },
    ref.incarnation,
    ref.imageDigest,
  );
  for (const [name, value] of Object.entries(expected)) {
    if (labels[name] !== value) return;
  }
  removeVolume(ref.volumeName);
}

/** Removes artifacts created by a failed acquire: only that new container and its volume. */
export function discardProvisionedContainerArtifacts(ref: ContainerProviderRef): void {
  const inspection = inspectContainer(ref.containerId);
  if (inspection) {
    assertRefIdentity(inspection, ref);
    stopContainer(ref.containerId);
    removeContainer(ref.containerId);
  }
  removeVolumeIfOwnedBy(ref);
}

/** Restores a reopened retained container to stopped after a failed acquire. */
export function restoreRetainedContainer(ref: ContainerProviderRef): void {
  let inspection: ContainerInspection | null;
  try {
    inspection = inspectContainer(ref.containerId);
  } catch {
    return;
  }
  if (!inspection) return;
  assertRefIdentity(inspection, ref);
  if (inspection.State.Running) stopContainer(ref.containerId);
}

/**
 * 租约释放永远停止容器并保留其独占 volume：数据留下，下次同一句柄 acquire 会重新启动。
 * 只有人类显式销毁（destroyContainerTarget）才删除容器与 volume。
 */
export function releaseContainerTarget(key: TargetKey, now: Date): void {
  const resource = liveResource(key.environmentId, key.projectId);
  if (!resource) return;
  let ref: ContainerProviderRef;
  try {
    ref = readContainerRef(resource.providerRef);
    assertRefBinding(ref, key, resource.incarnation);
  } catch {
    throw new ContainerProviderError("conflict", "container resource 无法识别，拒绝释放");
  }
  const inspection = inspectContainer(ref.containerId);
  if (!inspection) {
    disposeContainerBrowserHostSync(key.environmentId);
    clearBoundary(key);
    markResourceState(resource, "lost", now);
    return;
  }
  assertRefIdentity(inspection, ref);
  const retention = snapshotContainerRetention(ref, now);
  stopContainerBrowserHostSync(key.environmentId, ref.containerId);
  stopContainer(ref.containerId);
  const providerRef = retention ? { ...resource.providerRef, retention } : resource.providerRef;
  db.update(environmentResource)
    .set({ state: "retained", providerRef, changedAt: now })
    .where(
      and(
        eq(environmentResource.projectId, resource.projectId),
        eq(environmentResource.environmentId, resource.environmentId),
        eq(environmentResource.incarnation, resource.incarnation),
      ),
    )
    .run();
}

function snapshotContainerRetention(
  ref: ContainerProviderRef,
  now: Date,
): { clean: boolean; head: string | null; checkedAt: string } | null {
  const options = { workdir: workdirFor(ref.workDirectory) };
  try {
    const status = execContainer(
      ref.containerId,
      ["git", "status", "--porcelain=v1", "--untracked-files=all"],
      options,
    );
    if (status.status !== 0) return null;
    const dirty = status.stdout.trim().length > 0;
    const head = execContainer(ref.containerId, ["git", "rev-parse", "HEAD"], options);
    const headSha = head.status === 0 ? head.stdout.trim() : "";
    if (!headSha) return { clean: false, head: null, checkedAt: now.toISOString() };
    const contains = execContainer(
      ref.containerId,
      ["git", "branch", "-r", "--contains", headSha],
      options,
    );
    const merged = contains.status === 0 && contains.stdout.trim().length > 0;
    return { clean: !dirty && merged, head: headSha, checkedAt: now.toISOString() };
  } catch {
    return null;
  }
}

/** 显式销毁：停止并删除容器与其独占 volume，下一次 acquire 从新 volume 开始。 */
export function destroyContainerTarget(key: TargetKey, now: Date): void {
  const resources = latestResource(key.environmentId, key.projectId).filter(
    (row) => row.state !== "destroyed",
  );
  if (resources.length === 0) return;
  const refs: Array<{ resource: Resource; ref: ContainerProviderRef }> = [];
  for (const resource of resources) {
    let ref: ContainerProviderRef;
    try {
      ref = readContainerRef(resource.providerRef);
      assertRefBinding(ref, key, resource.incarnation);
    } catch {
      throw new ContainerProviderError("conflict", "container resource 无法识别，拒绝销毁");
    }
    refs.push({ resource, ref });
  }
  for (const { ref } of refs) {
    const inspection = inspectContainer(ref.containerId);
    if (inspection) {
      assertRefIdentity(inspection, ref);
      if (inspection.State.Running)
        stopContainerBrowserHostSync(key.environmentId, ref.containerId);
      else disposeContainerBrowserHostSync(key.environmentId);
      stopContainer(ref.containerId);
      removeContainer(ref.containerId);
    } else {
      disposeContainerBrowserHostSync(key.environmentId);
    }
    try {
      removeVolumeIfOwnedBy(ref);
    } catch (error) {
      if (!(error instanceof ContainerProviderError && error.code === "directory_unavailable")) {
        throw error;
      }
    }
  }
  clearBoundary(key);
  for (const { resource } of refs) markResourceState(resource, "destroyed", now);
}
