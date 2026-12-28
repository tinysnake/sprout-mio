import { afterAll, expect, it } from "vite-plus/test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const directory = mkdtempSync(join(tmpdir(), "project-mcp-"));
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.SPROUT_PI_ENABLED = "false";

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const {
  listProjectMcpServers,
  removeProjectMcpServer,
  saveProjectMcpServers,
  setProjectMcpServerEnabled,
  ProjectMcpError,
} = await import("../src/domain/project-mcp");
const { projectMcpConfigPath } = await import("../src/lib/pi-instance-path");
const { parseMcpImportJson } = await import("../src/lib/project-mcp-config");

const ctx = { userId: "mcp-human", requestId: "req_mcp" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "mcp", "mcp@test.example");

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

async function failureOf(fn: () => unknown): Promise<InstanceType<typeof ProjectMcpError>> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectMcpError);
    return error as InstanceType<typeof ProjectMcpError>;
  }
  throw new Error("expected ProjectMcpError");
}

function readFile(projectId: string) {
  return JSON.parse(readFileSync(projectMcpConfigPath(projectId), "utf8")) as {
    mcpServers: Record<string, Record<string, unknown>>;
    [key: string]: unknown;
  };
}

it("imports Pi/Claude and Codex JSON, hides secrets, and persists to the Project profile", async () => {
  const project = createProject({ name: "MCP import" }, ctx);
  const piJson = JSON.stringify({
    mcpServers: {
      filesystem: {
        description: "本地文件",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", ".", "--token", "arg-secret-value"],
        env: { GITHUB_TOKEN: "ghp_secret_env" },
        cwd: "/tmp/work",
      },
      docs: {
        type: "http",
        url: "https://user:pass@mcp.example.com/mcp?token=url-secret&region=us",
        headers: { Authorization: "Bearer header-secret" },
        oauth: { clientId: "client-123", clientSecret: "oauth-secret", callbackPort: 3334 },
        enabled: false,
        auth: { provider: "github" },
      },
    },
  });

  const saved = saveProjectMcpServers({ projectId: project.id, json: piJson }, ctx);
  const savedText = JSON.stringify(saved);
  expect(savedText).not.toContain("ghp_secret_env");
  expect(savedText).not.toContain("arg-secret-value");
  expect(savedText).not.toContain("url-secret");
  expect(savedText).not.toContain("header-secret");
  expect(savedText).not.toContain("oauth-secret");
  expect(savedText).not.toContain("user:pass");
  expect(saved.servers.map((server) => server.name)).toEqual(["filesystem", "docs"]);

  const filesystem = saved.servers[0]!;
  expect(filesystem).toMatchObject({
    transport: "stdio",
    enabled: true,
    command: "npx",
    argsMasked: true,
    env: [{ key: "GITHUB_TOKEN", secret: true }],
    cwd: "/tmp/work",
  });
  expect(filesystem.args).toEqual([
    "-y",
    "@modelcontextprotocol/server-filesystem",
    ".",
    "--token",
    "••••••••",
  ]);

  const docs = saved.servers[1]!;
  expect(docs).toMatchObject({
    transport: "http",
    enabled: false,
    urlSecret: true,
    headers: [{ key: "Authorization", secret: true }],
    authProvider: "github",
    oauth: {
      clientId: "client-123",
      callbackPort: 3334,
      hasClientSecret: true,
    },
  });
  expect(docs.url).not.toContain("url-secret");
  expect(docs.url).toContain("region=us");
  expect(docs.url).toContain("token=");

  const path = projectMcpConfigPath(project.id);
  expect(existsSync(path)).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const raw = readFile(project.id);
  expect(raw.mcpServers.filesystem).toMatchObject({
    command: "npx",
    env: { GITHUB_TOKEN: "ghp_secret_env" },
    args: ["-y", "@modelcontextprotocol/server-filesystem", ".", "--token", "arg-secret-value"],
  });
  expect(raw.mcpServers.docs).toMatchObject({
    url: "https://user:pass@mcp.example.com/mcp?token=url-secret&region=us",
    headers: { Authorization: "Bearer header-secret" },
    oauth: { clientId: "client-123", clientSecret: "oauth-secret", callbackPort: 3334 },
    enabled: false,
    auth: { provider: "github" },
  });

  const codexJson = JSON.stringify({
    mcp_servers: {
      codex_http: {
        url: "https://codex.example.com/mcp",
        http_headers: { "X-Api-Key": "codex-secret" },
        bearer_token_env_var: "CODEX_TOKEN",
      },
      codex_stdio: {
        command: "node",
        args: ["server.js"],
        env_vars: ["API_TOKEN"],
        startup_timeout_sec: 20,
        tool_timeout_sec: 45,
      },
    },
  });
  const codexSaved = saveProjectMcpServers({ projectId: project.id, json: codexJson }, ctx);
  const codexText = JSON.stringify(codexSaved);
  expect(codexText).not.toContain("codex-secret");
  expect(codexSaved.servers.map((server) => server.name)).toEqual([
    "filesystem",
    "docs",
    "codex_http",
    "codex_stdio",
  ]);
  expect(codexSaved.servers[2]).toMatchObject({
    transport: "http",
    headers: [
      { key: "X-Api-Key", secret: true },
      { key: "Authorization", secret: true },
    ],
  });
  expect(codexSaved.servers[3]).toMatchObject({
    transport: "stdio",
    command: "node",
    args: ["server.js"],
    env: [{ key: "API_TOKEN", secret: true }],
  });

  const rawAfterCodex = readFile(project.id);
  expect(rawAfterCodex.mcpServers.codex_http).toMatchObject({
    headers: { "X-Api-Key": "codex-secret", Authorization: "Bearer ${CODEX_TOKEN}" },
  });
  expect(rawAfterCodex.mcpServers.codex_stdio).toMatchObject({
    env: { API_TOKEN: "${API_TOKEN}" },
    timeout: 45,
  });

  const fresh = listProjectMcpServers({ projectId: project.id }, ctx);
  const freshText = JSON.stringify(fresh);
  for (const value of [
    "ghp_secret_env",
    "arg-secret-value",
    "url-secret",
    "header-secret",
    "oauth-secret",
    "codex-secret",
  ])
    expect(freshText).not.toContain(value);
  expect(fresh.servers).toHaveLength(4);
});

