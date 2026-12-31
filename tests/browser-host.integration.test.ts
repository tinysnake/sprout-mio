import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  BROWSER_AUTOMATION_SERVER_OPERATIONS,
  browserAutomationRecordingArtifactSchema,
  browserAutomationRecordingStatusSchema,
  browserAutomationRequestSchema,
  browserAutomationSnapshotMetadataSchema,
  browserAutomationSnapshotSchema,
  browserAutomationStatusSchema,
  type BrowserAutomationOperation,
  type BrowserAutomationRequest,
} from "../src/contracts/browser-automation";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostHelloSchema,
  type BrowserHostHello,
  type BrowserHostSetup,
} from "../src/contracts/browser-host";
import { createInterface } from "node:readline";
import {
  BROWSER_VERSION,
  browserExecutableName,
  browserRelease,
  installPinnedBrowser,
} from "../src/browser-host/release";
import { withoutDataPayload } from "../src/browser-host/page";
import { createLocalBrowserHostClient } from "../src/server/browser-host-supervisor";

const root = resolve(import.meta.dirname, "..");
const entry = join(root, "dist", "browser-host", "main.js");
const environmentId = "env_abcdef01";
const chatId = "cnv_abcdef01";
const agentSessionId = "integration-agent";

class HostRequestError extends Error {
  readonly tag: string;
  readonly detail: unknown;
  constructor(tag: string, message: string, detail: unknown) {
    super(`${tag}: ${message}`);
    this.name = "HostRequestError";
    this.tag = tag;
    this.detail = detail;
  }
}

