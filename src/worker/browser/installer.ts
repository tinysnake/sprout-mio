import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostInstallManifestSchema,
  type BrowserHostCapabilityReason,
  type BrowserHostInstallManifest,
} from "../../contracts/browser-host";
import { readZipEntries } from "../../lib/zip-archive";
import {
  browserArchiveKey,
  browserExecutableName,
  workerBrowserPaths,
  workerBrowserTarget,
  workerBrowserFailureSchema,
  type WorkerBrowserArch,
  type WorkerBrowserMetadata,
  type WorkerBrowserPlatform,
  workerBrowserMetadataSchema,
} from "./paths";
import { installLockActive, probeBrowserHost, readInstalledMetadata } from "./status";

const ZIP_LIMITS = {
  maxArchiveBytes: 200 * 1024 * 1024,
  maxEntries: 5000,
  maxUncompressedBytes: 600 * 1024 * 1024,
  maxEntryBytes: 400 * 1024 * 1024,
  maxPathLength: 500,
};

export class BrowserInstallError extends Error {
  readonly reason: BrowserHostCapabilityReason;
  override readonly cause: unknown;
  constructor(reason: BrowserHostCapabilityReason, detail: string, cause?: unknown) {
    super(`Sprout could not install BrowserHost: ${detail}`);
    this.name = "BrowserInstallError";
    this.reason = reason;
    this.cause = cause;
  }
}