it("supports a standalone server object and requires a valid name from the preview title", async () => {
  const project = createProject({ name: "MCP single" }, ctx);
  const single = JSON.stringify({
    command: "uvx",
    args: ["mcp-server-fetch"],
    description: "Fetch",
  });

  const missingName = await failureOf(() =>
    saveProjectMcpServers({ projectId: project.id, json: single }, ctx),
  );
  expect(missingName.code).toBe("validation_failed");
  expect(missingName.message).toContain("名称");

  const saved = saveProjectMcpServers(
    { projectId: project.id, json: single, name: "  fetch  " },
    ctx,
  );
  expect(saved.servers).toEqual([
    {
      name: "fetch",
      transport: "stdio",
      enabled: true,
      description: "Fetch",
      command: "uvx",
      args: ["mcp-server-fetch"],
    },
  ]);
  expect(readFile(project.id).mcpServers).toHaveProperty("fetch");

  const badName = await failureOf(() =>
    saveProjectMcpServers({ projectId: project.id, json: single, name: "bad name" }, ctx),
  );
  expect(badName.code).toBe("validation_failed");

  saveProjectMcpServers(
    {
      projectId: project.id,
      json: JSON.stringify({ url: "https://other.example.com/mcp" }),
      name: "fetch-http",
    },
    ctx,
  );
  const hyphenConflict = await failureOf(() =>
    saveProjectMcpServers(
      {
        projectId: project.id,
        json: JSON.stringify({ url: "https://third.example.com/mcp" }),
        name: "fetch_http",
      },
      ctx,
    ),
  );
  expect(hyphenConflict.code).toBe("validation_failed");

  const overwrite = saveProjectMcpServers(
    {
      projectId: project.id,
      json: JSON.stringify({ command: "node", args: ["new.js"] }),
      name: "fetch",
    },
    ctx,
  );
  expect(overwrite.servers.filter((server) => server.name === "fetch")).toHaveLength(1);
  expect(overwrite.servers.find((server) => server.name === "fetch")?.command).toBe("node");
});

