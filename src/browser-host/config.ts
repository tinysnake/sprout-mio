import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { APP_VERSION } from "../contracts/version";
import { environmentIdSchema } from "../contracts/environment";
import { browserHostVersionSchema } from "../contracts/browser-host";
import { sandboxDisabled } from "./diagnostics";

export interface BrowserHostConfig {
  readonly environmentId: string;
  readonly runtimeRoot: string;
  readonly executablePath: string | null;
  readonly sandboxDisabled: boolean;
  readonly hostVersion: string;
  readonly serverEpoch?: string;
  readonly autoInstall: boolean;
}

const cliArgsSchema = z.strictObject({
  "--environment-id": environmentIdSchema.optional(),
  "--runtime-root": z.string().min(1).optional(),
  "--executable": z.string().min(1).optional(),
  "--host-version": browserHostVersionSchema.optional(),
  "--server-epoch": z.string().trim().min(1).max(128).optional(),
});

const KNOWN_FLAGS = new Set(["--sandbox-disable", "--no-install"]);

export function parseBrowserHostArgs(
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): BrowserHostConfig {
  const parsed: Record<string, string> = {};
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (KNOWN_FLAGS.has(arg)) {
      flags.add(arg);
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`Unknown browser host argument: ${arg}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    parsed[arg] = value;
    index += 1;
  }
  const args = cliArgsSchema.safeParse(parsed);
  if (!args.success) {
    throw new Error(
      `Invalid browser host arguments: ${args.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    );
  }
  const environmentId = args.data["--environment-id"] ?? env.SPROUT_ENVIRONMENT_ID?.trim();
  if (!environmentId) throw new Error("Missing --environment-id (or SPROUT_ENVIRONMENT_ID)");
  const environmentRoot =
    env.SPROUT_ENVIRONMENT_ROOT?.trim() ||
    join(homedir(), ".local", "share", "sprout-mio", "environments");
  const runtimeRoot =
    args.data["--runtime-root"] ??
    env.SPROUT_BROWSER_HOST_RUNTIME_ROOT?.trim() ??
    join(environmentRoot, environmentId, "browser");
  const executablePath =
    args.data["--executable"] ?? env.SPROUT_BROWSER_HOST_EXECUTABLE?.trim() ?? null;
  const sandboxDisabledValue =
    flags.has("--sandbox-disable") ||
    sandboxDisabled(env) ||
    env.SPROUT_BROWSER_HOST_SANDBOX === "0";
  const hostVersion =
    args.data["--host-version"] ?? env.SPROUT_BROWSER_HOST_VERSION?.trim() ?? APP_VERSION;
  const serverEpoch = args.data["--server-epoch"] ?? env.SPROUT_BROWSER_HOST_SERVER_EPOCH?.trim();
  return {
    environmentId,
    runtimeRoot: resolve(runtimeRoot),
    executablePath: executablePath === null ? null : resolve(executablePath),
    sandboxDisabled: sandboxDisabledValue,
    hostVersion,
    ...(serverEpoch === undefined ? {} : { serverEpoch }),
    autoInstall: !flags.has("--no-install") && env.SPROUT_BROWSER_HOST_NO_INSTALL !== "1",
  };
}
