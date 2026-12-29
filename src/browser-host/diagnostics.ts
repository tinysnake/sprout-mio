import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { BROWSER_HOST_SETUP_COMMAND } from "../contracts/browser-host.ts";

export const BROWSER_SETUP_COMMAND = BROWSER_HOST_SETUP_COMMAND;
export const BROWSER_NO_SANDBOX_SIGNATURE = "No usable sandbox";
export const BROWSER_ROOT_SANDBOX_SIGNATURE = "Running as root without --no-sandbox";
export const BROWSER_USERNS_RESTRICTION_PATH =
  "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
export const BROWSER_APPARMOR_PROFILE_PATH = "/etc/apparmor.d/sprout-chrome-headless-shell";

export function sandboxDisabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.SPROUT_BROWSER_SANDBOX === "0";
}

const execFileAsync = promisify(execFile);

export type BrowserHostDiagnosticError =
  | { readonly _tag: "BrowserHostRootSandboxError"; message: string }
  | { readonly _tag: "BrowserHostSandboxError"; readonly setupCommand: string; message: string }
  | {
      readonly _tag: "BrowserHostLibrariesError";
      readonly setupCommand: string;
      readonly libraries: ReadonlyArray<string>;
      message: string;
    };

export const MISSING_LIBRARY_LINE = /^\s*(\S+) => not found$/gm;
export const LOADER_ERROR = /error while loading shared libraries: ([^:\s]+)/;

export function diagnoseLaunchFailure(input: {
  readonly executable: string;
  readonly output: string;
  readonly setupCommand?: string;
  readonly uid?: number;
  readonly platform?: NodeJS.Platform;
  readonly libraries?: ReadonlyArray<string>;
}): BrowserHostDiagnosticError | undefined {
  const setupCommand = input.setupCommand ?? BROWSER_SETUP_COMMAND;
  if (input.output.includes(BROWSER_ROOT_SANDBOX_SIGNATURE)) {
    return rootError();
  }
  if (input.output.includes(BROWSER_NO_SANDBOX_SIGNATURE)) {
    const uid = input.uid ?? process.getuid?.();
    return uid === 0 ? rootError() : sandboxError(setupCommand);
  }
  if ((input.platform ?? process.platform) !== "linux") return undefined;
  const libraries = input.libraries ?? [];
  return libraries.length === 0 ? undefined : librariesError(setupCommand, libraries);
}

function rootError(): BrowserHostDiagnosticError {
  return {
    _tag: "BrowserHostRootSandboxError",
    message:
      "Sprout's browser host is running as root; Chrome's sandbox cannot start. Run Sprout as a nonroot user, or explicitly set SPROUT_BROWSER_SANDBOX=0 in the browser host environment to disable Chrome's sandbox. `sprout-worker browser setup` cannot fix root sandboxing.",
  };
}

function sandboxError(setupCommand: string): BrowserHostDiagnosticError {
  return {
    _tag: "BrowserHostSandboxError",
    setupCommand,
    message: `This host blocks Chrome's sandbox (AppArmor unprivileged user namespaces). Run \`${setupCommand}\` on the host once to allow it, then try again.`,
  };
}

function librariesError(
  setupCommand: string,
  libraries: ReadonlyArray<string>,
): BrowserHostDiagnosticError {
  return {
    _tag: "BrowserHostLibrariesError",
    setupCommand,
    libraries,
    message: `This host is missing libraries Chrome's headless shell needs (${libraries.join(", ")}). Run \`${setupCommand}\` on the host once to install them, then try again.`,
  };
}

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

/** Detect missing shared libraries with --version first, then ldd; ldd can report misses Nix provides. */
export async function missingLibraries(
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

export function usernsRestricted(path = BROWSER_USERNS_RESTRICTION_PATH): boolean {
  try {
    return readFileSync(path, "utf8").trim() === "1";
  } catch {
    return false;
  }
}

export function sandboxBlocked(
  profilePath = BROWSER_APPARMOR_PROFILE_PATH,
  restrictionPath = BROWSER_USERNS_RESTRICTION_PATH,
): boolean {
  if (!usernsRestricted(restrictionPath)) return false;
  try {
    accessSync(profilePath, constants.F_OK);
    return false;
  } catch {
    return true;
  }
}

export function sandboxSetupNeeded(options?: {
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly blocked?: boolean;
}): boolean {
  const platform = options?.platform ?? process.platform;
  const uid = options?.uid ?? process.getuid?.();
  if (uid === 0) return false;
  if (platform !== "linux") return false;
  return options?.blocked ?? false;
}