class BrowserHostProcess {
  readonly child: ChildProcessWithoutNullStreams;
  hello: BrowserHostHello | null = null;
  setup: BrowserHostSetup | null = null;
  stderr = "";
  private nextRequest = 1;
  private readonly pending = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(cause: unknown): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly helloPromise: Promise<{
    hello: BrowserHostHello | null;
    setup: BrowserHostSetup | null;
  }>;
  private exited = false;
  private helloResolved = false;
  private resolveHello!: () => void;
  private rejectHello!: (cause: unknown) => void;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(args: {
    readonly executable: string;
    readonly runtimeRoot: string;
    readonly environmentId?: string;
    readonly chatId?: string;
    readonly serverEpoch?: string;
    readonly sandboxDisabled?: boolean;
  }) {
    this.child = spawn(
      process.execPath,
      [
        entry,
        "--environment-id",
        args.environmentId ?? environmentId,
        "--runtime-root",
        args.runtimeRoot,
        "--executable",
        args.executable,
        "--host-version",
        "0.1.0-test",
        "--server-epoch",
        args.serverEpoch ?? "test-epoch",
        "--no-install",
        ...(args.sandboxDisabled ? ["--sandbox-disable"] : []),
      ],
      {
        cwd: root,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          SPROUT_BROWSER_TEST_MARKER: `browser-host-test-${args.runtimeRoot}`,
        },
      },
    );
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.helloPromise = new Promise((resolveHelloValue, rejectHelloValue) => {
      this.resolveHello = () => {
        if (this.helloResolved) return;
        if (this.hello === null && this.setup === null) return;
        this.helloResolved = true;
        resolveHelloValue({ hello: this.hello, setup: this.setup });
      };
      this.rejectHello = rejectHelloValue;
    });
    void this.helloPromise.catch(() => undefined);
    this.exitPromise = new Promise((resolveExit) => {
      this.child.once("exit", (code, signal) => {
        this.exited = true;
        resolveExit({ code, signal });
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(`Browser host exited (${code ?? signal ?? "unknown"}).`));
        }
        this.pending.clear();
        // A setup diagnosis is a complete answer, not a failed startup.
        if (this.setup !== null) {
          this.resolveHello();
          return;
        }
        this.rejectHello(new Error(`Browser host exited before hello: ${this.stderr}`));
      });
    });
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => this.handleLine(line));
    this.child.once("error", (cause) => this.rejectHello(cause));
  }

  private handleLine(line: string) {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "hello") {
      this.hello = browserHostHelloSchema.parse(message.hello);
      this.resolveHello();
      return;
    }
    if (message.type === "setup") {
      this.setup = message.setup;
      this.resolveHello();
      return;
    }
    if (message.type === "response") {
      const response = message.response;
      const pending = this.pending.get(response.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(response.requestId);
      if (response.ok) pending.resolve(response.result);
      else
        pending.reject(
          new HostRequestError(response.error._tag, response.error.message, response.error.detail),
        );
    }
  }

  async start(): Promise<{ hello: BrowserHostHello | null; setup: BrowserHostSetup | null }> {
    return this.helloPromise;
  }

  async request(
    operation: BrowserAutomationOperation,
    input: unknown,
    options: {
      readonly tabId?: string;
      readonly chatId?: string;
      readonly agentSessionId?: string;
      readonly generation?: number;
      readonly serverEpoch?: string;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<unknown> {
    const request = browserAutomationRequestSchema.parse({
      requestId: `req-${this.nextRequest++}`,
      environmentId,
      chatId: options.chatId ?? chatId,
      ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
      agentSessionId: options.agentSessionId ?? agentSessionId,
      generation: options.generation ?? 1,
      serverEpoch: options.serverEpoch ?? "test-epoch",
      operation,
      input,
      timeoutMs: options.timeoutMs ?? 15_000,
    } satisfies BrowserAutomationRequest);
    return new Promise((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        rejectResult(new Error(`Request ${request.operation} timed out in test client.`));
      }, request.timeoutMs + 10_000);
      this.pending.set(request.requestId, { resolve: resolveResult, reject: rejectResult, timer });
      this.child.stdin.write(`${JSON.stringify({ type: "request", request })}\n`);
    });
  }

  async stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return this.exitPromise;
    this.child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
    const forced = setTimeout(() => {
      if (!this.exited) signalGroup(this.child.pid!, "SIGKILL");
    }, 15_000);
    try {
      return await this.exitPromise;
    } finally {
      clearTimeout(forced);
    }
  }

  async signal(
    signal: NodeJS.Signals,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return this.exitPromise;
    this.child.kill(signal);
    return this.exitPromise;
  }

  groupAlive(): boolean {
    if (!this.child.pid) return false;
    try {
      process.kill(-this.child.pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function findExistingHeadlessShell(): string | null {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
  ].filter((entry): entry is string => Boolean(entry));
  for (const browsersPath of roots) {
    if (!existsSync(browsersPath)) continue;
    const revisions = readdirSync(browsersPath)
      .filter((name) => name.startsWith("chromium_headless_shell-"))
      .sort()
      .reverse();
    for (const revision of revisions) {
      const base = join(browsersPath, revision);
      const platformDirectories = readdirSync(base).filter((name) =>
        name.startsWith("chrome-headless-shell-"),
      );
      for (const platformDirectory of platformDirectories) {
        const candidate = join(base, platformDirectory, browserExecutableName(process.platform));
        try {
          if (statSync(candidate).isFile()) return candidate;
        } catch {}
      }
    }
  }
  return null;
}

async function resolveRealBrowser(): Promise<{
  executable: string;
  version: string;
  source: string;
}> {
  let executable = findExistingHeadlessShell();
  let source = "Playwright cache";
  if (executable === null) {
    const release = browserRelease();
    if (release === null) {
      throw new Error(
        `No chrome-headless-shell binary is available for ${process.platform}-${process.arch}, and no pinned release exists.`,
      );
    }
    const runtime = await mkdtemp(join(tmpdir(), "sprout-browser-download-"));
    try {
      executable = await installPinnedBrowser({ runtimeRoot: runtime, release });
      source = `downloaded pinned ${release.version}`;
    } catch (cause) {
      throw new Error(
        `No local chrome-headless-shell found in PLAYWRIGHT_BROWSERS_PATH or ~/.cache/ms-playwright, and downloading pinned ${release.version} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }
  const version = spawnSync(executable, ["--version"], { encoding: "utf8" });
  if (version.status !== 0 || !version.stdout.trim()) {
    throw new Error(
      `Chrome headless shell at ${executable} is not runnable: ${version.stderr || version.error?.message || "no output"}`,
    );
  }
  return { executable, version: version.stdout.trim(), source };
}

function ensureBrowserHostArtifact() {
  if (existsSync(entry)) return;
  const build = spawnSync("pnpm", ["browser-host:build"], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (build.status !== 0 || !existsSync(entry)) {
    throw new Error(
      `dist/browser-host/main.js is missing and pnpm browser-host:build failed: ${build.stderr || build.stdout}`,
    );
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen) => server.listen(0, "0.0.0.0", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server has no TCP address.");
  return address.port;
}

async function poll<T>(
  fn: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (accept(last)) return last;
    } catch (cause) {
      lastError = cause;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(
    `Condition not met within ${timeoutMs}ms. Last=${JSON.stringify(last)} error=${lastError instanceof Error ? lastError.message : String(lastError ?? "none")}`,
  );
}

describe("browser host integration (real chrome-headless-shell)", () => {
  let binary: { executable: string; version: string; source: string };
  let server: Server;
  let baseUrl = "";
  let runtimeRoot = "";
  let host: BrowserHostProcess;

  beforeAll(async () => {
    ensureBrowserHostArtifact();
    binary = await resolveRealBrowser();
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/download") {
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="hello.txt"',
        });
        response.end("download-body");
        return;
      }
      if (url.pathname === "/auth") {
        if (!request.headers.authorization) {
          response.writeHead(401, {
            "www-authenticate": 'Basic realm="Sprout Test"',
            "content-type": "text/plain",
          });
          response.end("auth required");
          return;
        }
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<title>Auth OK</title><h1>Authorized</h1>");
        return;
      }
      if (url.pathname === "/page2") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          "<!doctype html><html><head><title>Second Page</title></head><body><h1>Second Page</h1></body></html>",
        );
        return;
      }
      if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(`<!doctype html>
<html>
<head><title>Browser Host Test</title>
<style>
  @keyframes spin { to { transform: rotate(360deg); } }
  .spin { width: 40px; height: 40px; background: red; animation: spin 1s linear infinite; }
  .spacer { height: 2200px; }
</style>
</head>
<body>
  <h1>Hello Sprout</h1>
  <p>Visible paragraph.</p>
  <label>Name <input id="name" type="text" value=""></label>
  <input id="pw" type="password" value="super-secret-pw">
  <p id="pw-echo">The password is super-secret-pw.</p>
  <a id="data-link" href="data:text/plain,TOP_SECRET_DATA_PAYLOAD">data link</a>
  <img alt="inline pixel" src="data:image/png;base64,MARKER_PIXEL_DATA_PAYLOAD">
  <select id="choice"><option value="a">A</option><option value="b">B</option></select>
  <input id="file" type="file" multiple>
  <button id="button" onclick="window.clicks=(window.clicks||0)+1;document.getElementById('clicked').textContent=String(window.clicks)">Click</button>
  <span id="clicked">0</span>
  <button id="prompt" onclick="window.__answer=prompt('Name?','initial')">Ask</button>
  <a id="download" href="/download">Download link</a>
  <div id="drag-source" draggable="true" style="width:80px;height:30px;background:blue">drag</div>
  <div id="drop" style="width:120px;height:40px;background:#ddd" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='dropped'">drop</div>
  <div id="anim" class="spin"></div>
  <div class="spacer"></div>
  <div id="bottom">Bottom text</div>
</body>
</html>`);
        return;
      }
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    });
    const port = await listen(server);
    baseUrl = `http://127.0.0.1:${port}`;
    runtimeRoot = await mkdtemp(join(tmpdir(), "sprout-browser-host-it-"));
    const disableSandboxByDefault =
      (process.getuid?.() ?? 1) === 0 || process.env.SPROUT_BROWSER_TEST_SANDBOX === "disabled";
    const startWith = async (sandboxDisabled: boolean) => {
      const processHost = new BrowserHostProcess({
        executable: binary.executable,
        runtimeRoot,
        sandboxDisabled,
      });
      const started = await processHost.start().catch((cause) => {
        throw new Error(
          `Browser host failed to start with ${binary.executable} (${binary.version}, ${binary.source}): ${cause instanceof Error ? cause.message : String(cause)}\nstderr:\n${processHost.stderr}`,
        );
      });
      return { processHost, started };
    };
    let launched = await startWith(disableSandboxByDefault);
    if (launched.started.setup?.need === "sandbox" && !disableSandboxByDefault) {
      // Some hosts block Chrome's sandbox (AppArmor); exercise the operator override after the real diagnostic.
      await launched.processHost.stop().catch(() => undefined);
      launched = await startWith(true);
    }
    host = launched.processHost;
    const started = launched.started;
    if (started.setup || !started.hello) {
      throw new Error(
        `Browser host requested setup instead of starting: ${JSON.stringify(started.setup)}\nstderr:\n${host.stderr}`,
      );
    }
    expect(host.hello).toEqual(started.hello);
    expect(started.hello.protocolVersion).toBe(BROWSER_HOST_PROTOCOL_VERSION);
    expect(started.hello.environmentId).toBe(environmentId);
    expect(started.hello.hostVersion).toBe("0.1.0-test");
    expect(started.hello.browserVersion).toBe(BROWSER_VERSION);
    expect(started.hello.platform).toBe(process.platform);
    expect(started.hello.arch).toBe(process.arch === "ia32" ? "x64" : process.arch);
    expect(started.hello.serverEpoch).toBe("test-epoch");
    expect(started.hello.supportedOperations).toEqual([...BROWSER_AUTOMATION_SERVER_OPERATIONS]);
  }, 240_000);

  afterAll(async () => {
    if (host && host.groupAlive()) {
      await host.stop().catch(() => undefined);
      if (host.groupAlive()) signalGroup(host.child.pid!, "SIGKILL");
    }
    await new Promise<void>((resolveClose) => {
      if (!server) return resolveClose();
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
    if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true });
  });

  it("runs the full headless browser workflow and cleans up artifacts", async () => {
    const initial = browserAutomationStatusSchema.parse(await host.request("status", {}));
    expect(initial).toMatchObject({
      environmentId,
      chatId,
      available: true,
      tabId: null,
      tabs: [],
      defaultProfileId: "default",
    });
    expect(initial.profiles?.map((profile) => profile.id)).toEqual(
      expect.arrayContaining(["default", "incognito"]),
    );

    const opened = browserAutomationStatusSchema.parse(
      await host.request("open", { url: `${baseUrl}/`, reuseExistingTab: false }),
    );
    const tabId = opened.tabId!;
    expect(tabId).toMatch(/^btb_[0-9a-f]{8,16}$/);
    expect(opened.url).toBe(`${baseUrl}/`);
    expect(opened.title).toBe("Browser Host Test");
    expect(opened.control).toMatchObject({ owner: "agent", ownedByCaller: true, generation: 1 });
    expect(opened.profiles?.find((profile) => profile.id === "incognito")?.incognito).toBe(true);

    const snapshot = browserAutomationSnapshotSchema.parse(
      await host.request("snapshot", {}, { tabId }),
    );
    expect(snapshot.tabId).toBe(tabId);
    expect(snapshot.url).toBe(`${baseUrl}/`);
    expect(snapshot.title).toBe("Browser Host Test");
    expect(snapshot.visibleText).toContain("Hello Sprout");
    expect(snapshot.visibleText).toContain("••••••••");
    expect(snapshot.visibleText).not.toContain("super-secret-pw");
    expect(snapshot.visibleText).not.toContain("TOP_SECRET_DATA_PAYLOAD");
    expect(snapshot.visibleText).not.toContain("MARKER_PIXEL_DATA_PAYLOAD");
    const tree = String(snapshot.accessibilityTree);
    expect(tree).toContain("Hello Sprout");
    expect(tree).toContain("browser-");
    expect(tree).not.toContain("super-secret-pw");
    expect(tree).not.toContain("TOP_SECRET_DATA_PAYLOAD");
    expect(tree).not.toContain("MARKER_PIXEL_DATA_PAYLOAD");
    expect(snapshot.screenshot.mimeType).toBe("image/png");
    expect(snapshot.screenshot.width).toBeGreaterThan(0);
    expect(Buffer.from(snapshot.screenshot.data, "base64").subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    expect(snapshot.actionTimeline.at(-1)).toMatchObject({
      action: "snapshot",
      status: "succeeded",
    });

    const metadataResult = await host.request("snapshot", { pixelsRequired: false }, { tabId });
    expect(browserAutomationSnapshotSchema.safeParse(metadataResult).success).toBe(false);
    const metadataSnapshot = browserAutomationSnapshotMetadataSchema.parse(metadataResult);
    expect(metadataSnapshot.screenshot.width).toBeGreaterThan(0);
    const freshTree = String(metadataSnapshot.accessibilityTree);
    const refMatch = /textbox "Name"[^\n]*\[ref=(browser-[^\]]+)\]/.exec(freshTree);
    expect(refMatch?.[1]).toBeTruthy();
    const nameRef = refMatch![1]!;

    await host.request(
      "type",
      { locator: `aria-ref=${nameRef}`, text: "Ada", clear: true },
      { tabId },
    );
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#name').value" },
        { tabId },
      ),
    ).toBe("Ada");

    const clickPoint = (await host.request("click", { locator: "#button" }, { tabId })) as {
      x: number;
      y: number;
    };
    expect(clickPoint.x).toBeGreaterThan(0);
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#clicked').textContent" },
        { tabId },
      ),
    ).toBe("1");

    await host.request("hover", { locator: "#button" }, { tabId });
    await host.request("press", { key: "Tab" }, { tabId });
    expect(await host.request("evaluate", { expression: "1 + 2" }, { tabId })).toBe(3);
    expect(
      await host.request(
        "evaluate",
        { expression: "Promise.resolve('async-value')", awaitPromise: true },
        { tabId },
      ),
    ).toBe("async-value");
    expect(
      await host
        .request("evaluate", { expression: "'x'.repeat(70000)" }, { tabId, timeoutMs: 10_000 })
        .catch((cause: HostRequestError) => cause.tag),
    ).toBe("BrowserAutomationResultTooLargeError");

    const selected = (await host.request(
      "select",
      { locator: "#choice", values: ["b"] },
      { tabId },
    )) as { selected: string[] };
    expect(selected).toEqual({ selected: ["b"] });

    await host.request("scroll", { deltaY: 800 }, { tabId });
    const scrolledTo = await poll(
      () =>
        host.request("evaluate", { expression: "window.scrollY" }, { tabId }) as Promise<number>,
      (value) => value > 100,
      3_000,
    ).catch((cause) => {
      throw new Error(
        `Scroll did not move the page: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });
    expect(scrolledTo).toBeGreaterThan(100);
    await host.request("scroll", { locator: "#bottom", deltaY: 100 }, { tabId });

    await host.request("drag", { source: "#drag-source", target: "#drop" }, { tabId });
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#drop').textContent" },
        { tabId },
      ),
    ).toBe("dropped");

    const uploadPath = join(runtimeRoot, "upload-me.txt");
    await writeFile(uploadPath, "upload-content");
    await host.request("upload", { locator: "#file", paths: [uploadPath] }, { tabId });
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#file').files[0]?.name" },
        { tabId },
      ),
    ).toBe("upload-me.txt");

    await host.request(
      "upload",
      {
        locator: "#file",
        files: [
          {
            name: "remote-upload.txt",
            mimeType: "text/plain",
            dataBase64: Buffer.from("remote-content").toString("base64"),
          },
        ],
      },
      { tabId },
    );
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#file').files[0]?.name" },
        { tabId },
      ),
    ).toBe("remote-upload.txt");
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#file').files[0]?.text()" },
        { tabId },
      ),
    ).toBe("remote-content");

    await host.request("click", { locator: "#file" }, { tabId });
    const chooserStatus = browserAutomationStatusSchema.parse(
      await poll(
        () => host.request("status", {}, { tabId }),
        (value) => browserAutomationStatusSchema.parse(value).fileChooser !== null,
        5_000,
      ),
    );
    expect(chooserStatus.fileChooser).toMatchObject({ multiple: true });
    await host.request(
      "upload",
      {
        files: [
          {
            name: "chooser-upload.txt",
            dataBase64: Buffer.from("chooser-content").toString("base64"),
          },
        ],
      },
      { tabId },
    );
    expect(
      await host.request(
        "evaluate",
        { expression: "document.querySelector('#file').files[0]?.name" },
        { tabId },
      ),
    ).toBe("chooser-upload.txt");

    await host.request("click", { locator: "#download" }, { tabId });
    const downloadStatus = browserAutomationStatusSchema.parse(
      await poll(
        () => host.request("status", {}, { tabId }),
        (value) => (browserAutomationStatusSchema.parse(value).downloads?.length ?? 0) > 0,
        10_000,
      ),
    );
    const download = downloadStatus.downloads![0]!;
    expect(download.fileName).toBe("hello.txt");
    expect(download.path.startsWith(join(runtimeRoot, "downloads"))).toBe(true);
    expect(await readFile(download.path, "utf8")).toBe("download-body");

    const clickPrompt = await host.request("click", { locator: "#prompt" }, { tabId });
    expect(clickPrompt).toBeTruthy();
    const dialogStatus = browserAutomationStatusSchema.parse(
      await poll(
        () => host.request("status", {}, { tabId }),
        (value) => browserAutomationStatusSchema.parse(value).dialog !== null,
        5_000,
      ),
    );
    expect(dialogStatus.dialog).toMatchObject({
      type: "prompt",
      message: "Name?",
      defaultValue: "initial",
    });
    await expect(host.request("click", { locator: "#button" }, { tabId })).rejects.toMatchObject({
      tag: "BrowserAutomationControlInterruptedError",
    });
    await host.request(
      "dialog",
      { dialogId: dialogStatus.dialog!.dialogId, accept: true, promptText: "Grace" },
      { tabId },
    );
    expect(await host.request("evaluate", { expression: "window.__answer" }, { tabId })).toBe(
      "Grace",
    );

    await host.request(
      "navigate",
      { url: `${baseUrl}/auth`, readiness: "domContentLoaded" },
      { tabId },
    );
    const authStatus = browserAutomationStatusSchema.parse(
      await poll(
        () => host.request("status", {}, { tabId }),
        (value) => {
          const dialog = browserAutomationStatusSchema.parse(value).dialog;
          return dialog?.authChallengeId !== undefined;
        },
        8_000,
      ),
    );
    expect(authStatus.dialog?.type).toBe("auth");
    expect(authStatus.dialog?.message).toContain("Sprout Test");
    await host.request(
      "dialog",
      {
        dialogId: authStatus.dialog!.dialogId,
        authChallengeId: authStatus.dialog!.authChallengeId,
        accept: false,
      },
      { tabId },
    );

    const resized = (await host.request(
      "resize",
      { mode: "preset", preset: "iphone-14-pro-max" },
      { tabId },
    )) as { tabId: string; setting: unknown; viewport?: unknown };
    expect(resized.tabId).toBe(tabId);
    expect(resized.setting).toBeTruthy();
    const color = (await host.request("setColorScheme", { colorScheme: "dark" }, { tabId })) as {
      tabId: string;
      colorScheme: string;
    };
    expect(color).toEqual({ tabId, colorScheme: "dark" });

    await host.request("navigate", { url: `${baseUrl}/`, readiness: "load" }, { tabId });
    await host
      .request("waitFor", { selector: "#bottom", text: "Second", timeoutMs: 2_000 }, { tabId })
      .then(
        () => {
          throw new Error("waitFor should not resolve.");
        },
        (cause: HostRequestError) => expect(cause.tag).toBe("BrowserAutomationTimeoutError"),
      );
    await host.request(
      "waitFor",
      { locator: "#bottom", text: "Bottom text", timeoutMs: 5_000 },
      { tabId },
    );
    await host.request("waitFor", { urlIncludes: "/", timeoutMs: 2_000 }, { tabId });
    const closedPortServer = createServer();
    const closedPort = await listen(closedPortServer);
    await new Promise<void>((resolveClose) => closedPortServer.close(() => resolveClose()));
    const failedNav = browserAutomationStatusSchema.parse(
      await host.request(
        "navigate",
        { url: `http://127.0.0.1:${closedPort}/`, readiness: "load", timeoutMs: 5_000 },
        { tabId },
      ),
    );
    expect(failedNav.loadError).toMatchObject({ code: -102 });

    const stale = await host
      .request("click", { locator: `aria-ref=${nameRef}` }, { tabId })
      .catch((cause: HostRequestError) => cause);
    expect(stale).toBeInstanceOf(HostRequestError);
    expect(stale).toMatchObject({
      tag: "BrowserAutomationInvalidSelectorError",
      detail: { staleRef: true },
    });

    const invalidSelector = await host
      .request("click", { selector: "div[" }, { tabId })
      .catch((cause: HostRequestError) => cause);
    expect(invalidSelector).toMatchObject({ tag: "BrowserAutomationInvalidSelectorError" });
    const badInput = await host
      .request("click", { selector: "#button", locator: "#button" }, { tabId })
      .catch((cause: HostRequestError) => cause);
    expect(badInput).toMatchObject({ tag: "BrowserAutomationExecutionError" });

    const second = browserAutomationStatusSchema.parse(
      await host.request("navigate", { url: `${baseUrl}/page2`, readiness: "load" }, { tabId }),
    );
    expect(second.title).toBe("Second Page");
    expect(second.tabId).toBe(tabId);

    const userAgent = (await host.request(
      "evaluate",
      { expression: "navigator.userAgent" },
      { tabId },
    )) as string;
    expect(userAgent).toContain("Chrome/");
    expect(userAgent).not.toContain("HeadlessChrome");

    await host.request("navigate", { url: `${baseUrl}/`, readiness: "load" }, { tabId });
    const recordingStarted = browserAutomationRecordingStatusSchema.parse(
      await host.request("recordingStart", {}, { tabId }),
    );
    expect(recordingStarted.recording).toBe(true);
    expect(recordingStarted.tabId).toBe(tabId);
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
    const artifact = browserAutomationRecordingArtifactSchema.parse(
      await host.request("recordingStop", {}, { tabId }),
    );
    expect(artifact.tabId).toBe(tabId);
    expect(artifact.path.startsWith(join(runtimeRoot, "recordings"))).toBe(true);
    expect(artifact.sizeBytes).toBeGreaterThan(0);
    expect(["video/webm", "video/mp4"]).toContain(artifact.mimeType);
    expect((await readFile(artifact.path)).length).toBe(artifact.sizeBytes);

    await host.request("evaluate", {
      expression: "localStorage.setItem('secret', 'first-tab'); document.cookie = 'c=first'",
      tabId,
    });
    const isolated = browserAutomationStatusSchema.parse(
      await host.request("open", { url: `${baseUrl}/page2`, reuseExistingTab: false }),
    );
    const isolatedTabId = isolated.tabId!;
    expect(isolatedTabId).not.toBe(tabId);
    expect(
      await host.request(
        "evaluate",
        { expression: "localStorage.getItem('secret')" },
        { tabId: isolatedTabId },
      ),
    ).toBeNull();

    const incognitoA = browserAutomationStatusSchema.parse(
      await host.request("open", {
        url: `${baseUrl}/`,
        reuseExistingTab: false,
        profileId: "incognito",
      }),
    );
    await host.request(
      "evaluate",
      { expression: "localStorage.setItem('incognito-secret', 'only-a')" },
      { tabId: incognitoA.tabId! },
    );
    const incognitoB = browserAutomationStatusSchema.parse(
      await host.request("open", {
        url: `${baseUrl}/`,
        reuseExistingTab: false,
        profileId: "incognito",
      }),
    );
    expect(
      await host.request(
        "evaluate",
        { expression: "localStorage.getItem('incognito-secret')" },
        { tabId: incognitoB.tabId! },
      ),
    ).toBeNull();
    await host.request("close", {}, { tabId: incognitoA.tabId! });
    await host.request("close", {}, { tabId: incognitoB.tabId! });

    const persistentA = browserAutomationStatusSchema.parse(
      await host.request("open", {
        url: `${baseUrl}/`,
        reuseExistingTab: false,
        profileId: "default",
      }),
    );
    const persistentTabA = persistentA.tabId!;
    await host.request(
      "evaluate",
      { expression: "localStorage.setItem('persist', 'kept')" },
      { tabId: persistentTabA },
    );
    await host.request("close", {}, { tabId: persistentTabA });
    const persistentB = browserAutomationStatusSchema.parse(
      await host.request("open", {
        url: `${baseUrl}/`,
        reuseExistingTab: false,
        profileId: "default",
      }),
    );
    expect(
      await host.request(
        "evaluate",
        { expression: "localStorage.getItem('persist')" },
        { tabId: persistentB.tabId! },
      ),
    ).toBe("kept");

    const closed = await host.request("close", {}, { tabId: isolatedTabId });
    expect(closed).toBeNull();
    const afterClosed = await host
      .request("status", {}, { tabId: isolatedTabId })
      .catch((cause: HostRequestError) => cause);
    expect(afterClosed).toMatchObject({ tag: "BrowserAutomationTabNotFoundError" });

    const finalStatus = browserAutomationStatusSchema.parse(await host.request("status", {}));
    for (const tab of finalStatus.tabs ?? []) {
      if (tab.tabId === tabId) continue;
      await host.request("close", {}, { tabId: tab.tabId });
    }
    await host.request("close", {}, { tabId });

    const privateAddress = Object.values(networkInterfaces())
      .flat()
      .find(
        (entry) =>
          entry?.family === "IPv4" &&
          !entry.internal &&
          (entry.address.startsWith("10.") ||
            entry.address.startsWith("192.168.") ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)),
      )?.address;
    if (privateAddress) {
      const port = new URL(baseUrl).port;
      const privateTab = browserAutomationStatusSchema.parse(
        await host.request("open", {
          url: `http://${privateAddress}:${port}/page2`,
          reuseExistingTab: false,
        }),
      );
      expect(privateTab.url).toBe(`http://${privateAddress}:${port}/page2`);
      expect(privateTab.title).toBe("Second Page");
      await host.request("close", {}, { tabId: privateTab.tabId! });
    }

    const exit = await host.stop();
    expect(exit).toEqual({ code: 0, signal: null });

    await poll(
      () => Promise.resolve(host.groupAlive()),
      (alive) => !alive,
      5_000,
    ).catch(() => {});
    expect(host.groupAlive()).toBe(false);

    expect(existsSync(join(runtimeRoot, "downloads"))).toBe(false);
    expect(existsSync(join(runtimeRoot, "recordings"))).toBe(false);
    expect(existsSync(artifact.path)).toBe(false);
    expect(existsSync(download.path)).toBe(false);
    expect(host.stderr).toContain("browser_host.tab_opened");
  }, 150_000);

  it("starts lazily, restarts, stops and cleans its runtime scope through the local supervisor", async () => {
    const scopeRoot = await mkdtemp(join(tmpdir(), "sprout-browser-supervisor-it-"));
    const client = createLocalBrowserHostClient({
      environmentId,
      runtimeRoot: scopeRoot,
      executablePath: binary.executable,
      sandboxDisabled: true,
      entryPath: entry,
      hostVersion: "0.2.0-test",
      serverEpoch: "test-epoch",
      autoInstall: false,
      stopTimeoutMs: 10_000,
    });
    const makeRequest = (
      requestId: string,
      operation: BrowserAutomationOperation,
      input: unknown,
    ) =>
      browserAutomationRequestSchema.parse({
        requestId,
        environmentId,
        chatId,
        agentSessionId,
        generation: 1,
        serverEpoch: "test-epoch",
        operation,
        input,
        timeoutMs: 15_000,
      });
    try {
      expect(client.running).toBe(false);
      const status = await client.request(makeRequest("sup-1", "status", {}));
      expect(client.running).toBe(true);
      expect(client.currentHello).toMatchObject({
        environmentId,
        browserVersion: BROWSER_VERSION,
        hostVersion: "0.2.0-test",
      });
      expect(client.supportedOperations).toEqual([...BROWSER_AUTOMATION_SERVER_OPERATIONS]);
      expect(browserAutomationStatusSchema.parse(status)).toMatchObject({ tabId: null });

      const opened = browserAutomationStatusSchema.parse(
        await client.request(
          makeRequest("sup-2", "open", { url: `${baseUrl}/`, reuseExistingTab: false }),
        ),
      );
      expect(opened.tabId).toBeTruthy();
      const hello = await client.restart();
      expect(hello.environmentId).toBe(environmentId);
      const afterRestart = browserAutomationStatusSchema.parse(
        await client.request(makeRequest("sup-3", "status", {})),
      );
      expect(afterRestart.tabs).toEqual([]);
      await client.cleanupRuntimeScope();
      expect(client.running).toBe(false);
      expect(existsSync(scopeRoot)).toBe(false);
      await client.close();
      await expect(client.request(makeRequest("sup-4", "status", {}))).rejects.toMatchObject({
        _tag: "BrowserAutomationRemoteUnavailableError",
      });
    } finally {
      await client.close().catch(() => undefined);
      await rm(scopeRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("browser data payload helper", () => {
  it("strips data URL payloads but keeps media type", () => {
    expect(withoutDataPayload("data:text/plain,secret")).toBe("data:text/plain,…");
    expect(withoutDataPayload("data:image/png;base64,AAAA")).toBe("data:image/png,…");
    expect(withoutDataPayload("data:,secret")).toBe("data:,…");
    expect(withoutDataPayload("https://example.com/?x=data:text/plain,hi")).toBe(
      "https://example.com/?x=data:text/plain,hi",
    );
  });
});
