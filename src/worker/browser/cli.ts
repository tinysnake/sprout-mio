import { createInterface } from "node:readline";
import {
  BROWSER_HOST_SETUP_COMMAND,
  browserHostCapabilitySchema,
  type BrowserHostCapability,
  type BrowserHostCapabilityReason,
} from "../../contracts/browser-host";
import { readIdentity, type Identity } from "../identity";
import {
  BrowserInstallError,
  installBrowserHost,
  loadBrowserManifest,
  recordBrowserInstallFailure,
  repairBrowserHost,
  uninstallBrowserHost,
} from "./installer";
import {
  probeBrowserHost,
  type BrowserHostProbeOptions,
  type BrowserHostProbeResult,
} from "./status";

export interface BrowserCommandIo {
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
}

export interface BrowserCommandOptions {
  readonly stateDir: string;
  readonly manifest?: string;
  readonly json: boolean;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly probeOptions?: Partial<Omit<BrowserHostProbeOptions, "stateDir">>;
  readonly platform?: "darwin" | "linux" | "win32";
  readonly arch?: "arm64" | "x64";
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly io: BrowserCommandIo;
  readonly server?: string;
}

function defaultIo(): BrowserCommandIo {
  return { stdout: process.stdout, stderr: process.stderr };
}

function manifestSourceFor(options: {
  readonly manifest?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly server?: string;
}): string | null {
  if (options.manifest) return options.manifest;
  const env = options.env ?? process.env;
  if (env.SPROUT_BROWSER_HOST_MANIFEST) return env.SPROUT_BROWSER_HOST_MANIFEST;
  if (options.server) return `${options.server.replace(/\/$/, "")}/api/browser-host/manifest`;
  return null;
}

async function serverFromStateDir(stateDir: string): Promise<string | undefined> {
  try {
    const identity: Identity = await readIdentity(stateDir);
    return identity.server;
  } catch {
    return undefined;
  }
}

export function statusReport(probe: BrowserHostProbeResult): {
  readonly capability: BrowserHostCapability;
  readonly installed: BrowserHostProbeResult["installed"] | null;
  readonly setup: BrowserHostProbeResult["setup"];
} {
  return {
    capability: probe.capability,
    installed: probe.installed
      ? {
          version: probe.installed.version,
          protocolVersion: probe.installed.protocolVersion,
          hostPackage: probe.installed.hostPackage,
          browser: probe.installed.browser,
          installedAt: probe.installed.installedAt,
        }
      : null,
    setup: probe.setup,
  };
}

