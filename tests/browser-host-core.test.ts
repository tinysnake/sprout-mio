import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createLocalBrowserHostClient } from "../src/server/browser-host-supervisor";
import { browserAutomationRequestSchema } from "../src/contracts/browser-automation";
import { BROWSER_HOST_PROTOCOL_VERSION } from "../src/contracts/browser-host";
import { parseBrowserHostArgs } from "../src/browser-host/config";
import {
  BROWSER_SETUP_COMMAND,
  diagnoseLaunchFailure,
  missingLibraries,
  sandboxBlocked,
  sandboxDisabled,
  sandboxSetupNeeded,
  usernsRestricted,
} from "../src/browser-host/diagnostics";
import {
  BrowserHostControlInterrupted,
  BrowserHostOperationError,
  isBrowserAutomationErrorTag,
  toHostOperationError,
} from "../src/browser-host/errors";
import {
  AGENT_TAB_LIMIT,
  BROWSER_HOST_CLIENT_ID,
  BROWSER_HOST_CONNECTION_ID,
  DOWNLOAD_LIMIT,
  MAX_EVALUATION_BYTES,
  SERVER_TAB_LIMIT,
} from "../src/browser-host/limits";
import {
  dispatchHostRequest,
  errorResponse,
  parseBrowserHostClientMessage,
  parseBrowserHostHostMessage,
  serializeBrowserHostHostMessage,
  setupMessage,
  successResponse,
} from "../src/browser-host/protocol";
import {
  BROWSER_ARCHIVES,
  BROWSER_VERSION,
  BrowserInstallError,
  browserExecutableName,
  browserInstallRoot,
  browserRelease,
  chromePlatform,
  cleanupOldBrowserInstalls,
  extractBrowserArchive,
  installPinnedBrowser,
  pinnedBrowserExecutable,
} from "../src/browser-host/release";

const environmentId = "env_01234567";
const chatId = "cnv_01234567";
const tabId = "btb_01234567";

function request(operation: string, input: unknown = {}) {
  return browserAutomationRequestSchema.parse({
    requestId: "req-1",
    environmentId,
    chatId,
    agentSessionId: "agent-1",
    generation: 1,
    serverEpoch: "epoch-1",
    operation,
    input,
    timeoutMs: 5_000,
  });
}

