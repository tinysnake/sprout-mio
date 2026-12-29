import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  BROWSER_HOST_ARCHS,
  BROWSER_HOST_PLATFORMS,
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostInstallManifestSchema,
  type BrowserHostInstallManifest,
} from "../contracts/browser-host";
import { APP_VERSION } from "../contracts/version";
import { browserRelease } from "../browser-host/release";

export const HOST_ARTIFACT_PATH = fileURLToPath(
  new URL("../../dist/browser-host/main.js", import.meta.url),
);

export async function browserHostManifestForOrigin(
  origin: string,
): Promise<BrowserHostInstallManifest> {
  const bytes = await readFile(HOST_ARTIFACT_PATH);
  const hostSha256 = createHash("sha256").update(bytes).digest("hex");
  return browserHostInstallManifestSchema.parse({
    protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
    hostPackage: {
      version: APP_VERSION,
      url: `${origin}/api/browser-host/host`,
      sha256: hostSha256,
    },
    browsers: BROWSER_HOST_PLATFORMS.flatMap((platform) =>
      BROWSER_HOST_ARCHS.map((arch) => {
        const release = browserRelease(platform as NodeJS.Platform, arch as NodeJS.Architecture);
        if (!release) throw new Error(`No pinned Chromium release for ${platform}-${arch}`);
        return {
          platform,
          arch,
          version: release.version,
          url: release.url,
          sha256: release.sha256,
        };
      }),
    ),
  });
}

export async function browserHostArtifactResponse(): Promise<Response> {
  const bytes = await readFile(HOST_ARTIFACT_PATH);
  return new Response(bytes, {
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "content-length": String(bytes.byteLength),
      "cache-control": "no-store",
    },
  });
}