function writeStatus(
  report: ReturnType<typeof statusReport>,
  io: BrowserCommandIo,
  json: boolean,
): void {
  if (json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const { capability, installed, setup } = report;
  const lines = [
    `BrowserHost: ${capability.state}${capability.reason ? ` (${capability.reason})` : ""}`,
    capability.message ? `Message: ${capability.message}` : null,
    installed
      ? `Host: ${installed.hostPackage.version} (sha256 ${installed.hostPackage.sha256})`
      : null,
    installed
      ? `Chromium: ${installed.browser.version} ${installed.browser.platform}-${installed.browser.arch} (sha256 ${installed.browser.sha256})`
      : null,
    setup ? `Setup: ${setup.command} (${setup.need})` : null,
  ].filter((line): line is string => line !== null);
  io.stdout.write(`${lines.join("\n")}\n`);
}

async function writeInstallError(
  error: unknown,
  io: BrowserCommandIo,
  json: boolean,
  stateDir: string,
  probeOptions: Partial<Omit<BrowserHostProbeOptions, "stateDir">> | undefined,
): Promise<void> {
  const reason: BrowserHostCapabilityReason =
    error instanceof BrowserInstallError ? error.reason : "install_failed";
  const message = error instanceof Error ? error.message : String(error);
  const probe = await probeBrowserHost({
    stateDir,
    ...(probeOptions ?? {}),
  }).catch(() => null);
  if (probe?.capability.state !== "ready")
    await recordBrowserInstallFailure(stateDir, reason, message);
  if (json) {
    io.stdout.write(`${JSON.stringify({ ok: false, error: { reason, message } }, null, 2)}\n`);
  } else {
    io.stderr.write(`${message}\n`);
  }
}

export async function runBrowserCommand(
  command: "install" | "status" | "setup" | "uninstall",
  options: BrowserCommandOptions,
): Promise<number> {
  const io = options.io ?? defaultIo();
  const probeOptions: BrowserHostProbeOptions = {
    stateDir: options.stateDir,
    ...(options.probeOptions ?? {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.arch ? { arch: options.arch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
  };
  if (command === "status") {
    const probe = await probeBrowserHost(probeOptions);
    writeStatus(statusReport(probe), io, options.json);
    return 0;
  }
  if (command === "uninstall") {
    try {
      await uninstallBrowserHost(options.stateDir);
      if (options.json) io.stdout.write(`${JSON.stringify({ ok: true, state: "uninstalled" })}\n`);
      else io.stdout.write("BrowserHost uninstalled.\n");
      return 0;
    } catch (error) {
      await writeInstallError(error, io, options.json, options.stateDir, options.probeOptions);
      return 1;
    }
  }
  const explicitManifest = manifestSourceFor({
    manifest: options.manifest,
    server: options.server ?? (await serverFromStateDir(options.stateDir)),
  });
  let source = explicitManifest;
  if (!source) {
    const message =
      "A BrowserHost install manifest is required: pass --manifest <url-or-file> or set SPROUT_BROWSER_HOST_MANIFEST.";
    await writeInstallError(
      new BrowserInstallError("install_failed", message),
      io,
      options.json,
      options.stateDir,
      options.probeOptions,
    );
    return 1;
  }
  try {
    const initial = await probeBrowserHost(probeOptions);
    if (command === "setup" && initial.capability.state === "ready" && !options.manifest) {
      writeStatus(statusReport(initial), io, options.json);
      return 0;
    }
    const manifest = await loadBrowserManifest(source, options.fetch);
    if (command === "install") {
      await installBrowserHost({
        stateDir: options.stateDir,
        manifest,
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.arch ? { arch: options.arch } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
      });
    } else {
      await repairBrowserHost({
        stateDir: options.stateDir,
        manifest,
        ...(options.platform ? { platform: options.platform } : {}),
        ...(options.arch ? { arch: options.arch } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
      });
    }
    const probe = await probeBrowserHost(probeOptions);
    writeStatus(statusReport(probe), io, options.json);
    if (probe.capability.state === "ready") return 0;
    io.stderr.write(
      `BrowserHost is not ready: ${probe.capability.message ?? probe.capability.reason}\n`,
    );
    return probe.setup && probe.setup.command === BROWSER_HOST_SETUP_COMMAND ? 2 : 1;
  } catch (error) {
    await writeInstallError(error, io, options.json, options.stateDir, options.probeOptions);
    return 1;
  }
}

export interface InitBrowserOptions {
  readonly stateDir: string;
  readonly server: string;
  readonly installRequested: boolean;
  readonly isTTY: boolean;
  readonly manifest?: string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: Pick<NodeJS.WriteStream, "write">;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly probeOptions?: Partial<Omit<BrowserHostProbeOptions, "stateDir">>;
  readonly platform?: "darwin" | "linux" | "win32";
  readonly arch?: "arm64" | "x64";
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function askInstallBrowser(
  input: NodeJS.ReadableStream,
  output: Pick<NodeJS.WriteStream, "write">,
): Promise<boolean> {
  return new Promise<boolean>((resolveAnswer) => {
    output.write("BrowserHost is not installed. Install it now? [y/N] ");
    const reader = createInterface({ input, crlfDelay: Infinity });
    let answered = false;
    const finish = (answer: boolean) => {
      if (answered) return;
      answered = true;
      reader.close();
      resolveAnswer(answer);
    };
    reader.once("line", (line) => {
      const normalized = line.trim().toLowerCase();
      finish(normalized === "y" || normalized === "yes");
    });
    reader.once("close", () => finish(false));
  });
}

export async function maybeInstallBrowserAfterInit(
  options: InitBrowserOptions,
): Promise<BrowserHostCapability> {
  const io = {
    stdout: process.stdout,
    stderr: process.stderr,
  };
  const output = options.output ?? io.stdout;
  const probeOptions: BrowserHostProbeOptions = {
    stateDir: options.stateDir,
    ...(options.probeOptions ?? {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.arch ? { arch: options.arch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
  };
  const initial = await probeBrowserHost(probeOptions);
  if (initial.capability.state === "ready") {
    output.write(`BrowserHost: ready\n`);
    return initial.capability;
  }
  const offerInstall =
    initial.capability.state === "missing" ||
    (initial.capability.state === "unavailable" &&
      ["install_failed", "version_mismatch", "checksum_mismatch", "protocol_mismatch"].includes(
        initial.capability.reason ?? "",
      ));
  if (!offerInstall) {
    output.write(
      `BrowserHost: ${initial.capability.state} (${initial.capability.reason}): ${initial.capability.message}\n`,
    );
    if (initial.setup)
      output.write(`Run \`${initial.setup.command}\` on this host to repair the prerequisite.\n`);
    return initial.capability;
  }
  let shouldInstall = options.installRequested;
  if (!shouldInstall) {
    if (options.isTTY && options.input) {
      shouldInstall = await askInstallBrowser(options.input, output);
    } else {
      output.write(
        "BrowserHost is not installed. Re-run init with --install-browser to install it non-interactively.\n",
      );
      return initial.capability;
    }
  }
  if (!shouldInstall) {
    output.write(
      `BrowserHost: ${initial.capability.state} (${initial.capability.reason}): ${initial.capability.message}\n`,
    );
    return initial.capability;
  }
  const source = manifestSourceFor({
    manifest: options.manifest,
    env: options.env,
    server: options.server,
  });
  if (!source) {
    const capability = browserHostCapabilitySchema.parse({
      state: "unavailable",
      reason: "install_failed",
      message: "A BrowserHost install manifest source is required to install it.",
    });
    output.write(`BrowserHost: unavailable (install_failed): ${capability.message}\n`);
    return capability;
  }
  try {
    const manifest = await loadBrowserManifest(source, options.fetch);
    await installBrowserHost({
      stateDir: options.stateDir,
      manifest,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.arch ? { arch: options.arch } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
    });
    const probe = await probeBrowserHost(probeOptions);
    if (probe.capability.state === "ready") output.write("BrowserHost installed and ready.\n");
    else
      output.write(
        `BrowserHost: ${probe.capability.state} (${probe.capability.reason}): ${probe.capability.message}\n`,
      );
    return probe.capability;
  } catch (error) {
    const reason: BrowserHostCapabilityReason =
      error instanceof BrowserInstallError ? error.reason : "install_failed";
    const message = error instanceof Error ? error.message : String(error);
    await recordBrowserInstallFailure(options.stateDir, reason, message, options.now);
    const capability = browserHostCapabilitySchema.parse({
      state: "unavailable",
      reason,
      message: message.slice(0, 500),
    });
    output.write(
      `BrowserHost: unavailable (${reason}): ${message}\nWorker registration remains active.\n`,
    );
    return capability;
  }
}

export { BROWSER_HOST_SETUP_COMMAND };
