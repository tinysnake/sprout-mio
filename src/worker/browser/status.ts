import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import {
  BROWSER_HOST_CAPABILITY_MESSAGE_MAX_LENGTH,
  BROWSER_HOST_PROTOCOL_VERSION,
  BROWSER_HOST_SETUP_COMMAND,
  browserHostCapabilitySchema,
  type BrowserHostCapability,
  type BrowserHostSetup,
} from "../../contracts/browser-host";
import {
  browserExecutableName,
  workerBrowserPaths,
  workerBrowserFailureSchema,
  workerBrowserMetadataSchema,
  type WorkerBrowserArch,
  type WorkerBrowserPaths,
  type WorkerBrowserPlatform,
  type WorkerBrowserMetadata,
} from "./paths";

const execFileAsync = promisify(execFile);
const APP_SETUP_COMMAND = BROWSER_HOST_SETUP_COMMAND;
const USERNS_RESTRICTION_PATH = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const APPARMOR_PROFILE_PATH = "/etc/apparmor.d/sprout-chrome-headless-shell";
const MISSING_LIBRARY_LINE = /^\s*(\S+) => not found$/gm;
const LOADER_ERROR = /error while loading shared libraries: ([^:\s]+)/;

type RunCommand = (
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunCommand: RunCommand = async (command, args, timeoutMs) => {
  const result = await execFileAsync(command, [...args], {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
    windowsHide: true,
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

export async function missingLibrariesFor(
  executable: string,
  run: RunCommand = defaultRunCommand,
): Promise<ReadonlyArray<string>> {
  let versionOutput = "";
  try {
    const result = await run(executable, ["--version"], 5_000);
    versionOutput = `${result.stdout}\n${result.stderr}`;
  } catch (cause) {
    const error = cause as { stdout?: string; stderr?: string; message?: string };
    versionOutput = `${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message ?? ""}`;
  }
  const loaderError = LOADER_ERROR.exec(versionOutput)?.[1];
  if (loaderError === undefined) return [];
  let listedOutput = "";
  try {
    const result = await run("ldd", [executable], 5_000);
    listedOutput = `${result.stdout}\n${result.stderr}`;
  } catch (cause) {
    const error = cause as { stdout?: string; stderr?: string };
    listedOutput = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
  }
  const listed = [...listedOutput.matchAll(MISSING_LIBRARY_LINE)].map((match) => match[1]!);
  return listed.length > 0 ? listed : [loaderError];
}

function defaultSandboxBlocked(restrictionPath: string, profilePath: string): boolean {
  try {
    if (readFileSync(restrictionPath, "utf8").trim() !== "1") return false;
  } catch {
    return false;
  }
  try {
    accessSync(profilePath, fsConstants.F_OK);
    return false;
  } catch {
    return true;
  }
}

function boundedMessage(message: string): string {
  return message.length <= BROWSER_HOST_CAPABILITY_MESSAGE_MAX_LENGTH
    ? message
    : `${message.slice(0, BROWSER_HOST_CAPABILITY_MESSAGE_MAX_LENGTH - 1)}…`;
}

function capability(
  state: BrowserHostCapability["state"],
  reason: BrowserHostCapability["reason"],
  message: string | null,
): BrowserHostCapability {
  return browserHostCapabilitySchema.parse({
    state,
    reason,
    message: message === null ? null : boundedMessage(message),
  });
}

export interface BrowserHostProbeOptions {
  readonly stateDir: string;
  readonly platform?: WorkerBrowserPlatform;
  readonly arch?: WorkerBrowserArch;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly uid?: number | null;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly now?: () => number;
  readonly sandboxBlocked?: () => boolean;
  readonly missingLibraries?: (executable: string) => Promise<ReadonlyArray<string>>;
}

export interface BrowserHostProbeResult {
  readonly capability: BrowserHostCapability;
  readonly installed: WorkerBrowserMetadata | null;
  readonly paths: WorkerBrowserPaths;
  readonly hostEntryPath: string | null;
  readonly browserExecutablePath: string | null;
  readonly setup: BrowserHostSetup | null;
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === "EPERM");
  }
}

type LockOwner = { readonly pid: number; readonly at: number };

async function readLockOwner(paths: WorkerBrowserPaths): Promise<LockOwner | null | "invalid"> {
  try {
    const raw = await readFile(`${paths.installLock}/owner.json`, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown };
    if (
      typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.at === "number"
    )
      return { pid: parsed.pid, at: parsed.at };
    return "invalid";
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      try {
        await stat(paths.installLock);
        return "invalid";
      } catch {
        return null;
      }
    }
    return "invalid";
  }
}

export async function installLockActive(
  paths: WorkerBrowserPaths,
  options: Pick<BrowserHostProbeOptions, "isProcessAlive" | "now"> = {},
): Promise<boolean> {
  const owner = await readLockOwner(paths);
  if (owner === null) return false;
  if (owner === "invalid") return true;
  const alive = (options.isProcessAlive ?? defaultProcessAlive)(owner.pid);
  if (alive) return true;
  const now = (options.now ?? Date.now)();
  return now - owner.at < 60_000;
}

export async function readInstalledMetadata(
  paths: WorkerBrowserPaths,
): Promise<WorkerBrowserMetadata | null> {
  try {
    const parsed = workerBrowserMetadataSchema.safeParse(
      JSON.parse(await readFile(paths.installedFile, "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function readFailureStatus(
  paths: WorkerBrowserPaths,
): Promise<ReturnType<typeof workerBrowserFailureSchema.parse> | null> {
  try {
    const parsed = workerBrowserFailureSchema.safeParse(
      JSON.parse(await readFile(paths.statusFile, "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function isExecutableFile(path: string, platform: WorkerBrowserPlatform): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && (platform === "win32" || (info.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

export async function probeBrowserHost(
  options: BrowserHostProbeOptions,
): Promise<BrowserHostProbeResult> {
  const platform = options.platform ?? (process.platform as WorkerBrowserPlatform);
  const arch = options.arch ?? (process.arch as WorkerBrowserArch);
  const paths = workerBrowserPaths(options.stateDir);
  const unsupported = (
    reason: "unsupported_platform" | "unsupported_arch",
    message: string,
  ): BrowserHostProbeResult => ({
    capability: capability("missing", reason, message),
    installed: null,
    paths,
    hostEntryPath: null,
    browserExecutablePath: null,
    setup: null,
  });
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32")
    return unsupported(
      "unsupported_platform",
      `BrowserHost does not support platform ${platform}.`,
    );
  if (arch !== "arm64" && arch !== "x64")
    return unsupported("unsupported_arch", `BrowserHost does not support architecture ${arch}.`);
  if (
    await installLockActive(paths, {
      ...(options.isProcessAlive ? { isProcessAlive: options.isProcessAlive } : {}),
      ...(options.now ? { now: options.now } : {}),
    })
  ) {
    return {
      capability: capability(
        "installing",
        "install_in_progress",
        "BrowserHost install is in progress.",
      ),
      installed: null,
      paths,
      hostEntryPath: null,
      browserExecutablePath: null,
      setup: null,
    };
  }
  const failure = await readFailureStatus(paths);
  if (failure) {
    return {
      capability: capability("unavailable", failure.reason, failure.message),
      installed: null,
      paths,
      hostEntryPath: null,
      browserExecutablePath: null,
      setup: null,
    };
  }
  const installed = await readInstalledMetadata(paths);
  const unavailable = (
    reason: BrowserHostCapability["reason"],
    message: string,
    setup: BrowserHostSetup | null = null,
  ): BrowserHostProbeResult => ({
    capability: capability("unavailable", reason, message),
    installed,
    paths,
    hostEntryPath: installed ? paths.hostEntry(installed.hostPackage.version) : null,
    browserExecutablePath: installed
      ? paths.browserExecutable(
          installed.browser.platform,
          installed.browser.arch,
          installed.browser.version,
        )
      : null,
    setup,
  });
  if (!installed) {
    return {
      capability: capability(
        "missing",
        "not_installed",
        "BrowserHost is not installed. Run `sprout-worker browser install` to install it.",
      ),
      installed: null,
      paths,
      hostEntryPath: null,
      browserExecutablePath: null,
      setup: null,
    };
  }
  if (installed.protocolVersion !== BROWSER_HOST_PROTOCOL_VERSION)
    return unavailable(
      "protocol_mismatch",
      `BrowserHost speaks protocol ${installed.protocolVersion}, expected ${BROWSER_HOST_PROTOCOL_VERSION}.`,
    );
  const hostEntryPath = paths.hostEntry(installed.hostPackage.version);
  const browserExecutablePath = paths.browserExecutable(
    installed.browser.platform,
    installed.browser.arch,
    installed.browser.version,
  );
  if (installed.browser.platform !== platform || installed.browser.arch !== arch)
    return unavailable(
      "unsupported_platform",
      `BrowserHost is installed for ${installed.browser.platform}-${installed.browser.arch}, not ${platform}-${arch}.`,
    );
  try {
    const info = await stat(hostEntryPath);
    if (!info.isFile()) throw new Error("not a file");
  } catch {
    return unavailable(
      "install_failed",
      "The installed BrowserHost package is missing. Run `sprout-worker browser install` again.",
    );
  }
  if (!(await isExecutableFile(browserExecutablePath, platform))) {
    return unavailable(
      "install_failed",
      `The installed Chromium executable is missing: ${browserExecutablePath}. Run \`sprout-worker browser install\` again.`,
    );
  }
  const env = options.env ?? process.env;
  const sandboxDisabled = env.SPROUT_BROWSER_SANDBOX === "0";
  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
  if (uid === 0 && !sandboxDisabled) {
    return unavailable(
      "sandbox_unavailable",
      "Sprout's browser host is running as root; Chrome's sandbox cannot start. Run Sprout as a nonroot user, or explicitly set SPROUT_BROWSER_SANDBOX=0 in the browser host environment to disable Chrome's sandbox. `sprout-worker browser setup` cannot fix root sandboxing.",
      { need: "sandbox", command: APP_SETUP_COMMAND },
    );
  }
  const blocked =
    options.sandboxBlocked?.() ??
    (platform === "linux"
      ? defaultSandboxBlocked(USERNS_RESTRICTION_PATH, APPARMOR_PROFILE_PATH)
      : false);
  if (platform === "linux" && !sandboxDisabled && blocked) {
    return unavailable(
      "sandbox_unavailable",
      `This host blocks Chrome's sandbox (AppArmor unprivileged user namespaces). Run \`${APP_SETUP_COMMAND}\` on the host once to allow it, then try again.`,
      { need: "sandbox", command: APP_SETUP_COMMAND },
    );
  }
  if (platform === "linux") {
    await access(browserExecutablePath, fsConstants.R_OK).catch(() => undefined);
    const libraries = await (options.missingLibraries ?? missingLibrariesFor)(
      browserExecutablePath,
    );
    if (libraries.length > 0)
      return unavailable(
        "missing_libraries",
        `This host is missing libraries Chrome's headless shell needs (${libraries.join(", ")}). Run \`${APP_SETUP_COMMAND}\` on the host once to install them, then try again.`,
        { need: "libraries", command: APP_SETUP_COMMAND },
      );
  }
  return {
    capability: capability("ready", null, null),
    installed,
    paths,
    hostEntryPath,
    browserExecutablePath,
    setup: null,
  };
}

export function browserExecutablePathFor(
  paths: WorkerBrowserPaths,
  metadata: WorkerBrowserMetadata,
): string {
  return paths.browserExecutable(
    metadata.browser.platform,
    metadata.browser.arch,
    metadata.browser.version,
  );
}

export { browserExecutableName };
