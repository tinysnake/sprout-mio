import { afterAll, describe, expect, it } from "vite-plus/test";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
const { sdkRoot } = await import(new URL("../scripts/pi-host-skills.mjs", import.meta.url).href);
const { createPiModelRuntime } = await import(
  new URL("../scripts/pi-model-runtime.mjs", import.meta.url).href
);

const root = resolve(import.meta.dirname, "..");
const directory = mkdtempSync(join(tmpdir(), "pi-profile-isolation-"));
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const hostDir = join(directory, "host-agent");
const profileDir = join(directory, "project-profile");
const providerDir = join(directory, "account-provider");
const profilePromptDir = join(profileDir, "prompts");
const workspace = join(directory, "workspace");
const profileKey = ["profile", "fixture", "key"].join("-");

function model(id: string) {
  return {
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32000,
    maxTokens: 1000,
    compat: { supportsDeveloperRole: false },
  };
}

function writeProfileFiles() {
  mkdirSync(providerDir, { recursive: true, mode: 0o700 });
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(providerDir, "models.json"),
    JSON.stringify({
      providers: {
        "fixture-local": {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          apiKey: profileKey,
          models: [model("plain")],
        },
      },
    }),
  );
  writeFileSync(
    join(providerDir, "auth.json"),
    JSON.stringify({ "fixture-local": { type: "api_key", key: profileKey } }),
  );
  writeFileSync(
    join(profileDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "fixture-local",
      defaultModel: "plain",
      defaultThinkingLevel: "high",
    }),
  );
  // 旧 Project profile 的 models/auth 必须被忽略。
  writeFileSync(
    join(profileDir, "models.json"),
    JSON.stringify({
      providers: {
        "project-legacy": {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          models: [model("legacy")],
        },
      },
    }),
  );
  writeFileSync(
    join(profileDir, "auth.json"),
    JSON.stringify({ "project-legacy": { type: "api_key", key: profileKey } }),
  );
}

mkdirSync(join(hostDir, "bin"), { recursive: true });
symlinkSync(join(sdkRoot(sourceAgentDir), "dist", "cli.js"), join(hostDir, "bin", "pi"));
mkdirSync(join(hostDir, "extensions"), { recursive: true });
mkdirSync(join(hostDir, "prompts"), { recursive: true });
writeFileSync(
  join(hostDir, "models.json"),
  JSON.stringify({
    providers: {
      "host-leak": {
        baseUrl: "http://127.0.0.1:1/v1",
        api: "openai-completions",
        models: [model("host-only")],
      },
    },
  }),
);
writeFileSync(
  join(hostDir, "settings.json"),
  JSON.stringify({
    defaultProvider: "host-leak",
    defaultModel: "host-only",
    defaultThinkingLevel: "off",
    packages: [{ source: "npm:host-extension" }],
  }),
);
writeFileSync(
  join(hostDir, "auth.json"),
  JSON.stringify({ "host-leak": { type: "api_key", key: profileKey } }),
);
writeFileSync(
  join(hostDir, "extensions", "host-leak.ts"),
  "throw new Error('host extension must not load');",
);
writeFileSync(
  join(hostDir, "prompts", "host-prompt.md"),
  "---\ndescription: host\n---\nHOST_PROMPT",
);
writeProfileFiles();
mkdirSync(profilePromptDir, { recursive: true });
writeFileSync(
  join(profilePromptDir, "profile-prompt.md"),
  "---\ndescription: profile prompt\n---\nPROFILE_PROMPT",
);

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = hostDir;

function scriptEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PI_CODING_AGENT_DIR: hostDir };
}

function runScript(name: string, input: unknown) {
  return execFileSync(process.execPath, [`scripts/${name}`], {
    cwd: root,
    input: JSON.stringify(input) + "\n",
    encoding: "utf8",
    env: scriptEnv(),
    timeout: 20_000,
  });
}

function snapshotTree(base: string) {
  const entries = new Map<string, string>();
  const walk = (relative: string) => {
    const target = join(base, relative);
    for (const name of readdirSync(target)) {
      const child = relative ? join(relative, name) : name;
      const absolute = join(base, child);
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) entries.set(child, `link:${readlinkSync(absolute)}`);
      else if (stat.isDirectory()) {
        entries.set(child, "dir");
        walk(child);
      } else entries.set(child, `file:${readFileSync(absolute, "utf8")}`);
    }
  };
  walk("");
  return Object.fromEntries(
    [...entries.entries()].sort(([left], [right]) => left.localeCompare(right)),
  );
}

