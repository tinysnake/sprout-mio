import { join, resolve } from "node:path";
import { z } from "zod";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostPlatformSchema,
  browserHostArchSchema,
  browserHostVersionSchema,
  browserHostSha256Schema,
} from "../../contracts/browser-host";

export const workerBrowserMetadataSchema = z.strictObject({
  version: z.literal(1),
  protocolVersion: z.number().int().min(1),
  hostPackage: z.strictObject({
    version: browserHostVersionSchema,
    sha256: browserHostSha256Schema,
  }),
  browser: z.strictObject({
    platform: browserHostPlatformSchema,
    arch: browserHostArchSchema,
    version: browserHostVersionSchema,
    sha256: browserHostSha256Schema,
  }),
  installedAt: z.iso.datetime(),
});
export type WorkerBrowserMetadata = z.infer<typeof workerBrowserMetadataSchema>;

export const workerBrowserFailureSchema = z.strictObject({
  version: z.literal(1),
  state: z.literal("failed"),
  reason: z.enum([
    "install_failed",
    "checksum_mismatch",
    "protocol_mismatch",
    "version_mismatch",
    "unsupported_platform",
    "unsupported_arch",
  ]),
  message: z.string().min(1).max(500),
  at: z.iso.datetime(),
});
export type WorkerBrowserFailure = z.infer<typeof workerBrowserFailureSchema>;

export type WorkerBrowserPlatform = z.infer<typeof browserHostPlatformSchema>;
export type WorkerBrowserArch = z.infer<typeof browserHostArchSchema>;

export function workerBrowserPaths(stateDirectory: string) {
  const root = resolve(stateDirectory, "browser");
  return {
    root,
    installLock: join(root, "install.lock"),
    installedFile: join(root, "installed.json"),
    statusFile: join(root, "status.json"),
    hostTools: join(root, "tools", "browser-host"),
    browserTools: join(root, "tools", "chrome-headless-shell"),
    runDir: join(root, "run"),
    environmentRoot: (environmentId: string) => join(root, "environments", environmentId),
    hostVersionDir: (version: string) => join(root, "tools", "browser-host", version),
    hostEntry: (version: string) => join(root, "tools", "browser-host", version, "main.js"),
    browserVersionDir: (
      platform: WorkerBrowserPlatform,
      arch: WorkerBrowserArch,
      version: string,
    ) => join(root, "tools", "chrome-headless-shell", `${platform}-${arch}`, version),
    browserExecutable: (
      platform: WorkerBrowserPlatform,
      arch: WorkerBrowserArch,
      version: string,
    ) =>
      join(
        root,
        "tools",
        "chrome-headless-shell",
        `${platform}-${arch}`,
        version,
        browserExecutableName(platform),
      ),
    pidFile: (environmentId: string) => join(root, "run", `${environmentId}.pid`),
  };
}
export type WorkerBrowserPaths = ReturnType<typeof workerBrowserPaths>;

export function browserExecutableName(platform: WorkerBrowserPlatform): string {
  return platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
}

export function browserArchiveKey(
  platform: WorkerBrowserPlatform,
  arch: WorkerBrowserArch,
): string | null {
  if (platform === "linux" && arch === "x64") return "linux64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "darwin" && arch === "arm64") return "mac-arm64";
  if (platform === "darwin" && arch === "x64") return "mac-x64";
  if (platform === "win32") return "win64";
  return null;
}

export function workerBrowserTarget(): {
  platform: WorkerBrowserPlatform;
  arch: WorkerBrowserArch;
} {
  if (process.platform !== "darwin" && process.platform !== "linux" && process.platform !== "win32")
    throw new Error(`Unsupported browser platform: ${process.platform}`);
  if (process.arch !== "arm64" && process.arch !== "x64")
    throw new Error(`Unsupported browser architecture: ${process.arch}`);
  return {
    platform: process.platform as WorkerBrowserPlatform,
    arch: process.arch as WorkerBrowserArch,
  };
}

export { BROWSER_HOST_PROTOCOL_VERSION };
