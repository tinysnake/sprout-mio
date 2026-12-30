import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPiModelBaseRuntime } from "./pi-model-runtime.mjs";

let runtime;
try {
  const config = JSON.parse(readFileSync(0, "utf8"));
  if (typeof config?.agentDir !== "string" || config.agentDir.length === 0)
    throw new Error("缺少 Pi agentDir");
  if (typeof config?.providerDir !== "string" || config.providerDir.length === 0)
    throw new Error("缺少 Pi providerDir");
  const base = await createPiModelBaseRuntime({
    agentDir: config.agentDir,
    profileDir: config.providerDir,
    providerDir: config.providerDir,
  });
  runtime = base.runtime;
  const ai = await import(
    pathToFileURL(join(dirname(base.root), "pi-ai", "dist", "index.js")).href
  );
  const available = await runtime.getAvailable();
  const byValue = new Map();
  for (const model of available) {
    if (typeof model?.provider !== "string" || !model.provider) continue;
    if (typeof model?.id !== "string" || !model.id) continue;
    if (ai.getModelType(model) !== "chat") continue;
    const value = `${model.provider}/${model.id}`;
    if (byValue.has(value)) continue;
    const efforts = ai.getSupportedThinkingLevels(model);
    byValue.set(value, { value, efforts: [...efforts] });
  }
  const models = [...byValue.values()].sort((a, b) => a.value.localeCompare(b.value));
  process.stdout.write(JSON.stringify({ models }) + "\n");
} catch (error) {
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
} finally {
  await runtime?.dispose?.().catch(() => {});
}
