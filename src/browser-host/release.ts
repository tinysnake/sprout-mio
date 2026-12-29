import { createHash } from "node:crypto";
import { browserNowMillis } from "./clock.ts";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readZipEntries } from "../lib/zip-archive.ts";

export const BROWSER_VERSION = "159.0.8154.112";

export const BROWSER_ARCHIVES = {
  linux64: {
    bytes: 131_970_436,
    sha256: "698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802",
  },
  "linux-arm64": {
    bytes: 130_065_932,
    sha256: "c9133d3f2ab193c266b6b5611e65d30813c8168896e15d00440df4030757bd00",
  },
  "mac-arm64": {
    bytes: 105_866_992,
    sha256: "8f64b835cbc04ab0a6f6cf014fcf5b1acd97bc386045e96d5e3d8fddc9714a54",
  },
  "mac-x64": {
    bytes: 112_225_692,
    sha256: "07deeee4d25bd2e561f7c5c215dd777e0d691f2088956f73d473323a8d3075a8",
  },
  win32: {
    bytes: 119_836_995,
    sha256: "05114b94562f38218fcf7fc85ff58f88228f123c73680366206074f2b13dad92",
  },
  win64: {
    bytes: 130_120_919,
    sha256: "7ad3b156ffc0c19e6cb6ecb2767c00b4d97496425d1792688e1a98bed58e8ccd",
  },
} as const;

export type BrowserArchiveKey = keyof typeof BROWSER_ARCHIVES;

export function chromePlatform(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
): BrowserArchiveKey | null {
  switch (platform) {
    case "linux":
      return arch === "x64" ? "linux64" : arch === "arm64" ? "linux-arm64" : null;
    case "darwin":
      return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : null;
    case "win32":
      return arch === "ia32" ? "win32" : arch === "x64" || arch === "arm64" ? "win64" : null;
    default:
      return null;
  }
}

export interface BrowserRelease {
  readonly version: string;
  readonly platform: BrowserArchiveKey;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

export function browserRelease(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): BrowserRelease | null {
  const chrome = chromePlatform(platform, arch);
  if (chrome === null) return null;
  return {
    version: BROWSER_VERSION,
    platform: chrome,
    url: `https://storage.googleapis.com/chrome-for-testing-public/${BROWSER_VERSION}/${chrome}/chrome-headless-shell-${chrome}.zip`,
    ...BROWSER_ARCHIVES[chrome],
  };
}

export function browserExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
}

export class BrowserInstallError extends Error {
  readonly detail: string;
  override readonly cause: unknown;
  constructor(detail: string, cause?: unknown) {
    super(`Sprout could not install its headless browser: ${detail}`);
    this.name = "BrowserInstallError";
    this.detail = detail;
    this.cause = cause;
  }
}

const INSTALL_ZIP_LIMITS = {
  maxArchiveBytes: 200 * 1024 * 1024,
  maxEntries: 5000,
  maxUncompressedBytes: 600 * 1024 * 1024,
  maxEntryBytes: 400 * 1024 * 1024,
  maxPathLength: 500,
};

export function browserInstallRoot(runtimeRoot: string, release: BrowserRelease): string {
  return join(runtimeRoot, "tools", "chrome-headless-shell", release.platform);
}

export function pinnedBrowserExecutable(
  runtimeRoot: string,
  release: BrowserRelease,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(
    browserInstallRoot(runtimeRoot, release),
    release.version,
    browserExecutableName(platform),
  );
}