export async function loadBrowserManifest(
  source: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserHostInstallManifest> {
  let raw: string;
  try {
    if (/^https?:\/\//.test(source)) {
      const response = await fetchImpl(source, {
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      raw = await response.text();
    } else {
      raw = await readFile(resolve(source), "utf8");
    }
  } catch (cause) {
    throw new BrowserInstallError(
      "install_failed",
      `Could not load the install manifest from ${source}.`,
      cause,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw new BrowserInstallError(
      "install_failed",
      "The install manifest is not valid JSON.",
      cause,
    );
  }
  const parsed = browserHostInstallManifestSchema.safeParse(value);
  if (!parsed.success) {
    throw new BrowserInstallError(
      "install_failed",
      `The install manifest is invalid: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  return parsed.data;
}

async function writeFailure(
  paths: ReturnType<typeof workerBrowserPaths>,
  reason: BrowserHostCapabilityReason,
  message: string,
  now: () => number,
): Promise<void> {
  const failureReason = [
    "install_failed",
    "checksum_mismatch",
    "protocol_mismatch",
    "version_mismatch",
    "unsupported_platform",
    "unsupported_arch",
  ].includes(reason)
    ? (reason as
        | "install_failed"
        | "checksum_mismatch"
        | "protocol_mismatch"
        | "version_mismatch"
        | "unsupported_platform"
        | "unsupported_arch")
    : "install_failed";
  const temp = join(paths.root, `.status-${randomUUID()}`);
  await writeFile(
    temp,
    JSON.stringify(
      workerBrowserFailureSchema.parse({
        version: 1,
        state: "failed",
        reason: failureReason,
        message: message.slice(0, 500),
        at: new Date(now()).toISOString(),
      }),
    ),
    { mode: 0o600 },
  );
  await rename(temp, paths.statusFile);
}

async function acquireLock(
  paths: ReturnType<typeof workerBrowserPaths>,
  now: () => number,
  isProcessAlive?: (pid: number) => boolean,
): Promise<void> {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(paths.installLock, { mode: 0o700 });
      await writeFile(
        join(paths.installLock, "owner.json"),
        JSON.stringify({ pid: process.pid, at: now() }),
        { mode: 0o600 },
      );
      return;
    } catch (cause) {
      if (!(cause && typeof cause === "object" && "code" in cause && cause.code === "EEXIST"))
        throw cause;
      const active = await installLockActive(paths, {
        ...(isProcessAlive ? { isProcessAlive } : {}),
        now,
      });
      if (active)
        throw new BrowserInstallError("install_in_progress", "Another install is running.");
      await rm(paths.installLock, { recursive: true, force: true });
    }
  }
  throw new BrowserInstallError("install_in_progress", "Another install is running.");
}

async function downloadArtifact(
  url: string,
  destination: string,
  sha256: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  } catch (cause) {
    throw new BrowserInstallError("install_failed", `Download failed: ${url}.`, cause);
  }
  if (!response.ok || response.body === null)
    throw new BrowserInstallError(
      "install_failed",
      `The download failed with HTTP ${response.status}.`,
    );
  const hash = createHash("sha256");
  const handle = await open(destination, "wx", 0o600);
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const bytes = Buffer.from(chunk);
      hash.update(bytes);
      await handle.write(bytes);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  const actual = hash.digest("hex");
  if (actual !== sha256)
    throw new BrowserInstallError(
      "checksum_mismatch",
      `The download did not match its SHA-256 (${actual} != ${sha256}). Nothing was installed.`,
    );
}

const HOST_ZIP_LIMITS = {
  maxArchiveBytes: 32 * 1024 * 1024,
  maxEntries: 500,
  maxUncompressedBytes: 64 * 1024 * 1024,
  maxEntryBytes: 8 * 1024 * 1024,
  maxPathLength: 500,
};

async function extractHostArchive(archivePath: string, destination: string): Promise<void> {
  let entries;
  try {
    entries = readZipEntries(await readFile(archivePath), HOST_ZIP_LIMITS);
  } catch (cause) {
    throw new BrowserInstallError(
      "install_failed",
      "The BrowserHost archive is invalid or unsafe.",
      cause,
    );
  }
  const seen = new Set<string>();
  let foundMain = false;
  for (const entry of entries) {
    if (
      entry.path !== "main.js" &&
      entry.path !== "node_modules/playwright-core/" &&
      !entry.path.startsWith("node_modules/playwright-core/")
    )
      throw new BrowserInstallError(
        "install_failed",
        "The BrowserHost archive contains an unexpected entry.",
      );
    if (seen.has(entry.path))
      throw new BrowserInstallError(
        "install_failed",
        "The BrowserHost archive contains duplicate entries.",
      );
    seen.add(entry.path);
    const target = resolve(destination, entry.path.replace(/\/$/, ""));
    if (target !== destination && !target.startsWith(`${destination}${sep}`))
      throw new BrowserInstallError(
        "install_failed",
        "The BrowserHost archive contains an unsafe path.",
      );
    if (entry.isDirectory) {
      await mkdir(target, { recursive: true });
      continue;
    }
    if (entry.path === "main.js") {
      if (entry.data.length === 0)
        throw new BrowserInstallError("install_failed", "The BrowserHost package is empty.");
      foundMain = true;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, entry.data, { flag: "wx" });
  }
  if (!foundMain)
    throw new BrowserInstallError(
      "install_failed",
      "The BrowserHost archive does not contain main.js.",
    );
  for (const required of [
    "node_modules/playwright-core/package.json",
    "node_modules/playwright-core/index.js",
  ])
    if (!seen.has(required))
      throw new BrowserInstallError(
        "install_failed",
        `The BrowserHost archive is missing ${required}.`,
      );
  await chmod(destination, 0o700);
}

async function extractBrowserArchive(
  archivePath: string,
  destination: string,
  platform: WorkerBrowserPlatform,
  arch: WorkerBrowserArch,
): Promise<void> {
  const archiveKey = browserArchiveKey(platform, arch);
  let entries;
  try {
    if (archiveKey === null) throw new Error("unsupported archive target");
    entries = readZipEntries(await readFile(archivePath), ZIP_LIMITS);
  } catch (cause) {
    throw new BrowserInstallError(
      "install_failed",
      "The browser archive is invalid or unsafe.",
      cause,
    );
  }
  const root = `chrome-headless-shell-${archiveKey}/`;
  const executableName = browserExecutableName(platform);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  let foundExecutable = false;
  for (const entry of entries) {
    if (!entry.path.startsWith(root))
      throw new BrowserInstallError(
        "install_failed",
        "The browser archive contains an unexpected entry.",
      );
    const relative = entry.path.slice(root.length).replace(/\/$/, "");
    if (relative.length === 0) {
      if (!entry.isDirectory)
        throw new BrowserInstallError(
          "install_failed",
          "The browser archive contains an unexpected entry.",
        );
      continue;
    }
    const target = resolve(destination, relative);
    if (!target.startsWith(`${destination}${sep}`))
      throw new BrowserInstallError(
        "install_failed",
        "The browser archive contains an unsafe path.",
      );
    if (entry.isDirectory) {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, entry.data, { flag: "wx" });
    if (platform !== "win32") await chmod(target, 0o755);
    if (relative === executableName) foundExecutable = true;
  }
  if (!foundExecutable)
    throw new BrowserInstallError(
      "install_failed",
      "The browser archive does not contain chrome-headless-shell.",
    );
}

async function existingInstallMatches(
  stateDir: string,
  manifest: BrowserHostInstallManifest,
  platform: WorkerBrowserPlatform,
  arch: WorkerBrowserArch,
): Promise<WorkerBrowserMetadata | null> {
  const paths = workerBrowserPaths(stateDir);
  const installed = await readInstalledMetadata(paths);
  const browser = manifest.browsers.find(
    (candidate) => candidate.platform === platform && candidate.arch === arch,
  );
  if (!installed || !browser) return null;
  if (
    installed.protocolVersion !== manifest.protocolVersion ||
    installed.hostPackage.version !== manifest.hostPackage.version ||
    installed.hostPackage.sha256 !== manifest.hostPackage.sha256 ||
    installed.browser.platform !== browser.platform ||
    installed.browser.arch !== browser.arch ||
    installed.browser.version !== browser.version ||
    installed.browser.sha256 !== browser.sha256
  )
    return null;
  try {
    const host = await stat(paths.hostEntry(installed.hostPackage.version));
    const executable = await stat(
      paths.browserExecutable(
        installed.browser.platform,
        installed.browser.arch,
        installed.browser.version,
      ),
    );
    if (
      host.isFile() &&
      executable.isFile() &&
      (platform === "win32" || (executable.mode & 0o111) !== 0)
    )
      return installed;
  } catch {}
  return null;
}

async function placeVersionDir(
  staged: string,
  target: string,
  reasonForExisting: BrowserHostCapabilityReason,
): Promise<boolean> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await lstat(target);
    throw new BrowserInstallError(
      reasonForExisting,
      `Version directory already exists with different content: ${target}`,
    );
  } catch (error) {
    if (error instanceof BrowserInstallError) throw error;
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT"))
      throw error;
  }
  await rename(staged, target);
  return true;
}

async function cleanupOldVersions(
  paths: ReturnType<typeof workerBrowserPaths>,
  metadata: WorkerBrowserMetadata,
): Promise<void> {
  for (const directory of await readdir(paths.hostTools).catch(() => [] as string[])) {
    if (directory === metadata.hostPackage.version || directory.startsWith(".")) continue;
    await rm(join(paths.hostTools, directory), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
  const platformKey = `${metadata.browser.platform}-${metadata.browser.arch}`;
  for (const directory of await readdir(paths.browserTools).catch(() => [] as string[])) {
    if (directory !== platformKey) {
      await rm(join(paths.browserTools, directory), { recursive: true, force: true }).catch(
        () => undefined,
      );
      continue;
    }
    for (const version of await readdir(join(paths.browserTools, directory)).catch(
      () => [] as string[],
    )) {
      if (version === metadata.browser.version) continue;
      await rm(join(paths.browserTools, directory, version), {
        recursive: true,
        force: true,
      }).catch(() => undefined);
    }
  }
}

export interface InstallBrowserHostOptions {
  readonly stateDir: string;
  readonly manifest: BrowserHostInstallManifest;
  readonly platform?: WorkerBrowserPlatform;
  readonly arch?: WorkerBrowserArch;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly sandboxBlocked?: () => boolean;
  readonly missingLibraries?: (executable: string) => Promise<ReadonlyArray<string>>;
}

export async function installBrowserHost(
  options: InstallBrowserHostOptions,
): Promise<WorkerBrowserMetadata> {
  const platform = options.platform ?? workerBrowserTarget().platform;
  const arch = options.arch ?? workerBrowserTarget().arch;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const paths = workerBrowserPaths(options.stateDir);
  const manifest = browserHostInstallManifestSchema.parse(options.manifest);
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await acquireLock(paths, now, options.isProcessAlive);
  let createdHost: string | null = null;
  let createdBrowser: string | null = null;
  let stagingRoot: string | null = null;
  try {
    if (manifest.protocolVersion !== BROWSER_HOST_PROTOCOL_VERSION)
      throw new BrowserInstallError(
        "protocol_mismatch",
        `Manifest protocol ${manifest.protocolVersion} does not match ${BROWSER_HOST_PROTOCOL_VERSION}.`,
      );
    if (platform !== "darwin" && platform !== "linux" && platform !== "win32")
      throw new BrowserInstallError("unsupported_platform", `Unsupported platform ${platform}.`);
    if (arch !== "arm64" && arch !== "x64")
      throw new BrowserInstallError("unsupported_arch", `Unsupported architecture ${arch}.`);
    const browserArtifact = manifest.browsers.find(
      (candidate) => candidate.platform === platform && candidate.arch === arch,
    );
    if (!browserArtifact) {
      const platformExists = manifest.browsers.some((candidate) => candidate.platform === platform);
      throw new BrowserInstallError(
        platformExists ? "unsupported_arch" : "unsupported_platform",
        `The manifest has no browser artifact for ${platform}-${arch}.`,
      );
    }
    const existing = await existingInstallMatches(options.stateDir, manifest, platform, arch);
    if (existing) {
      await rm(paths.statusFile, { force: true }).catch(() => undefined);
      return existing;
    }
    const hostTarget = paths.hostVersionDir(manifest.hostPackage.version);
    const browserTarget = paths.browserVersionDir(platform, arch, browserArtifact.version);
    const hostAlreadyExists = await stat(hostTarget)
      .then(() => true)
      .catch(() => false);
    const browserAlreadyExists = await stat(browserTarget)
      .then(() => true)
      .catch(() => false);
    if (hostAlreadyExists || browserAlreadyExists)
      throw new BrowserInstallError(
        "version_mismatch",
        "The requested version directory already exists with different content.",
      );

    stagingRoot = join(paths.root, `.staging-${randomUUID()}`);
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    const hostArchive = join(stagingRoot, "host.zip");
    const browserArchive = join(stagingRoot, "browser.zip");
    await downloadArtifact(
      manifest.hostPackage.url,
      hostArchive,
      manifest.hostPackage.sha256,
      fetchImpl,
    );
    const hostStat = await stat(hostArchive);
    if (!hostStat.isFile() || hostStat.size === 0)
      throw new BrowserInstallError("install_failed", "The BrowserHost package is empty.");
    await downloadArtifact(browserArtifact.url, browserArchive, browserArtifact.sha256, fetchImpl);
    const unpacked = join(stagingRoot, "browser");
    await extractBrowserArchive(browserArchive, unpacked, platform, arch);
    const stagedHost = join(stagingRoot, "host-dir");
    await mkdir(stagedHost, { recursive: true, mode: 0o700 });
    await extractHostArchive(hostArchive, stagedHost);
    await chmod(stagedHost, 0o700);
    createdHost = (await placeVersionDir(stagedHost, hostTarget, "version_mismatch"))
      ? hostTarget
      : null;
    createdBrowser = (await placeVersionDir(unpacked, browserTarget, "version_mismatch"))
      ? browserTarget
      : null;
    const metadata = {
      version: 1 as const,
      protocolVersion: manifest.protocolVersion,
      hostPackage: {
        version: manifest.hostPackage.version,
        sha256: manifest.hostPackage.sha256,
      },
      browser: {
        platform,
        arch,
        version: browserArtifact.version,
        sha256: browserArtifact.sha256,
      },
      installedAt: new Date(now()).toISOString(),
    };
    const parsedMetadata = workerBrowserMetadataSchema.parse(metadata);
    const tempMetadata = join(paths.root, `.installed-${randomUUID()}`);
    await writeFile(tempMetadata, JSON.stringify(parsedMetadata), { mode: 0o600 });
    await rename(tempMetadata, paths.installedFile);
    await rm(paths.statusFile, { force: true }).catch(() => undefined);
    await cleanupOldVersions(paths, parsedMetadata);
    return parsedMetadata;
  } catch (cause) {
    if (createdHost) await rm(createdHost, { recursive: true, force: true }).catch(() => undefined);
    if (createdBrowser)
      await rm(createdBrowser, { recursive: true, force: true }).catch(() => undefined);
    const error =
      cause instanceof BrowserInstallError
        ? cause
        : new BrowserInstallError(
            "install_failed",
            cause instanceof Error ? cause.message : String(cause),
            cause,
          );
    const previous = await readInstalledMetadata(paths);
    let previousUsable = false;
    if (previous) {
      try {
        const host = await stat(paths.hostEntry(previous.hostPackage.version));
        const executable = await stat(
          paths.browserExecutable(
            previous.browser.platform,
            previous.browser.arch,
            previous.browser.version,
          ),
        );
        previousUsable =
          host.isFile() &&
          executable.isFile() &&
          (platform === "win32" || (executable.mode & 0o111) !== 0);
      } catch {}
    }
    if (!previousUsable)
      await writeFailure(paths, error.reason, error.message, now).catch(() => undefined);
    throw error;
  } finally {
    if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(paths.installLock, { recursive: true, force: true }).catch(() => undefined);
  }
}

function killPidTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

async function stopRecordedHosts(paths: ReturnType<typeof workerBrowserPaths>): Promise<void> {
  const entries = await readdir(paths.runDir).catch(() => [] as string[]);
  const pids = new Set<number>();
  for (const entry of entries) {
    if (!entry.endsWith(".pid")) continue;
    const raw = await readFile(join(paths.runDir, entry), "utf8").catch(() => "");
    const pid = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  for (const pid of pids) killPidTree(pid, "SIGTERM");
  if (pids.size > 0) await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
      killPidTree(pid, "SIGKILL");
    } catch {}
  }
}

export async function uninstallBrowserHost(stateDir: string): Promise<void> {
  const paths = workerBrowserPaths(stateDir);
  const existed = await stat(paths.root)
    .then(() => true)
    .catch(() => false);
  if (!existed) return;
  if (await installLockActive(paths)) {
    throw new BrowserInstallError(
      "install_in_progress",
      "Cannot uninstall while an install is running.",
    );
  }
  await stopRecordedHosts(paths);
  await rm(paths.root, { recursive: true, force: true });
}

export async function repairBrowserHost(options: InstallBrowserHostOptions): Promise<{
  readonly metadata: WorkerBrowserMetadata;
  readonly probe: Awaited<ReturnType<typeof probeBrowserHost>>;
}> {
  const paths = workerBrowserPaths(options.stateDir);
  await rm(paths.statusFile, { force: true }).catch(() => undefined);
  const probe = await probeBrowserHost({
    stateDir: options.stateDir,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.arch ? { arch: options.arch } : {}),
    ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sandboxBlocked ? { sandboxBlocked: options.sandboxBlocked } : {}),
    ...(options.missingLibraries ? { missingLibraries: options.missingLibraries } : {}),
  });
  if (probe.capability.reason === "install_failed" && probe.installed) {
    await rm(paths.hostVersionDir(probe.installed.hostPackage.version), {
      recursive: true,
      force: true,
    });
    await rm(
      paths.browserVersionDir(
        probe.installed.browser.platform,
        probe.installed.browser.arch,
        probe.installed.browser.version,
      ),
      { recursive: true, force: true },
    );
    await rm(paths.installedFile, { force: true });
  }
  const metadata =
    probe.capability.state === "ready" && probe.installed
      ? await existingInstallMatches(
          options.stateDir,
          options.manifest,
          probe.installed.browser.platform,
          probe.installed.browser.arch,
        ).then((match) => match ?? installBrowserHost(options))
      : await installBrowserHost(options);
  const next = await probeBrowserHost({
    stateDir: options.stateDir,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.arch ? { arch: options.arch } : {}),
    ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sandboxBlocked ? { sandboxBlocked: options.sandboxBlocked } : {}),
    ...(options.missingLibraries ? { missingLibraries: options.missingLibraries } : {}),
  });
  return { metadata, probe: next };
}

export async function recordBrowserInstallFailure(
  stateDir: string,
  reason: BrowserHostCapabilityReason,
  message: string,
  now: () => number = Date.now,
): Promise<void> {
  const paths = workerBrowserPaths(stateDir);
  await mkdir(paths.root, { recursive: true, mode: 0o700 }).catch(() => undefined);
  await writeFailure(paths, reason, message, now).catch(() => undefined);
}
