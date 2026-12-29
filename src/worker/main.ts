import { Effect } from "effect";
import { z } from "zod";
import { machineIdSchema } from "../contracts/machine";
import { APP_VERSION } from "../contracts/version";
import { WORKER_PROTOCOL_VERSION } from "../contracts/worker";
import { readMcpConfig } from "./mcp";
import { enroll, runWorker } from "./client";
import { httpOriginSchema, initializeIdentity, readIdentity, readTicket } from "./identity";
import { parseWorkerOptions } from "./args";
import { maybeInstallBrowserAfterInit, runBrowserCommand } from "./browser/cli";

const HELP = `sprout-worker init --server <origin> --machine <id> --state-dir <directory> [--ticket-file <private-file>] [--allow-http <origin> ...] [--install-browser] [--browser-manifest <url-or-file>]
sprout-worker run --state-dir <directory> [--mcp-config <explicit-registration-file>]
sprout-worker browser status --state-dir <directory> [--json]
sprout-worker browser install --state-dir <directory> [--manifest <url-or-file>] [--json]
sprout-worker browser setup --state-dir <directory> [--manifest <url-or-file>] [--json]
sprout-worker browser uninstall --state-dir <directory> [--json]
sprout-worker help
sprout-worker version

init reads the enrollment ticket without echo and persists a private identity before enrollment.
HTTP defaults to loopback only. For non-loopback HTTP, repeat --allow-http <complete origin>
to explicitly authorize each exact origin (including its port). Authorizations persist in identity.json.
HTTPS needs no flag. --allow-http never disables TLS verification.
After enrollment, init detects BrowserHost. Interactive terminals are asked whether to install it
(default no); non-interactive install requires --install-browser. --browser-manifest or
SPROUT_BROWSER_HOST_MANIFEST selects the install manifest; otherwise the enrolled server's manifest
endpoint is used. Install failure does not revoke worker registration.
run connects this Machine and executes authorized remote operations, including BrowserHost control.
--mcp-config loads only the explicit registration array. It autostarts configured stdio/HTTP services
and connects owner_managed HTTP services, including when autostart is false.
Closing a relay session leaves its service running. Worker exit stops its managed services.
browser commands only write under the worker state directory, never install system packages or use sudo.
browser status exits 0 after reporting; browser install/setup exits non-zero unless BrowserHost is ready.
No LaunchAgent is installed.`;

async function main() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new Error("TLS verification is required");
  const args = process.argv.slice(2);
  const command = args.shift() ?? "help";
  if ((command === "help" || command === "--help") && args.length === 0) {
    console.log(HELP);
    return;
  }
  if ((command === "version" || command === "--version") && args.length === 0) {
    console.log(
      `sprout-worker ${APP_VERSION} protocol=${WORKER_PROTOCOL_VERSION} node=${process.version}`,
    );
    return;
  }
  if (command === "browser") {
    const action = args.shift();
    if (action !== "install" && action !== "status" && action !== "setup" && action !== "uninstall")
      throw new Error("Unknown browser command. Run sprout-worker help for usage.");
    const requiresManifest = action === "install" || action === "setup";
    const options = parseWorkerOptions(
      args,
      new Set(action === "uninstall" ? ["--json"] : ["--json"]),
    );
    const schema = requiresManifest
      ? z.strictObject({
          "--state-dir": z.string().min(1),
          "--manifest": z.string().min(1).optional(),
          "--browser-manifest": z.string().min(1).optional(),
          "--json": z.literal(true).optional(),
        })
      : z.strictObject({
          "--state-dir": z.string().min(1),
          "--json": z.literal(true).optional(),
        });
    const parsed = schema.parse(options) as Record<string, unknown>;
    const manifest =
      typeof parsed["--manifest"] === "string"
        ? parsed["--manifest"]
        : typeof parsed["--browser-manifest"] === "string"
          ? parsed["--browser-manifest"]
          : undefined;
    const exitCode = await runBrowserCommand(action, {
      stateDir: parsed["--state-dir"] as string,
      ...(manifest ? { manifest } : {}),
      json: parsed["--json"] === true,
      io: { stdout: process.stdout, stderr: process.stderr },
    });
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }
  const options = parseWorkerOptions(args, new Set(["--install-browser"]));
  if (command === "init") {
    const parsed = z
      .strictObject({
        "--server": z.string(),
        "--allow-http": z.array(httpOriginSchema).default([]),
        "--machine": machineIdSchema,
        "--state-dir": z.string().min(1),
        "--ticket-file": z.string().min(1).optional(),
        "--install-browser": z.literal(true).optional(),
        "--browser-manifest": z.string().min(1).optional(),
      })
      .parse(options);
    const identity = await initializeIdentity(
      parsed["--state-dir"],
      parsed["--server"],
      parsed["--machine"],
      parsed["--allow-http"],
    );
    const ticket = await readTicket(parsed["--ticket-file"]);
    await Effect.runPromise(enroll(identity, ticket));
    console.log("Machine enrolled. Start sprout-worker run with the same --state-dir.");
    await maybeInstallBrowserAfterInit({
      stateDir: parsed["--state-dir"],
      server: identity.server,
      installRequested: parsed["--install-browser"] === true,
      isTTY: process.stdin.isTTY === true,
      ...(parsed["--browser-manifest"] ? { manifest: parsed["--browser-manifest"] } : {}),
      input: process.stdin,
      output: process.stdout,
    });
  } else if (command === "run") {
    const parsed = z
      .strictObject({
        "--state-dir": z.string().min(1),
        "--mcp-config": z.string().min(1).optional(),
      })
      .parse(options);
    const identity = await readIdentity(parsed["--state-dir"]);
    const registrations = parsed["--mcp-config"]
      ? await readMcpConfig(parsed["--mcp-config"], identity.machineId)
      : [];
    await runWorker(identity, registrations, parsed["--state-dir"]);
  } else throw new Error("Unknown command");
}
try {
  await main();
} catch (error) {
  if (error instanceof z.ZodError)
    console.error(error.issues.map((issue) => issue.message).join("; "));
  else if (error instanceof Error) console.error(error.message);
  console.error(
    "Worker failed. Check arguments, private state permissions, server availability and enrollment. Run sprout-worker help for usage.",
  );
  process.exitCode = 1;
}