export async function isExecutableFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && (platform === "win32" || (info.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

export async function extractBrowserArchive(
  archivePath: string,
  destination: string,
  release: Pick<BrowserRelease, "platform">,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let entries;
  try {
    entries = readZipEntries(await readFile(archivePath), INSTALL_ZIP_LIMITS);
  } catch (cause) {
    throw new BrowserInstallError("The archive is invalid or unsafe.", cause);
  }
  const root = `chrome-headless-shell-${release.platform}/`;
  const executableName = browserExecutableName(platform);
  await mkdir(destination, { recursive: true });
  let foundExecutable = false;
  for (const entry of entries) {
    if (!entry.path.startsWith(root)) {
      throw new BrowserInstallError("The archive contains an unexpected entry.");
    }
    const relative = entry.path.slice(root.length).replace(/\/$/, "");
    if (relative.length === 0) {
      if (!entry.isDirectory)
        throw new BrowserInstallError("The archive contains an unexpected entry.");
      continue;
    }
    const target = resolve(destination, relative);
    if (!target.startsWith(`${destination}${sep}`)) {
      throw new BrowserInstallError("The archive contains an unsafe path.");
    }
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
    throw new BrowserInstallError("The archive does not contain chrome-headless-shell.");
}

const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 90_000;
const DOWNLOAD_ATTEMPTS = 2;

async function downloadRelease(release: BrowserRelease, archivePath: string): Promise<void> {
  let lastError: BrowserInstallError | undefined;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      await rm(archivePath, { force: true });
      await downloadReleaseOnce(release, archivePath);
      return;
    } catch (cause) {
      lastError =
        cause instanceof BrowserInstallError
          ? cause
          : new BrowserInstallError("The download from storage.googleapis.com failed.", cause);
    }
  }
  throw lastError!;
}

async function downloadReleaseOnce(release: BrowserRelease, archivePath: string): Promise<void> {
  let response: Response;
  const signal = AbortSignal.timeout(DOWNLOAD_ATTEMPT_TIMEOUT_MS);
  try {
    response = await fetch(release.url, { signal });
  } catch (cause) {
    throw new BrowserInstallError(
      "The download from storage.googleapis.com failed. Check network access.",
      cause,
    );
  }
  if (!response.ok || response.body === null) {
    throw new BrowserInstallError(`The download failed with HTTP ${response.status}.`);
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) !== release.bytes) {
    throw new BrowserInstallError("The download size did not match the pinned release.");
  }
  const hash = createHash("sha256");
  let downloaded = 0;
  const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  await pipeline(
    nodeStream,
    async function* (source) {
      for await (const chunk of source) {
        const bytes = Buffer.from(chunk as Uint8Array);
        downloaded += bytes.length;
        if (downloaded > release.bytes)
          throw new BrowserInstallError("The download was larger than the pinned release.");
        hash.update(bytes);
        yield bytes;
      }
    },
    createWriteStream(archivePath, { flags: "wx", mode: 0o600 }),
  ).catch((cause: unknown) => {
    if (cause instanceof BrowserInstallError) throw cause;
    throw new BrowserInstallError("The download from storage.googleapis.com failed.", cause);
  });
  if (downloaded !== release.bytes || hash.digest("hex") !== release.sha256) {
    throw new BrowserInstallError(
      "The download failed its size or SHA-256 check. Nothing was installed.",
    );
  }
}

export async function installPinnedBrowser(options: {
  readonly runtimeRoot: string;
  readonly release?: BrowserRelease | null;
  readonly platform?: NodeJS.Platform;
  readonly archivePath?: string;
}): Promise<string> {
  const platform = options.platform ?? process.platform;
  const release = options.release === undefined ? browserRelease(platform) : options.release;
  if (release === null) {
    throw new BrowserInstallError(
      `Chrome for Testing has no headless shell for ${platform}-${process.arch}.`,
    );
  }
  const installRoot = browserInstallRoot(options.runtimeRoot, release);
  await mkdir(installRoot, { recursive: true, mode: 0o700 });
  const staging = await (await import("node:fs/promises")).mkdtemp(join(installRoot, ".install-"));
  try {
    const archivePath = join(staging, "download.zip");
    if (options.archivePath !== undefined) {
      await writeFile(archivePath, await readFile(options.archivePath), {
        flag: "wx",
        mode: 0o600,
      });
    } else {
      await downloadRelease(release, archivePath);
    }
    const unpacked = join(staging, "browser");
    await extractBrowserArchive(archivePath, unpacked, release, platform);
    const destination = join(installRoot, release.version);
    await rm(destination, { recursive: true, force: true });
    await rename(unpacked, destination);
    return join(destination, browserExecutableName(platform));
  } catch (cause) {
    if (cause instanceof BrowserInstallError) throw cause;
    throw new BrowserInstallError("Could not save the browser in the runtime directory.", cause);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function cleanupOldBrowserInstalls(
  runtimeRoot: string,
  release: BrowserRelease,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const installRoot = browserInstallRoot(runtimeRoot, release);
  let entries: string[];
  try {
    entries = await readdir(installRoot);
  } catch {
    return;
  }
  const previous = entries
    .filter((name) => name !== release.version && !name.startsWith("."))
    .sort((left, right) => right.localeCompare(left, "en", { numeric: true }))[0];
  const now = browserNowMillis();
  for (const name of entries) {
    if (name === release.version || name === previous) continue;
    const target = join(installRoot, name);
    if (name.startsWith(".install-")) {
      try {
        const info = await stat(target);
        if (now - info.mtimeMs < 60 * 60_000) continue;
      } catch {}
    }
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
  }
  if (platform === "win32") return;
  const executable = join(installRoot, release.version, browserExecutableName(platform));
  if (await isExecutableFile(executable, platform)) {
    await chmod(installRoot, 0o700).catch(() => undefined);
  }
}