describe("browser release mapping", () => {
  it("pins chrome-headless-shell and maps platforms to archives", () => {
    expect(BROWSER_VERSION).toBe("159.0.8154.112");
    expect(chromePlatform("linux", "x64")).toBe("linux64");
    expect(chromePlatform("linux", "arm64")).toBe("linux-arm64");
    expect(chromePlatform("darwin", "arm64")).toBe("mac-arm64");
    expect(chromePlatform("darwin", "x64")).toBe("mac-x64");
    expect(chromePlatform("win32", "ia32")).toBe("win32");
    expect(chromePlatform("win32", "x64")).toBe("win64");
    expect(chromePlatform("linux", "ia32")).toBeNull();
    expect(chromePlatform("freebsd", "x64")).toBeNull();
    const release = browserRelease("linux", "x64");
    expect(release).toMatchObject({
      version: BROWSER_VERSION,
      platform: "linux64",
      bytes: BROWSER_ARCHIVES.linux64.bytes,
      sha256: BROWSER_ARCHIVES.linux64.sha256,
    });
    expect(release?.url).toBe(
      `https://storage.googleapis.com/chrome-for-testing-public/${BROWSER_VERSION}/linux64/chrome-headless-shell-linux64.zip`,
    );
    for (const archive of Object.values(BROWSER_ARCHIVES)) {
      expect(archive.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(archive.bytes).toBeGreaterThan(50_000_000);
    }
    expect(browserRelease("freebsd", "x64")).toBeNull();
    expect(browserExecutableName("win32")).toBe("chrome-headless-shell.exe");
    expect(browserExecutableName("linux")).toBe("chrome-headless-shell");
  });

  it("builds runtime install paths and rejects bad archives", async () => {
    const release = browserRelease("linux", "x64")!;
    expect(browserInstallRoot("/rt", release)).toBe("/rt/tools/chrome-headless-shell/linux64");
    expect(pinnedBrowserExecutable("/rt", release, "linux")).toBe(
      `/rt/tools/chrome-headless-shell/linux64/${BROWSER_VERSION}/chrome-headless-shell`,
    );
    const dir = await mkdtemp(join(tmpdir(), "sprout-release-test-"));
    try {
      const archive = join(dir, "bad.zip");
      await writeFile(archive, "not a zip");
      await expect(
        extractBrowserArchive(archive, join(dir, "out"), release, "linux"),
      ).rejects.toBeInstanceOf(BrowserInstallError);
      await expect(
        installPinnedBrowser({
          runtimeRoot: dir,
          release,
          platform: "linux",
          archivePath: archive,
        }),
      ).rejects.toBeInstanceOf(BrowserInstallError);
      await mkdir(join(dir, "tools", "chrome-headless-shell", "linux64", "old"), {
        recursive: true,
      });
      await cleanupOldBrowserInstalls(dir, release, "linux");
      await expect(cleanupOldBrowserInstalls(dir, release, "linux")).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("browser host config", () => {
  it("accepts explicit flags and environment fallbacks", () => {
    expect(
      parseBrowserHostArgs(
        [
          "--environment-id",
          environmentId,
          "--runtime-root",
          "/tmp/rt",
          "--executable",
          "/bin/chrome",
          "--host-version",
          "1.2.3",
          "--server-epoch",
          "epoch",
          "--sandbox-disable",
          "--no-install",
        ],
        {},
      ),
    ).toEqual({
      environmentId,
      runtimeRoot: "/tmp/rt",
      executablePath: "/bin/chrome",
      sandboxDisabled: true,
      hostVersion: "1.2.3",
      serverEpoch: "epoch",
      autoInstall: false,
    });
    expect(
      parseBrowserHostArgs([], {
        SPROUT_ENVIRONMENT_ID: environmentId,
        SPROUT_ENVIRONMENT_ROOT: "/envroot",
        SPROUT_BROWSER_HOST_EXECUTABLE: "/opt/chrome",
        SPROUT_BROWSER_SANDBOX: "0",
        SPROUT_BROWSER_HOST_NO_INSTALL: "1",
      }),
    ).toMatchObject({
      environmentId,
      runtimeRoot: `/envroot/${environmentId}/browser`,
      executablePath: "/opt/chrome",
      sandboxDisabled: true,
      autoInstall: false,
    });
    expect(() => parseBrowserHostArgs([], {})).toThrow(/environment-id/i);
    expect(() =>
      parseBrowserHostArgs(["--wat", "x"], { SPROUT_ENVIRONMENT_ID: environmentId }),
    ).toThrow();
    expect(() =>
      parseBrowserHostArgs(["--runtime-root"], { SPROUT_ENVIRONMENT_ID: environmentId }),
    ).toThrow();
  });
});

describe("browser setup diagnostics", () => {
  it("parses sandbox flags and root refusal", () => {
    expect(sandboxDisabled({ SPROUT_BROWSER_SANDBOX: "0" })).toBe(true);
    expect(sandboxDisabled({ SPROUT_BROWSER_SANDBOX: "1" })).toBe(false);
    expect(sandboxDisabled({})).toBe(false);
    expect(BROWSER_SETUP_COMMAND).toBe("sprout-worker browser setup");
  });

  it("diagnoses launch failures and missing libraries", async () => {
    const root = diagnoseLaunchFailure({
      executable: "/bin/chrome",
      output: "Running as root without --no-sandbox is not supported",
      uid: 0,
    });
    expect(root?._tag).toBe("BrowserHostRootSandboxError");
    expect(root?.message).toContain("SPROUT_BROWSER_SANDBOX=0");
    expect(root?.message).toContain("cannot fix root sandboxing");

    const sandbox = diagnoseLaunchFailure({
      executable: "/bin/chrome",
      output: "No usable sandbox! Update your kernel or run as root",
      uid: 1000,
      platform: "linux",
    });
    expect(sandbox?._tag).toBe("BrowserHostSandboxError");
    expect(sandbox && "setupCommand" in sandbox ? sandbox.setupCommand : "").toBe(
      BROWSER_SETUP_COMMAND,
    );

    const libraries = diagnoseLaunchFailure({
      executable: "/bin/chrome",
      output: "",
      platform: "linux",
      libraries: ["libnss3.so", "libatk-1.0.so.0"],
    });
    expect(libraries).toMatchObject({
      _tag: "BrowserHostLibrariesError",
      setupCommand: BROWSER_SETUP_COMMAND,
      libraries: ["libnss3.so", "libatk-1.0.so.0"],
    });
    expect(libraries?.message).toContain("sprout-worker browser setup");
    expect(
      diagnoseLaunchFailure({
        executable: "/bin/chrome",
        output: "",
        platform: "darwin",
        libraries: ["ignored"],
      }),
    ).toBeUndefined();

    const found = await missingLibraries("/fake/chrome", async (command) => {
      if (command === "/fake/chrome") {
        throw Object.assign(new Error("failed"), {
          stderr:
            "error while loading shared libraries: libnss3.so: cannot open shared object file",
        });
      }
      return { stdout: "libnss3.so => not found\nlibc.so.6 => /lib/libc.so.6", stderr: "" };
    });
    expect(found).toEqual(["libnss3.so"]);
    expect(
      await missingLibraries("/fake/chrome", async () => ({ stdout: "Chrome 159", stderr: "" })),
    ).toEqual([]);
    expect(
      await missingLibraries("/fake/chrome", async (command) => {
        if (command === "/fake/chrome") {
          throw Object.assign(new Error("failed"), {
            stderr:
              "error while loading shared libraries: libatk.so: cannot open shared object file",
          });
        }
        return { stdout: "", stderr: "libatk.so => not found" };
      }),
    ).toEqual(["libatk.so"]);
  });

  it("detects AppArmor namespace restrictions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sprout-userns-test-"));
    try {
      const restricted = join(dir, "restricted");
      const allowed = join(dir, "allowed");
      const profile = join(dir, "profile");
      await writeFile(restricted, "1\n");
      await writeFile(allowed, "0\n");
      await writeFile(profile, "");
      expect(usernsRestricted(restricted)).toBe(true);
      expect(usernsRestricted(allowed)).toBe(false);
      expect(usernsRestricted(join(dir, "missing"))).toBe(false);
      expect(sandboxBlocked(join(dir, "missing-profile"), restricted)).toBe(true);
      expect(sandboxBlocked(profile, restricted)).toBe(false);
      expect(sandboxBlocked(profile, allowed)).toBe(false);
      expect(sandboxSetupNeeded({ platform: "linux", uid: 1000, blocked: true })).toBe(true);
      expect(sandboxSetupNeeded({ platform: "linux", uid: 0, blocked: true })).toBe(false);
      expect(sandboxSetupNeeded({ platform: "darwin", uid: 1000, blocked: true })).toBe(false);
      expect(sandboxSetupNeeded({ platform: "linux", uid: 1000, blocked: false })).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("browser host protocol and errors", () => {
  it("parses strict JSONL messages and rejects malformed envelopes", () => {
    const parsed = parseBrowserHostClientMessage(
      JSON.stringify({ type: "request", request: request("status", {}) }),
    );
    expect(parsed.type).toBe("request");
    expect(parseBrowserHostClientMessage('{"type":"shutdown"}')).toEqual({ type: "shutdown" });
    expect(() => parseBrowserHostClientMessage('{"type":"request","request":{}}')).toThrow();
    expect(() => parseBrowserHostClientMessage('{"type":"wat"}')).toThrow();
    expect(() => parseBrowserHostClientMessage("not json")).toThrow();

    const hello = serializeBrowserHostHostMessage({
      type: "hello",
      hello: {
        protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
        environmentId,
        hostVersion: "0.1.0",
        browserVersion: BROWSER_VERSION,
        platform: "linux",
        arch: "x64",
        supportedOperations: ["status"],
      },
    });
    expect(parseBrowserHostHostMessage(hello)).toMatchObject({ type: "hello" });
    const setup = setupMessage({ need: "sandbox", command: BROWSER_SETUP_COMMAND });
    expect(parseBrowserHostHostMessage(JSON.stringify(setup))).toEqual(setup);
    expect(() => parseBrowserHostHostMessage('{"type":"hello"}')).toThrow();
  });

  it("builds responses and maps errors", async () => {
    expect(successResponse("req-1", { ok: true })).toEqual({
      clientId: BROWSER_HOST_CLIENT_ID,
      connectionId: BROWSER_HOST_CONNECTION_ID,
      requestId: "req-1",
      ok: true,
      result: { ok: true },
    });
    expect(
      errorResponse("req-1", { _tag: "BrowserAutomationExecutionError", message: "bad" }),
    ).toEqual({
      clientId: BROWSER_HOST_CLIENT_ID,
      connectionId: BROWSER_HOST_CONNECTION_ID,
      requestId: "req-1",
      ok: false,
      error: { _tag: "BrowserAutomationExecutionError", message: "bad" },
    });
    expect(
      await dispatchHostRequest(
        {
          async handle() {
            return { hello: true };
          },
        },
        request("status", {}),
      ),
    ).toMatchObject({ ok: true, result: { hello: true } });
    expect(
      await dispatchHostRequest(
        {
          async handle() {
            throw new BrowserHostOperationError({
              tag: "BrowserAutomationTabNotFoundError",
              message: "missing tab",
              detail: { tabId },
            });
          },
        },
        request("snapshot", {}),
      ),
    ).toMatchObject({
      ok: false,
      error: { _tag: "BrowserAutomationTabNotFoundError", message: "missing tab" },
    });
    expect(
      await dispatchHostRequest(
        {
          async handle() {
            throw new Error("boom");
          },
        },
        request("status", {}),
      ),
    ).toMatchObject({
      ok: false,
      error: { _tag: "BrowserAutomationExecutionError", message: "boom" },
    });

    const timeout = Object.assign(new Error("Timeout 5000ms exceeded.\nwaiting for locator('a')"), {
      name: "TimeoutError",
    });
    expect(
      toHostOperationError(timeout, {
        operation: "click",
        timeoutMs: 5_000,
        selectorKind: "locator",
        selectorLength: 3,
      }),
    ).toMatchObject({
      tag: "BrowserAutomationTimeoutError",
      detail: { timeoutMs: 5_000 },
    });
    expect(
      toHostOperationError(new Error("Failed to query selector: while parsing selector"), {
        operation: "click",
        selectorKind: "selector",
        selectorLength: 5,
      }),
    ).toMatchObject({ tag: "BrowserAutomationInvalidSelectorError" });
    expect(
      toHostOperationError(new Error("Element is not an <input> element"), {
        operation: "type",
        selectorKind: "selector",
        selectorLength: 5,
      }),
    ).toMatchObject({ tag: "BrowserAutomationTargetNotEditableError" });
    expect(
      toHostOperationError(new BrowserHostControlInterrupted("dialogPending"), {
        operation: "click",
      }),
    ).toMatchObject({
      tag: "BrowserAutomationControlInterruptedError",
      detail: { reason: "dialogPending" },
    });
    expect(isBrowserAutomationErrorTag("BrowserAutomationExecutionError")).toBe(true);
    expect(isBrowserAutomationErrorTag("Nope")).toBe(false);
  });

  it("keeps PR1 limits pinned", () => {
    expect(MAX_EVALUATION_BYTES).toBe(64_000);
    expect(AGENT_TAB_LIMIT).toBe(8);
    expect(SERVER_TAB_LIMIT).toBe(32);
    expect(DOWNLOAD_LIMIT).toBe(20);
  });
});

describe("local browser host supervisor protocol", () => {
  it("surfaces setup-needed diagnostics with the PR 5 command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sprout-supervisor-test-"));
    const fakeHost = join(dir, "fake-host.mjs");
    const hello = {
      protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      environmentId,
      hostVersion: "0.1.0",
      browserVersion: BROWSER_VERSION,
      platform: "linux",
      arch: "x64",
      supportedOperations: ["status"],
    };
    await writeFile(
      fakeHost,
      `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "hello", hello }))} + "\\n");\n` +
        `process.stdout.write(${JSON.stringify(JSON.stringify({ type: "setup", setup: { need: "libraries", command: BROWSER_SETUP_COMMAND } }))} + "\\n");\n` +
        "process.stdin.on('data', (chunk) => { if (String(chunk).includes('\"shutdown\"')) process.exit(0); });\n" +
        "setTimeout(() => process.exit(0), 1000);\n",
    );
    const client = createLocalBrowserHostClient({
      environmentId,
      runtimeRoot: join(dir, "runtime"),
      entryPath: fakeHost,
      startupTimeoutMs: 5_000,
      stopTimeoutMs: 1_000,
    });
    try {
      await expect(client.start()).rejects.toMatchObject({
        name: "BrowserHostSetupRequiredError",
        setup: { need: "libraries", command: "sprout-worker browser setup" },
      });
      await expect(client.stop()).resolves.toBeUndefined();
    } finally {
      await client.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects requests for another environment and after close", async () => {
    const client = createLocalBrowserHostClient({
      environmentId,
      runtimeRoot: "/tmp/not-started",
      entryPath: "/tmp/not-used",
    });
    await expect(
      client.request({ ...request("status", {}), environmentId: "env_89abcdef" }),
    ).rejects.toMatchObject({ _tag: "BrowserAutomationExecutionError" });
    await client.close();
    await expect(client.request(request("status", {}))).rejects.toMatchObject({
      _tag: "BrowserAutomationRemoteUnavailableError",
    });
  });
});
