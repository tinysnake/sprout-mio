import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  BROWSER_HOST_SETUP_COMMAND,
} from "../src/contracts/browser-host";
import { parseWorkerOptions } from "../src/worker/args";
import {
  BrowserInstallError,
  installBrowserHost,
  loadBrowserManifest,
  recordBrowserInstallFailure,
  repairBrowserHost,
  uninstallBrowserHost,
} from "../src/worker/browser/installer";
import { probeBrowserHost, type BrowserHostProbeOptions } from "../src/worker/browser/status";
import {
  maybeInstallBrowserAfterInit,
  askInstallBrowser,
  runBrowserCommand,
} from "../src/worker/browser/cli";
import { workerBrowserPaths, type WorkerBrowserPlatform } from "../src/worker/browser/paths";
import { initializeIdentity, readIdentity } from "../src/worker/identity";
import {
  artifactFixture,
  processAlive,
  serveArtifactFixture,
  startArtifactServer,
  waitFor,
  writeFakeHostInstall,
} from "./fixtures/worker-browser";

const tempDirs: string[] = [];
const servers: Array<Awaited<ReturnType<typeof startArtifactServer>>> = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sprout-worker-browser-install-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

function captureIo() {
  let stdout = "";
  let stderr = "";
  const make = (set: (text: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        set(String(chunk));
        callback();
      },
    });
  return {
    io: {
      stdout: make((text) => {
        stdout += text;
      }) as unknown as { write: (chunk: string | Uint8Array) => boolean },
      stderr: make((text) => {
        stderr += text;
      }) as unknown as { write: (chunk: string | Uint8Array) => boolean },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

const safeProbeOptions = (
  overrides: Partial<BrowserHostProbeOptions> = {},
): Partial<Omit<BrowserHostProbeOptions, "stateDir">> => ({
  platform: "linux",
  arch: "x64",
  uid: 501,
  sandboxBlocked: () => false,
  missingLibraries: async () => [],
  ...overrides,
});

async function serveFixture(
  options: Parameters<typeof artifactFixture>[0] & { extraFiles?: Record<string, Buffer> } = {
    origin: "http://unused",
  },
) {
  const { origin: _origin, ...rest } = options;
  const fixture = await serveArtifactFixture(rest);
  servers.push(fixture.server);
  return fixture;
}

describe("worker BrowserHost capability probe", () => {
  it("maps missing, installing, failure, sandbox, library, and platform states", async () => {
    const stateDir = await tempDir();
    const missing = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(missing.capability).toMatchObject({
      state: "missing",
      reason: "not_installed",
    });
    expect(missing.capability.message).toContain("sprout-worker browser install");

    const unsupported = await probeBrowserHost({
      stateDir,
      ...safeProbeOptions({ platform: "freebsd" as WorkerBrowserPlatform }),
    });
    expect(unsupported.capability).toMatchObject({
      state: "missing",
      reason: "unsupported_platform",
    });

    const paths = workerBrowserPaths(stateDir);
    await mkdir(join(paths.installLock), { recursive: true });
    await writeFile(
      join(paths.installLock, "owner.json"),
      JSON.stringify({ pid: 4242, at: 1_000 }),
    );
    const installing = await probeBrowserHost({
      stateDir,
      ...safeProbeOptions(),
      isProcessAlive: (pid) => pid === 4242,
      now: () => 1_000,
    });
    expect(installing.capability).toMatchObject({
      state: "installing",
      reason: "install_in_progress",
    });
    await rm(paths.installLock, { recursive: true, force: true });

    await recordBrowserInstallFailure(stateDir, "checksum_mismatch", "bad checksum", () => 5_000);
    const failed = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(failed.capability).toMatchObject({
      state: "unavailable",
      reason: "checksum_mismatch",
      message: "bad checksum",
    });
    await rm(paths.statusFile, { force: true });

    await writeFakeHostInstall(stateDir);
    const ready = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(ready.capability).toEqual({ state: "ready", reason: null, message: null });
    expect(ready.installed?.hostPackage.version).toBe("1.0.0");

    const root = await probeBrowserHost({
      stateDir,
      ...safeProbeOptions({ uid: 0, env: {} }),
    });
    expect(root.capability).toMatchObject({
      state: "unavailable",
      reason: "sandbox_unavailable",
    });
    expect(root.setup).toEqual({ need: "sandbox", command: BROWSER_HOST_SETUP_COMMAND });
    expect(root.capability.message).toContain(BROWSER_HOST_SETUP_COMMAND);

    const rootDisabled = await probeBrowserHost({
      stateDir,
      ...safeProbeOptions({
        uid: 0,
        env: { SPROUT_BROWSER_SANDBOX: "0" },
        sandboxBlocked: () => false,
      }),
    });
    expect(rootDisabled.capability.state).toBe("ready");

    const blocked = await probeBrowserHost({
      stateDir,
      ...safeProbeOptions({ sandboxBlocked: () => true }),
    });
    expect(blocked.capability).toMatchObject({
      state: "unavailable",
      reason: "sandbox_unavailable",
    });
    expect(blocked.setup?.need).toBe("sandbox");

    const libraries = await probeBrowserHost({
      stateDir,
      ...safeProbeOptions({ missingLibraries: async () => ["libnss3.so", "libatk.so"] }),
    });
    expect(libraries.capability).toMatchObject({
      state: "unavailable",
      reason: "missing_libraries",
    });
    expect(libraries.capability.message).toContain("libnss3.so");
    expect(libraries.setup).toEqual({ need: "libraries", command: BROWSER_HOST_SETUP_COMMAND });
  });

  it("reads protocol mismatch from installed metadata", async () => {
    const stateDir = await tempDir();
    const { paths } = await writeFakeHostInstall(stateDir);
    const metadata = JSON.parse(await readFile(paths.installedFile, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(
      paths.installedFile,
      JSON.stringify({ ...metadata, protocolVersion: BROWSER_HOST_PROTOCOL_VERSION + 1 }),
    );
    const probe = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(probe.capability).toMatchObject({
      state: "unavailable",
      reason: "protocol_mismatch",
    });
  });
});

describe("worker BrowserHost installer", () => {
  it("downloads separate host and Chromium packages into versioned directories", async () => {
    const stateDir = await tempDir();
    const { server, manifest } = await serveFixture({
      origin: "http://unused",
      hostVersion: "1.2.3",
      browserVersion: "9.8.7",
    });
    const metadata = await installBrowserHost({
      stateDir,
      manifest,
      platform: "linux",
      arch: "x64",
      now: () => 10_000,
    });
    expect(metadata).toMatchObject({
      protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      hostPackage: { version: "1.2.3", sha256: manifest.hostPackage.sha256 },
      browser: {
        platform: "linux",
        arch: "x64",
        version: "9.8.7",
        sha256: manifest.browsers[0]!.sha256,
      },
      installedAt: new Date(10_000).toISOString(),
    });
    const paths = workerBrowserPaths(stateDir);
    const hostEntry = paths.hostEntry("1.2.3");
    const executable = paths.browserExecutable("linux", "x64", "9.8.7");
    expect(hostEntry).toContain(join("tools", "browser-host", "1.2.3"));
    expect(executable).toContain(join("tools", "chrome-headless-shell", "linux-x64", "9.8.7"));
    expect(await readFile(hostEntry, "utf8")).toContain("fake browser host package");
    expect((await stat(executable)).mode & 0o111).not.toBe(0);
    const probe = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(probe.capability.state).toBe("ready");
    expect(probe.installed?.hostPackage.version).toBe("1.2.3");
    expect(server.origin).toContain("127.0.0.1");
  });

  it("rejects checksums and cleans all staging state", async () => {
    const stateDir = await tempDir();
    const { manifest } = await serveFixture({
      origin: "http://unused",
      hostSha256: "0".repeat(64),
    });
    await expect(
      installBrowserHost({ stateDir, manifest, platform: "linux", arch: "x64" }),
    ).rejects.toMatchObject({ name: "BrowserInstallError", reason: "checksum_mismatch" });
    const paths = workerBrowserPaths(stateDir);
    await expect(stat(paths.installedFile)).rejects.toThrow();
    await expect(stat(paths.installLock)).rejects.toThrow();
    const hostDirListing = await stat(paths.hostTools).catch(() => null);
    if (hostDirListing)
      expect((await readFile(paths.statusFile, "utf8")).length).toBeGreaterThan(0);
    const failure = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(failure.capability).toMatchObject({
      state: "unavailable",
      reason: "checksum_mismatch",
    });
    const leftovers = await import("node:fs/promises").then((fs) => fs.readdir(paths.root));
    expect(leftovers.filter((name) => name.startsWith(".staging-"))).toEqual([]);

    const stateDir2 = await tempDir();
    const browserBad = await serveFixture({
      origin: "http://unused",
      browserSha256: "1".repeat(64),
    });
    await expect(
      installBrowserHost({
        stateDir: stateDir2,
        manifest: browserBad.manifest,
        platform: "linux",
        arch: "x64",
      }),
    ).rejects.toMatchObject({ reason: "checksum_mismatch" });
    const paths2 = workerBrowserPaths(stateDir2);
    const hostVersionDirExists = await stat(paths2.hostVersionDir("1.0.0"))
      .then(() => true)
      .catch(() => false);
    expect(hostVersionDirExists).toBe(false);
  });

  it("rejects invalid protocol, platform, arch, and conflicting version directories", async () => {
    const stateDir = await tempDir();
    const protocol = artifactFixture({ origin: "http://unused", protocolVersion: 9 }).manifest;
    await expect(
      installBrowserHost({ stateDir, manifest: protocol, platform: "linux", arch: "x64" }),
    ).rejects.toMatchObject({ reason: "protocol_mismatch" });
    const failure = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(failure.capability.reason).toBe("protocol_mismatch");

    const stateDir2 = await tempDir();
    const linux = artifactFixture({
      origin: "http://unused",
      platform: "linux",
      arch: "x64",
    }).manifest;
    await expect(
      installBrowserHost({
        stateDir: stateDir2,
        manifest: linux,
        platform: "darwin",
        arch: "arm64",
      }),
    ).rejects.toMatchObject({ reason: "unsupported_platform" });
    await expect(
      installBrowserHost({
        stateDir: stateDir2,
        manifest: linux,
        platform: "linux",
        arch: "arm64",
      }),
    ).rejects.toMatchObject({ reason: "unsupported_arch" });

    const stateDir3 = await tempDir();
    const paths = workerBrowserPaths(stateDir3);
    await mkdir(paths.hostVersionDir("1.0.0"), { recursive: true });
    await writeFile(join(paths.hostVersionDir("1.0.0"), "other.txt"), "existing");
    await expect(
      installBrowserHost({ stateDir: stateDir3, manifest: linux, platform: "linux", arch: "x64" }),
    ).rejects.toMatchObject({ reason: "version_mismatch" });
    expect(await readFile(join(paths.hostVersionDir("1.0.0"), "other.txt"), "utf8")).toBe(
      "existing",
    );

    await expect(loadBrowserManifest("/definitely/missing/manifest.json")).rejects.toBeInstanceOf(
      BrowserInstallError,
    );
    const badManifest = join(await tempDir(), "bad.json");
    await writeFile(badManifest, JSON.stringify({ protocolVersion: 1 }));
    await expect(loadBrowserManifest(badManifest)).rejects.toMatchObject({
      reason: "install_failed",
    });
  });

  it("upgrades atomically and keeps the previous install on failed upgrade", async () => {
    const stateDir = await tempDir();
    const v1Fixture = artifactFixture({
      origin: "http://unused",
      hostVersion: "1.0.0",
      browserVersion: "1.0.0",
    });
    const v2Fixture = artifactFixture({
      origin: "http://unused",
      hostVersion: "2.0.0",
      browserVersion: "2.0.0",
    });
    const server = await startArtifactServer({ ...v1Fixture.files, ...v2Fixture.files });
    servers.push(server);
    const v1 = artifactFixture({
      origin: server.origin,
      hostVersion: "1.0.0",
      browserVersion: "1.0.0",
    }).manifest;
    const v2 = artifactFixture({
      origin: server.origin,
      hostVersion: "2.0.0",
      browserVersion: "2.0.0",
    }).manifest;
    await installBrowserHost({
      stateDir,
      manifest: v1,
      platform: "linux",
      arch: "x64",
      now: () => 1_000,
    });
    const paths = workerBrowserPaths(stateDir);
    expect(await stat(paths.hostEntry("1.0.0")).then(() => true)).toBe(true);

    await installBrowserHost({
      stateDir,
      manifest: v2,
      platform: "linux",
      arch: "x64",
      now: () => 2_000,
    });
    expect(await readFile(paths.hostEntry("2.0.0"), "utf8")).toContain("fake browser host package");
    expect(
      await stat(paths.hostEntry("1.0.0"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(
      await stat(paths.browserExecutable("linux", "x64", "1.0.0"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect((await probeBrowserHost({ stateDir, ...safeProbeOptions() })).capability.state).toBe(
      "ready",
    );

    const v3Fixture = artifactFixture({
      origin: server.origin,
      hostVersion: "3.0.0",
      browserVersion: "3.0.0",
      browserSha256: "2".repeat(64),
    });
    for (const [path, body] of Object.entries(v3Fixture.files)) server.addFile(path, body);
    await expect(
      installBrowserHost({
        stateDir,
        manifest: v3Fixture.manifest,
        platform: "linux",
        arch: "x64",
      }),
    ).rejects.toMatchObject({ reason: "checksum_mismatch" });
    expect(await readFile(paths.hostEntry("2.0.0"), "utf8")).toContain("fake browser host package");
    expect(
      await stat(paths.hostVersionDir("3.0.0"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    const probe = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(probe.capability.state).toBe("ready");
    expect(probe.installed?.hostPackage.version).toBe("2.0.0");
  });

  it("repairs a broken install and uninstalls with process cleanup", async () => {
    const stateDir = await tempDir();
    const { manifest } = await serveFixture({ origin: "http://unused" });
    await installBrowserHost({ stateDir, manifest, platform: "linux", arch: "x64" });
    const paths = workerBrowserPaths(stateDir);
    const executable = paths.browserExecutable("linux", "x64", "1.0.0");
    await rm(executable);
    const broken = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(broken.capability).toMatchObject({ state: "unavailable", reason: "install_failed" });

    const repaired = await repairBrowserHost({
      stateDir,
      manifest,
      platform: "linux",
      arch: "x64",
      ...safeProbeOptions(),
    });
    expect(repaired.metadata.hostPackage.version).toBe("1.0.0");
    expect(repaired.probe.capability.state).toBe("ready");
    expect((await stat(executable)).isFile()).toBe(true);

    const pathsAgain = workerBrowserPaths(stateDir);
    await mkdir(pathsAgain.runDir, { recursive: true });
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    try {
      await writeFile(pathsAgain.pidFile("env_abcdef01"), `${child.pid}\n`);
      await uninstallBrowserHost(stateDir);
      expect(
        await waitFor(
          async () => processAlive(child.pid!),
          (alive) => !alive,
          2_000,
        ),
      ).toBe(false);
      expect(
        await stat(pathsAgain.root)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      await uninstallBrowserHost(stateDir);
    } finally {
      if (child.pid && processAlive(child.pid)) process.kill(-child.pid, "SIGKILL");
    }
  });
});

describe("worker browser CLI and init", () => {
  it("parses worker options strictly", () => {
    expect(parseWorkerOptions(["--state-dir", "/tmp/x", "--json"], new Set(["--json"]))).toEqual({
      "--state-dir": "/tmp/x",
      "--json": true,
    });
    expect(
      parseWorkerOptions(["--allow-http", "http://a:1", "--allow-http", "http://b:2"], new Set()),
    ).toEqual({ "--allow-http": ["http://a:1", "http://b:2"] });
    expect(() => parseWorkerOptions(["state"], new Set())).toThrow();
    expect(() => parseWorkerOptions(["--state-dir"], new Set())).toThrow();
    expect(() => parseWorkerOptions(["--state-dir", "--json"], new Set(["--json"]))).toThrow();
    expect(() => parseWorkerOptions(["--json", "--json"], new Set(["--json"]))).toThrow();
    expect(() => parseWorkerOptions(["--x", "1", "--x", "2"], new Set())).toThrow();
  });

  it("status prints JSON and human output with exit zero", async () => {
    const stateDir = await tempDir();
    const jsonCapture = captureIo();
    const code = await runBrowserCommand("status", {
      stateDir,
      json: true,
      io: jsonCapture.io,
      probeOptions: safeProbeOptions(),
    });
    expect(code).toBe(0);
    const report = JSON.parse(jsonCapture.stdout()) as {
      capability: { state: string; reason: string };
    };
    expect(report.capability).toMatchObject({ state: "missing", reason: "not_installed" });

    const human = captureIo();
    expect(
      await runBrowserCommand("status", {
        stateDir,
        json: false,
        io: human.io,
        probeOptions: safeProbeOptions(),
      }),
    ).toBe(0);
    expect(human.stdout()).toContain("BrowserHost: missing (not_installed)");
  });

  it("install and setup report status, repair, and fail non-zero on errors", async () => {
    const stateDir = await tempDir();
    const { server, manifest } = await serveFixture({ origin: "http://unused" });
    const capture = captureIo();
    const installed = await runBrowserCommand("install", {
      stateDir,
      manifest: server.url("/manifest.json"),
      json: true,
      io: capture.io,
      probeOptions: safeProbeOptions(),
    });
    expect(installed).toBe(0);
    expect(JSON.parse(capture.stdout()).capability.state).toBe("ready");
    expect(manifest.hostPackage.url).toContain(server.origin);

    const paths = workerBrowserPaths(stateDir);
    const executable = paths.browserExecutable("linux", "x64", "1.0.0");
    await rm(executable);
    const setupCapture = captureIo();
    const setupCode = await runBrowserCommand("setup", {
      stateDir,
      manifest: server.url("/manifest.json"),
      json: false,
      io: setupCapture.io,
      probeOptions: safeProbeOptions(),
    });
    expect(setupCode).toBe(0);
    expect(setupCapture.stdout()).toContain("BrowserHost: ready");
    expect((await stat(executable)).isFile()).toBe(true);

    const badUpgradeServer = (
      await serveFixture({
        origin: "http://unused",
        hostVersion: "2.0.0",
        browserVersion: "2.0.0",
        hostSha256: "c".repeat(64),
      })
    ).server;
    const badUpgradeCapture = captureIo();
    expect(
      await runBrowserCommand("install", {
        stateDir,
        manifest: badUpgradeServer.url("/manifest.json"),
        json: false,
        io: badUpgradeCapture.io,
        probeOptions: safeProbeOptions(),
      }),
    ).toBe(1);
    expect(badUpgradeCapture.stderr()).not.toBe("");
    const kept = await probeBrowserHost({ stateDir, ...safeProbeOptions() });
    expect(kept.capability.state).toBe("ready");
    expect(kept.installed?.hostPackage.version).toBe("1.0.0");

    const failDir = await tempDir();
    const badServer = (await serveFixture({ origin: "http://unused", hostSha256: "f".repeat(64) }))
      .server;
    const badCapture = captureIo();
    const failCode = await runBrowserCommand("install", {
      stateDir: failDir,
      manifest: badServer.url("/manifest.json"),
      json: true,
      io: badCapture.io,
      probeOptions: safeProbeOptions(),
    });
    expect(failCode).toBe(1);
    expect(JSON.parse(badCapture.stdout())).toMatchObject({
      ok: false,
      error: { reason: "checksum_mismatch" },
    });
  });

  it("asks interactively with default no on EOF and supports non-interactive flag", async () => {
    const output = () => {
      let text = "";
      return {
        stream: {
          write(chunk: string) {
            text += chunk;
            return true;
          },
        },
        text: () => text,
      };
    };
    {
      const input = new PassThrough();
      const out = output();
      const answer = askInstallBrowser(input, out.stream);
      input.write("y\n");
      input.end();
      expect(await answer).toBe(true);
    }
    {
      const input = new PassThrough();
      const out = output();
      const answer = askInstallBrowser(input, out.stream);
      input.write("n\n");
      input.end();
      expect(await answer).toBe(false);
    }
    {
      const input = new PassThrough();
      const out = output();
      const answer = askInstallBrowser(input, out.stream);
      input.end();
      expect(await answer).toBe(false);
    }

    const stateDirNonInteractive = await tempDir();
    const skippedOutput = output();
    const skipped = await maybeInstallBrowserAfterInit({
      stateDir: stateDirNonInteractive,
      server: "http://127.0.0.1:1",
      installRequested: false,
      isTTY: false,
      output: skippedOutput.stream,
      probeOptions: safeProbeOptions(),
      fetch: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(skipped.state).toBe("missing");
    expect(skippedOutput.text()).toContain("--install-browser");

    const interactiveNo = await tempDir();
    const noOutput = output();
    const noInput = new PassThrough();
    noInput.end("n\n");
    const declined = await maybeInstallBrowserAfterInit({
      stateDir: interactiveNo,
      server: "http://127.0.0.1:1",
      installRequested: false,
      isTTY: true,
      input: noInput,
      output: noOutput.stream,
      probeOptions: safeProbeOptions(),
      fetch: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(declined.state).toBe("missing");
    expect(noOutput.text()).toContain("Install it now?");
  });

  it("installs after init when requested and keeps registration on failure", async () => {
    const stateDir = await tempDir();
    const { server } = await serveFixture({ origin: "http://unused" });
    const output = () => {
      let text = "";
      return {
        stream: {
          write(chunk: string) {
            text += chunk;
            return true;
          },
        },
        text: () => text,
      };
    };
    const out = output();
    const installed = await maybeInstallBrowserAfterInit({
      stateDir,
      server: server.origin,
      installRequested: true,
      isTTY: false,
      manifest: server.url("/manifest.json"),
      output: out.stream,
      probeOptions: safeProbeOptions(),
    });
    expect(installed.state).toBe("ready");
    expect(out.text()).toContain("BrowserHost installed and ready.");

    const interactiveDir = await tempDir();
    const interactiveOut = output();
    const input = new PassThrough();
    input.write("y\n");
    input.end();
    const accepted = await maybeInstallBrowserAfterInit({
      stateDir: interactiveDir,
      server: server.origin,
      installRequested: false,
      isTTY: true,
      input,
      manifest: server.url("/manifest.json"),
      output: interactiveOut.stream,
      probeOptions: safeProbeOptions(),
    });
    expect(accepted.state).toBe("ready");
    expect(interactiveOut.text()).toContain("Install it now?");

    const failureDir = await tempDir();
    await chmod(failureDir, 0o700);
    const identity = await initializeIdentity(failureDir, "http://127.0.0.1:43123", "mch_01234567");
    const badServer = (await serveFixture({ origin: "http://unused", hostSha256: "e".repeat(64) }))
      .server;
    const failureOut = output();
    const failure = await maybeInstallBrowserAfterInit({
      stateDir: failureDir,
      server: badServer.origin,
      installRequested: true,
      isTTY: false,
      manifest: badServer.url("/manifest.json"),
      output: failureOut.stream,
      probeOptions: safeProbeOptions(),
    });
    expect(failure).toMatchObject({ state: "unavailable", reason: "checksum_mismatch" });
    expect(failureOut.text()).toContain("Worker registration remains active.");
    const remaining = await readIdentity(failureDir);
    expect(remaining.machineId).toBe(identity.machineId);
    expect(remaining.secret).toBe(identity.secret);
    const failedProbe = await probeBrowserHost({
      stateDir: failureDir,
      ...safeProbeOptions(),
    });
    expect(failedProbe.capability.reason).toBe("checksum_mismatch");
  });
});