it("rejects invalid or unsupported JSON configs without writing", async () => {
  expect(parseMcpImportJson("{")).toMatchObject({ ok: false });
  expect(parseMcpImportJson("[]")).toMatchObject({ ok: false });
  expect(parseMcpImportJson('{"mcpServers":{}}')).toMatchObject({ ok: false });
  expect(parseMcpImportJson('{"mcpServers":{},"mcp_servers":{}}')).toMatchObject({ ok: false });
  expect(parseMcpImportJson('{"mcpServers":{"x":{}}}')).toMatchObject({
    ok: false,
    message: expect.stringContaining("command"),
  });
  expect(
    parseMcpImportJson('{"mcpServers":{"x":{"type":"sse","url":"https://example.com"}}}'),
  ).toMatchObject({ ok: false, message: expect.stringContaining("SSE") });
  expect(
    parseMcpImportJson('{"mcpServers":{"x":{"command":"node","url":"https://example.com"}}}'),
  ).toMatchObject({ ok: false });
  expect(
    parseMcpImportJson('{"mcpServers":{"a-b":{"command":"node"},"a_b":{"command":"node"}}}'),
  ).toMatchObject({ ok: false, message: expect.stringContaining("冲突") });
  expect(
    parseMcpImportJson('{"mcpServers":{"x":{"command":"node","args":"not-array"}}}'),
  ).toMatchObject({ ok: false });
  expect(
    parseMcpImportJson(
      '{"mcpServers":{"x":{"url":"https://example.com","oauth":{"callbackPort":99999}}}}',
    ),
  ).toMatchObject({ ok: false });

  const project = createProject({ name: "MCP invalid" }, ctx);
  const invalid = await failureOf(() =>
    saveProjectMcpServers({ projectId: project.id, json: '{"mcpServers":{}}' }, ctx),
  );
  expect(invalid.code).toBe("validation_failed");
  expect(existsSync(projectMcpConfigPath(project.id))).toBe(false);
});

it("toggles enabled state and removes a server with server-side validation", async () => {
  const project = createProject({ name: "MCP toggle" }, ctx);
  saveProjectMcpServers(
    {
      projectId: project.id,
      json: JSON.stringify({
        mcpServers: {
          demo: { url: "https://example.com/mcp" },
        },
      }),
    },
    ctx,
  );

  const disabled = setProjectMcpServerEnabled(
    { projectId: project.id, name: "demo", enabled: false },
    ctx,
  );
  expect(disabled.servers[0]?.enabled).toBe(false);
  expect(readFile(project.id).mcpServers.demo).toMatchObject({ enabled: false });

  const enabled = setProjectMcpServerEnabled(
    { projectId: project.id, name: "demo", enabled: true },
    ctx,
  );
  expect(enabled.servers[0]?.enabled).toBe(true);
  expect(readFile(project.id).mcpServers.demo).not.toHaveProperty("enabled");

  const missing = await failureOf(() =>
    setProjectMcpServerEnabled({ projectId: project.id, name: "missing", enabled: false }, ctx),
  );
  expect(missing.code).toBe("not_found");

  const removed = removeProjectMcpServer({ projectId: project.id, name: "demo" }, ctx);
  expect(removed.servers).toEqual([]);
  expect(readFile(project.id).mcpServers).toEqual({});

  const removeAgain = await failureOf(() =>
    removeProjectMcpServer({ projectId: project.id, name: "demo" }, ctx),
  );
  expect(removeAgain.code).toBe("not_found");
});
