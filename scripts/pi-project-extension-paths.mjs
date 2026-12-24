import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { sdkRoot } from "./pi-host-skills.mjs";

try {
  const input = createInterface({ input: process.stdin });
  let request;
  for await (const line of input) {
    request = line;
    break;
  }
  input.close();
  const config = JSON.parse(request);
  const sdk = await import(pathToFileURL(join(sdkRoot(config.hostAgentDir), "dist/index.js")).href);
  const settingsManager = sdk.SettingsManager.create(config.agentDir, config.agentDir);
  const packageManager = new sdk.DefaultPackageManager({
    cwd: config.agentDir,
    agentDir: config.agentDir,
    settingsManager,
  });
  const resolved = await packageManager.resolve(async () => "skip");
  const extensions = resolved.extensions
    .filter((extension) => extension.enabled)
    .map((extension) => extension.path);
  process.stdout.write(JSON.stringify({ extensions }) + "\n");
} catch (error) {
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
}