async function openRunner() {
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/pi-host-runner.mjs"], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: scriptEnv(),
  });
  let stderr = "";
  let buffer = "";
  const events: Record<string, any>[] = [];
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        events.push(JSON.parse(raw));
      } catch {}
    }
  });
  const waitFor = (type: string) =>
    new Promise<Record<string, any>>((accept, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const event = events.find((item) => item.type === type);
        const failure = events.find((item) => item.type === "failure");
        if (event) {
          clearInterval(timer);
          accept(event);
        } else if (failure) {
          clearInterval(timer);
          reject(new Error(JSON.stringify(failure) + stderr));
        } else if (Date.now() - started > 20_000) {
          clearInterval(timer);
          reject(new Error(`timed out waiting for ${type}: ${stderr}`));
        }
      }, 20);
    });
  const exited = new Promise<void>((accept) => child.once("exit", () => accept()));
  try {
    child.stdin.write(
      JSON.stringify({
        type: "open",
        side: "working",
        id: "run_profile_iso",
        instanceId: "ins_profile_iso",
        sessionId: randomUUID(),
        sessionDirectory: join(directory, "sessions"),
        cwd: workspace,
        agentDir: hostDir,
        profileDir,
        providerDir,
        extensionPath: join(root, "pi/sprout-extension.ts"),
        purpose: "worker",
        situation: { kind: "dm_worker" },
        projectContext: { kind: "coding" },
        resources: {
          kind: "enabled",
          skillRevision: "profile-fixture",
          skillPaths: [],
          promptPaths: [profilePromptDir],
        },
        profile: {
          id: "cfg_profile_iso",
          name: "Profile isolation",
          persona: "Profile persona.",
          harness: "pi",
          model: "fixture-local/plain",
          effort: "off",
          updatedAt: "2026-12-25T00:00:00.000Z",
        },
        remote: {
          endpoint: "http://127.0.0.1:1/api/remote/agent",
          secret: randomBytes(32).toString("base64url"),
          projectId: "prj_00000000",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      }) + "\n",
    );
    const ready = await waitFor("ready");
    child.stdin.write(JSON.stringify({ type: "close", id: "run_profile_iso" }) + "\n");
    await exited;
    return ready.snapshot as Record<string, any>;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

afterAll(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(directory, { recursive: true, force: true });
});

describe("Project Pi profile 与账号 provider 隔离", () => {
  it("全局目录只读账号 provider，项目运行读取 Project settings 与账号 models/auth 并忽略旧 Project 模型文件", async () => {
    const globalCatalog = JSON.parse(
      runScript("pi-model-catalog.mjs", { agentDir: hostDir, providerDir }),
    ) as { models: { value: string }[] };
    expect(globalCatalog.models.map((entry) => entry.value)).toEqual(["fixture-local/plain"]);
    expect(globalCatalog.models.some((entry) => entry.value.includes("host"))).toBe(false);
    expect(globalCatalog.models.some((entry) => entry.value.includes("legacy"))).toBe(false);

    const runtime = await createPiModelRuntime({
      agentDir: hostDir,
      profileDir,
      providerDir,
      profile: {},
    });
    try {
      expect(runtime.root).toBe(sdkRoot(hostDir));
      expect(runtime.model.provider).toBe("fixture-local");
      expect(runtime.model.id).toBe("plain");
      expect(runtime.thinking).toBe("high");
      expect(runtime.runtime.getModel("project-legacy", "legacy")).toBeUndefined();
      expect(runtime.runtime.getModel("host-leak", "host-only")).toBeUndefined();
    } finally {
      await runtime.runtime.dispose();
    }
  });

  it("缺失 provider 目录不写宿主文件，也不创建目录", () => {
    const missing = join(directory, "missing-provider");
    const before = snapshotTree(hostDir);
    const catalog = JSON.parse(
      runScript("pi-model-catalog.mjs", { agentDir: hostDir, providerDir: missing }),
    ) as { models: unknown[] };
    expect(catalog.models).toEqual([]);
    const tested = JSON.parse(
      runScript("pi-model-test.mjs", {
        agentDir: hostDir,
        providerDir: missing,
        model: "fixture-local/plain",
      }),
    ) as { available: boolean };
    expect(tested.available).toBe(false);
    expect(existsSync(missing)).toBe(false);
    expect(snapshotTree(hostDir)).toEqual(before);
  });

  it("runner 快照记录 profileDir/providerDir，执行用 Project profile 与 prompts、账号凭据，不加载宿主扩展", async () => {
    const snapshot = await openRunner();
    expect(snapshot.provider).toBe("fixture-local");
    expect(snapshot.model).toBe("plain");
    expect(snapshot.resources.resourcesEnabled).toBe(true);
    expect(snapshot.resources.profileDir).toBe(profileDir);
    expect(snapshot.resources.providerDir).toBe(providerDir);
    expect(snapshot.resources.hostAgentDir).toBe(hostDir);
    expect(snapshot.resources.agentDir).toBe(join(workspace, ".sprout-pi"));
    expect(snapshot.resources.promptPaths).toEqual([profilePromptDir]);
    expect(snapshot.resources.prompts).toContain("profile-prompt");
    expect(snapshot.resources.prompts).not.toContain("host-prompt");
    expect(snapshot.extensions.some((item: string) => item.includes("host-leak"))).toBe(false);
  }, 30_000);
});
