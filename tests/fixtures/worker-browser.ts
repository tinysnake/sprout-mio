import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostInstallManifestSchema,
  type BrowserHostInstallManifest,
} from "../../src/contracts/browser-host";
import {
  browserArchiveKey,
  workerBrowserPaths,
  type WorkerBrowserArch,
  type WorkerBrowserPlatform,
} from "../../src/worker/browser/paths";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

export function createZip(entries: ReadonlyArray<{ path: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const checksum = crc32(entry.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    localParts.push(local, entry.data);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);
    offset += local.length + entry.data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export const fakeHostScript = `const { createInterface } = require("node:readline");
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
function arg(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const environmentId = arg("--environment-id");
const hostVersion = arg("--host-version");
const mode = process.env.FAKE_HOST_MODE || "ok";
const browserVersion = process.env.FAKE_BROWSER_VERSION || "1.0.0";
if (process.env.FAKE_HOST_STARTS) appendFileSync(process.env.FAKE_HOST_STARTS, String(process.pid) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
if (mode === "setup") {
  write({ type: "setup", setup: { need: "libraries", command: "sprout-worker browser setup" } });
  process.exit(0);
}
if (mode === "crash-before-hello") process.exit(2);
write({
  type: "hello",
  hello: {
    protocolVersion: 1,
    environmentId,
    hostVersion,
    browserVersion,
    platform: "linux",
    arch: "x64",
    supportedOperations: [
      "status", "open", "navigate", "snapshot", "click", "type", "press", "scroll",
      "evaluate", "waitFor", "recordingStart", "recordingStop", "resize", "setColorScheme",
      "dialog", "close", "upload", "hover", "select", "drag"
    ]
  }
});
const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === "shutdown") process.exit(0);
  if (message.type !== "request") return;
  const request = message.request;
  if (mode === "crash-on-request") process.exit(3);
  if (mode === "crash-once") {
    const marker = process.env.FAKE_CRASH_MARKER;
    if (marker && !existsSync(marker)) {
      writeFileSync(marker, "crashed");
      process.exit(3);
    }
  }
  if (mode === "error") {
    write({
      type: "response",
      response: {
        clientId: "fake-host",
        connectionId: "stdio",
        requestId: request.requestId,
        ok: false,
        error: { _tag: "BrowserAutomationExecutionError", message: "fake failure", detail: { reason: "nope" } }
      }
    });
    return;
  }
  write({
    type: "response",
    response: {
      clientId: "fake-host",
      connectionId: "stdio",
      requestId: request.requestId,
      ok: true,
      result: { fake: true, operation: request.operation, environmentId: request.environmentId }
    }
  });
});
`;

export interface ArtifactOptions {
  readonly origin: string;
  readonly hostVersion?: string;
  readonly hostContent?: string;
  readonly browserVersion?: string;
  readonly platform?: WorkerBrowserPlatform;
  readonly arch?: WorkerBrowserArch;
  readonly executableContent?: string;
  readonly hostSha256?: string;
  readonly browserSha256?: string;
  readonly protocolVersion?: number;
}

export function artifactFixture(options: ArtifactOptions): {
  manifest: BrowserHostInstallManifest;
  files: Readonly<Record<string, Buffer>>;
} {
  const hostVersion = options.hostVersion ?? "1.0.0";
  const browserVersion = options.browserVersion ?? "1.0.0";
  const platform = options.platform ?? "linux";
  const arch = options.arch ?? "x64";
  const hostPath = `/host-${hostVersion}.zip`;
  const browserPath = `/browser-${platform}-${arch}-${browserVersion}.zip`;
  const host = createZip([
    { path: "main.js", data: Buffer.from(options.hostContent ?? "// fake browser host package\n") },
    {
      path: "node_modules/playwright-core/package.json",
      data: Buffer.from('{"name":"playwright-core","version":"0.0.0"}'),
    },
    {
      path: "node_modules/playwright-core/index.js",
      data: Buffer.from("module.exports = {};"),
    },
  ]);
  const archiveKey = browserArchiveKey(platform, arch);
  if (!archiveKey) throw new Error(`No archive key for ${platform}-${arch}`);
  const executableName =
    platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  const browserZip = createZip([
    {
      path: `chrome-headless-shell-${archiveKey}/${executableName}`,
      data: Buffer.from(options.executableContent ?? "#!/bin/sh\n"),
    },
    {
      path: `chrome-headless-shell-${archiveKey}/libfake.txt`,
      data: Buffer.from("fake browser payload"),
    },
  ]);
  const browser = {
    platform,
    arch,
    version: browserVersion,
    url: `${options.origin}${browserPath}`,
    sha256: options.browserSha256 ?? sha256(browserZip),
  };
  const manifest = browserHostInstallManifestSchema.parse({
    protocolVersion: options.protocolVersion ?? BROWSER_HOST_PROTOCOL_VERSION,
    hostPackage: {
      version: hostVersion,
      url: `${options.origin}${hostPath}`,
      sha256: options.hostSha256 ?? sha256(host),
    },
    browsers: [browser],
  });
  return {
    manifest,
    files: {
      [hostPath]: host,
      [browserPath]: browserZip,
      ["/manifest.json"]: Buffer.from(JSON.stringify(manifest)),
    },
  };
}

export async function startArtifactServer(files: Record<string, Buffer>): Promise<{
  origin: string;
  url: (path: string) => string;
  server: Server;
  addFile: (path: string, body: Buffer) => void;
  close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    const body = files[path];
    if (!body) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    response.setHeader("content-type", "application/octet-stream");
    response.end(body);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server address unavailable");
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    url: (path) => `${origin}${path.startsWith("/") ? path : `/${path}`}`,
    server,
    addFile: (path, body) => {
      files[path.startsWith("/") ? path : `/${path}`] = body;
    },
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

export async function serveArtifactFixture(
  options: Omit<ArtifactOptions, "origin"> & { readonly origin?: string },
) {
  const server = await startArtifactServer({});
  const fixture = artifactFixture({ ...options, origin: server.origin });
  for (const [path, body] of Object.entries(fixture.files)) server.addFile(path, body);
  return { server, manifest: fixture.manifest, files: fixture.files };
}

export async function writeFakeHostInstall(
  stateDir: string,
  options: {
    readonly hostVersion?: string;
    readonly browserVersion?: string;
    readonly platform?: WorkerBrowserPlatform;
    readonly arch?: WorkerBrowserArch;
  } = {},
) {
  const hostVersion = options.hostVersion ?? "1.0.0";
  const browserVersion = options.browserVersion ?? "1.0.0";
  const platform = options.platform ?? "linux";
  const arch = options.arch ?? "x64";
  const paths = workerBrowserPaths(stateDir);
  const hostEntry = paths.hostEntry(hostVersion);
  const executable = paths.browserExecutable(platform, arch, browserVersion);
  await mkdir(dirname(hostEntry), { recursive: true, mode: 0o700 });
  await writeFile(hostEntry, fakeHostScript, { mode: 0o600 });
  await mkdir(dirname(executable), { recursive: true, mode: 0o700 });
  await writeFile(executable, "#!/bin/sh\n", { mode: 0o755 });
  const metadata = {
    version: 1,
    protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
    hostPackage: { version: hostVersion, sha256: "a".repeat(64) },
    browser: { platform, arch, version: browserVersion, sha256: "b".repeat(64) },
    installedAt: "2026-01-01T00:00:00.000Z",
  };
  await writeFile(paths.installedFile, JSON.stringify(metadata), { mode: 0o600 });
  return { paths, metadata, hostEntry, executable };
}

export async function waitFor<T>(
  check: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await check();
  while (!accept(last) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    last = await check();
  }
  if (!accept(last)) throw new Error("Timed out waiting for condition");
  return last;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function requestFixture(operation: string, overrides: Record<string, unknown> = {}) {
  return {
    requestId: "browser-host-req-1",
    environmentId: "env_abcdef01",
    chatId: "cnv_abcdef01",
    agentSessionId: "agent-1",
    generation: 1,
    serverEpoch: "epoch-1",
    operation,
    input: {},
    timeoutMs: 1_000,
    ...overrides,
  };
}

export { join };
