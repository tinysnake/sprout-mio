import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readZipEntries } from "../src/lib/zip-archive";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
  BROWSER_HOST_ARCHS,
  BROWSER_HOST_PLATFORMS,
  browserHostInstallManifestSchema,
} from "../src/contracts/browser-host";
import { APP_VERSION } from "../src/contracts/version";
import { browserRelease } from "../src/browser-host/release";
import {
  HOST_ARTIFACT_PATH,
  browserHostArtifactResponse,
  browserHostManifestForOrigin,
} from "../src/server/browser-host-distribution";

const root = resolve(import.meta.dirname, "..");
const workerDir = join(root, "dist", "worker");

function ensureBuild(entry: string, script: string) {
  if (existsSync(entry)) return;
  const result = spawnSync("pnpm", [script], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0 || !existsSync(entry))
    throw new Error(
      `${entry} is missing and pnpm ${script} failed: ${result.stderr || result.stdout}`,
    );
}

function filesIn(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? filesIn(path) : [path];
  });
}

beforeAll(() => {
  ensureBuild(join(workerDir, "main.js"), "worker:build");
  ensureBuild(HOST_ARTIFACT_PATH, "browser-host:build");
});

describe("worker browser artifacts", () => {
  it("keeps the worker bundle free of browser host runtime and Chromium", () => {
    const files = filesIn(workerDir);
    expect(files.some((file) => file.endsWith("main.js"))).toBe(true);
    expect(files.filter((file) => /browser-host|playwright|chrome-headless/i.test(file))).toEqual(
      [],
    );
    const totalBytes = files.reduce((sum, file) => sum + statSync(file).size, 0);
    expect(totalBytes).toBeLessThan(2 * 1024 * 1024);
    for (const file of files.filter((path) => /\.(?:m?js|cjs)$/.test(path))) {
      const bytes = readFileSync(file);
      expect(bytes.subarray(0, 4).toString("hex")).not.toMatch(
        /^(?:7f454c46|4d5a|feedface|cffaedfe)$/i,
      );
      const text = bytes.toString("utf8");
      for (const forbidden of [
        "playwright-core/lib",
        "chromium-bidi",
        "PreviewBrowser",
        "ServerBrowserContexts",
        "BrowserAutomationHost",
        "connectOverCDP",
        "chromium.launch",
      ]) {
        expect(text).not.toContain(forbidden);
      }
    }
  });

  it("documents browser commands and the init install flag in worker help", () => {
    const result = spawnSync(process.execPath, [join(workerDir, "main.js"), "help"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    for (const expected of [
      "sprout-worker browser status",
      "sprout-worker browser install",
      "sprout-worker browser setup",
      "sprout-worker browser uninstall",
      "--install-browser",
      "sprout-worker browser setup",
    ])
      expect(result.stdout).toContain(expected);
  });

  it("serves the separate host artifact with pinned Chromium manifest metadata", async () => {
    const bytes = readFileSync(HOST_ARTIFACT_PATH);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const manifest = browserHostInstallManifestSchema.parse(
      await browserHostManifestForOrigin("https://sprout.example.test"),
    );
    expect(manifest.protocolVersion).toBe(1);
    expect(manifest.hostPackage).toEqual({
      version: APP_VERSION,
      url: "https://sprout.example.test/api/browser-host/host",
      sha256,
    });
    expect(manifest.browsers.map((browser) => `${browser.platform}-${browser.arch}`)).toEqual(
      BROWSER_HOST_PLATFORMS.flatMap((platform) =>
        BROWSER_HOST_ARCHS.map((arch) => `${platform}-${arch}`),
      ),
    );
    for (const browser of manifest.browsers) {
      const release = browserRelease(
        browser.platform as NodeJS.Platform,
        browser.arch as NodeJS.Architecture,
      );
      expect(release).not.toBeNull();
      expect(browser).toMatchObject({
        version: release!.version,
        url: release!.url,
        sha256: release!.sha256,
      });
    }
    const response = await browserHostArtifactResponse();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/zip");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("packages the host with its playwright-core runtime dependency", () => {
    const entries = readZipEntries(readFileSync(HOST_ARTIFACT_PATH), {
      maxArchiveBytes: 32 * 1024 * 1024,
      maxEntries: 500,
      maxUncompressedBytes: 64 * 1024 * 1024,
      maxEntryBytes: 8 * 1024 * 1024,
      maxPathLength: 500,
    });
    expect(entries.some((entry) => entry.path === "main.js")).toBe(true);
    expect(
      entries.some((entry) => entry.path === "node_modules/playwright-core/package.json"),
    ).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "sprout-host-package-"));
    try {
      for (const entry of entries) {
        const target = join(dir, entry.path);
        if (entry.isDirectory) continue;
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, entry.data, { flag: "wx" });
      }
      const result = spawnSync(process.execPath, ["-e", "require.resolve('playwright-core')"], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
