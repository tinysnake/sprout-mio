import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createPiModelBaseRuntime, resolvePiModelSource } from "./pi-model-runtime.mjs";

let runtime;
let timer;
try {
  const config = JSON.parse(readFileSync(0, "utf8"));
  if (typeof config?.agentDir !== "string" || config.agentDir.length === 0)
    throw new Error("缺少 Pi agentDir");
  if (typeof config?.providerDir !== "string" || config.providerDir.length === 0)
    throw new Error("缺少 Pi providerDir");
  const selected = typeof config.model === "string" ? config.model.trim() : "";
  if (!selected) {
    process.stdout.write(JSON.stringify({ available: false }) + "\n");
  } else {
    const base = await createPiModelBaseRuntime({
      agentDir: config.agentDir,
      profileDir: config.providerDir,
      providerDir: config.providerDir,
    });
    runtime = base.runtime;
    const { provider, modelId } = resolvePiModelSource(selected, base.defaults);
    const model = provider && modelId ? runtime.getModel(provider, modelId) : undefined;
    if (!model || model.provider !== provider || model.id !== modelId) {
      process.stdout.write(JSON.stringify({ available: false }) + "\n");
    } else if (!runtime.hasConfiguredAuth(provider)) {
      process.stdout.write(JSON.stringify({ available: false }) + "\n");
    } else {
      const ai = await import(
        pathToFileURL(join(dirname(base.root), "pi-ai", "dist", "index.js")).href
      );
      const efforts = ai.getSupportedThinkingLevels(model);
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), 12_000);
      let available = false;
      try {
        const response = await runtime.completeSimple(
          model,
          { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
          {
            maxTokens: 16,
            signal: controller.signal,
            timeoutMs: 12_000,
            ...(efforts.includes("off") ? { reasoning: "off" } : {}),
          },
        );
        available = Boolean(
          response &&
          response.stopReason !== "error" &&
          response.stopReason !== "aborted" &&
          !response.errorMessage,
        );
      } catch {
        available = false;
      }
      process.stdout.write(JSON.stringify({ available }) + "\n");
    }
  }
} catch (error) {
  process.stderr.write(String(error) + "\n");
  process.exitCode = 1;
} finally {
  if (timer) clearTimeout(timer);
  await runtime?.dispose?.().catch(() => {});
}
