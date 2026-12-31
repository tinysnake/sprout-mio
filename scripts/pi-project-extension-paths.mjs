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
  const matchesConfirmed = (existing, confirmed) =>
    confirmed.some((source) => {
      try {
        return packageManager.packageSourcesMatch(existing, source, "user");
      } catch {
        return existing === source;
      }
    });
  const canonicalSource = (source) => {
    try {
      const parsed = packageManager.parseSource(source);
      if (parsed.type === "local") {
        return packageManager.resolvePathFromBase(parsed.path, config.agentDir);
      }
    } catch {}
    return source;
  };
  const action = config.action ?? "resolve";
  if (action === "match") {
    const matches = (config.sources ?? []).filter((source) =>
      matchesConfirmed(source, [config.candidate]),
    );
    process.stdout.write(JSON.stringify({ matches }) + "\n");
  } else if (action === "unconfirmed") {
    const confirmed = config.confirmedSources ?? [];
    const unconfirmedSources = packageManager
      .listConfiguredPackages()
      .filter((item) => item.scope === "user" && !matchesConfirmed(item.source, confirmed))
      .map((item) => canonicalSource(item.source));
    process.stdout.write(JSON.stringify({ unconfirmedSources }) + "\n");
  } else {
    const confirmed = config.confirmedSources ?? [];
    const resolved = await packageManager.resolve(async () => "skip");
    const extensions = resolved.extensions
      .filter(
        (extension) => extension.enabled && matchesConfirmed(extension.metadata?.source, confirmed),
      )
      .map((extension) => extension.path);
    const skills = resolved.skills
      .filter(
        (skill) =>
          skill.enabled &&
          skill.metadata?.origin === "package" &&
          matchesConfirmed(skill.metadata?.source, confirmed),
      )
      .map((skill) => skill.path);
    process.stdout.write(JSON.stringify({ extensions, skills }) + "\n");
  }
} catch (error) {
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
}
