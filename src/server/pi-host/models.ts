import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { agentModelOptionSchema } from "../../contracts/agent-model";
import type { AgentModelOption, AgentModelTestOutcome } from "../../contracts/agent-model";

const CATALOG_TTL_MS = 60_000;
const catalogWireSchema = z.object({
  models: z.array(agentModelOptionSchema),
});
const outcomeWireSchema = z.object({
  available: z.boolean(),
});

const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));

/** 宿主 Pi agentDir：显式配置优先，否则使用 `~/.pi/agent`，并统一成真实路径作为缓存键。 */
export function resolveHostAgentDir(environment = process.env): string {
  return canonical(environment.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"));
}

type ScriptInput = { agentDir: string; providerDir: string };

function readCatalogScript(input: ScriptInput): Promise<AgentModelOption[]> {
  return new Promise((accept, reject) => {
    const child = execFile(
      process.execPath,
      [resolve("scripts/pi-model-catalog.mjs")],
      {
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
        killSignal: "SIGKILL",
        env: process.env,
      },
      (error, stdout) => {
        if (error) return reject(new Error("model_catalog_unavailable", { cause: error }));
        try {
          const wire = catalogWireSchema.parse(JSON.parse(stdout));
          accept(wire.models.map((model) => ({ value: model.value, efforts: [...model.efforts] })));
        } catch (parseError) {
          reject(new Error("model_catalog_unavailable", { cause: parseError }));
        }
      },
    );
    child.stdin?.end(JSON.stringify(input) + "\n");
  });
}

type CatalogRunner = (input: ScriptInput) => Promise<AgentModelOption[]>;

/** 60s TTL + 同 provider 目录 single-flight；失败不进缓存，下一次调用会重新读取。 */
export function createAgentModelCatalogReader(
  options: { run?: CatalogRunner; now?: () => number; ttlMs?: number } = {},
) {
  const run = options.run ?? readCatalogScript;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS;
  const cache = new Map<
    string,
    {
      value?: { models: AgentModelOption[]; loadedAt: number };
      pending?: Promise<AgentModelOption[]>;
    }
  >();
  return async function readAgentModelCatalog(readOptions: {
    providerDir: string;
    agentDir?: string;
  }): Promise<AgentModelOption[]> {
    if (typeof readOptions?.providerDir !== "string" || readOptions.providerDir.length === 0)
      throw new Error("缺少 Pi providerDir");
    const providerDir = canonical(readOptions.providerDir);
    const agentDir = readOptions.agentDir ? canonical(readOptions.agentDir) : resolveHostAgentDir();
    const prior = cache.get(providerDir);
    if (prior?.value && now() - prior.value.loadedAt < ttlMs) return prior.value.models;
    if (prior?.pending) return prior.pending;
    const entry: {
      value?: { models: AgentModelOption[]; loadedAt: number };
      pending?: Promise<AgentModelOption[]>;
    } = { value: prior?.value };
    cache.set(providerDir, entry);
    const pending = run({ agentDir, providerDir }).then(
      (models) => {
        entry.value = { models, loadedAt: now() };
        return models;
      },
      (error) => {
        if (cache.get(providerDir) === entry) cache.delete(providerDir);
        throw error;
      },
    );
    entry.pending = pending;
    try {
      return await pending;
    } finally {
      if (cache.get(providerDir) === entry) entry.pending = undefined;
    }
  };
}

export const readAgentModelCatalog = createAgentModelCatalogReader();

export async function testAgentModel(
  model: string,
  providerDir: string,
): Promise<AgentModelTestOutcome> {
  if (typeof providerDir !== "string" || providerDir.length === 0)
    throw new Error("缺少 Pi providerDir");
  const agentDir = resolveHostAgentDir();
  return new Promise((accept, reject) => {
    const child = execFile(
      process.execPath,
      [resolve("scripts/pi-model-test.mjs")],
      {
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
        env: process.env,
      },
      (error, stdout) => {
        if (error) return reject(new Error("model_test_unavailable", { cause: error }));
        try {
          const wire = outcomeWireSchema.parse(JSON.parse(stdout));
          accept({ available: wire.available });
        } catch (parseError) {
          reject(new Error("model_test_unavailable", { cause: parseError }));
        }
      },
    );
    child.stdin?.end(JSON.stringify({ agentDir, providerDir, model }) + "\n");
  });
}
