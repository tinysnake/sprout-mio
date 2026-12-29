import { once } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { createRemoteClient } from "../src/extension/remote-client";
import { registerRemoteTools } from "../src/extension/remote-tools";
import type { SproutExtensionAPI } from "../src/extension/types";

type Tool = Parameters<SproutExtensionAPI["registerTool"]>[0];
const projectId = "prj_00000000";
const calls = [
  {
    name: "sprout_resource_request",
    input: {
      crewChatId: "cnv_00000000",
      crewEpoch: 0,
      subjectKind: "delegation",
      delegationId: "dlg_00000000",
      attempt: 1,
      runId: "run_00000000",
      environmentId: "env_workspace",
      operations: ["shell"],
      clientRequestId: "resource-request",
    },
  },
  {
    name: "sprout_resource_list",
    input: {},
  },
  {
    name: "sprout_lease_acquire",
    input: {
      environmentId: "env_0000000000000000",
      requestId: "req_00000000",
      expectedGeneration: 0,
    },
  },
  {
    name: "sprout_remote_shell",
    input: {
      environmentId: "env_0000000000000000",
      requestId: "req_00000000",
      authorizationGeneration: 1,
      command: "pwd",
      blockMs: 0,
    },
  },
];

async function withTools(
  status: number,
  body: string,
  check: (tools: Map<string, Tool>) => Promise<void>,
) {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  try {
    const tools = new Map<string, Tool>();
    registerRemoteTools(
      {
        registerTool: (tool) => {
          tools.set(tool.name, tool);
        },
      },
      createRemoteClient({
        endpoint: `http://127.0.0.1:${port}/api/remote/agent`,
        secret: "a".repeat(43),
        projectId,
        expiresAt: "2026-10-24T00:15:00.000Z",
      }),
    );
    await check(tools);
    expect(requests).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe("Crew resource path model-visible errors", () => {
  it.each(calls)("preserves a coded 403 in $name without retrying", async ({ name, input }) => {
    const error = { code: "forbidden", message: "crew_epoch_changed", requestId: "server-denied" };
    await withTools(
      403,
      JSON.stringify({ ok: false, error, requestId: error.requestId }),
      async (tools) => {
        const result = await tools.get(name)!.execute("resource-path", input);
        const expected = { outcome: "rejected", status: 403, error, requestId: error.requestId };
        expect(result.isError).toBe(true);
        expect(result.details).toEqual(expected);
        expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
      },
    );
  });

  const requestId = "req_server_00000000";
  const resourceRow = (overrides: Record<string, unknown> = {}) => ({
    id: "9b2f0c34-7a11-4d2e-9f3a-1c5e7b8d0a21",
    projectId,
    crewChatId: "cnv_00000000",
    crewEpoch: 0,
    revision: 0,
    subjectKind: "delegation",
    delegationId: "dlg_00000000",
    attempt: 1,
    runId: "run_00000000",
    instanceId: "ins_00000000",
    chatId: "cnv_00000001",
    environmentId: "env_workspace",
    incarnation: null,
    operationsJson: JSON.stringify(["shell"]),
    clientRequestId: "resource-request",
    payloadHash: "a".repeat(64),
    approval: "pending",
    approvedByProfileId: null,
    approvedByInstanceId: null,
    state: "queued",
    mutationId: null,
    grantId: null,
    generation: null,
    createdAt: "2026-10-24T00:00:00.000Z",
    updatedAt: "2026-10-24T00:00:01.000Z",
    releasedAt: null,
    reason: null,
    ...overrides,
  });
  const listBody = {
    projectId,
    workspaces: [
      {
        projectId,
        environmentId: "env_workspace",
        kind: "worktree",
        description: "Crew workspace",
        generation: 1,
        state: "held",
        holderInstanceId: null,
        ownerKind: "crew",
        changedAt: "2026-10-24T00:00:00.000Z",
        resourceState: "ready",
      },
    ],
  };

  async function expectSuccess(name: string, input: Record<string, unknown>, data: unknown) {
    await withTools(200, JSON.stringify({ ok: true, data, requestId }), async (tools) => {
      const result = await tools.get(name)!.execute("resource-path", input);
      expect(result.isError).toBe(false);
      expect(result.details).toEqual({ outcome: "succeeded", data, requestId });
    });
  }

  it("accepts a successful resource request row including server-assigned environmentId", async () => {
    const row = resourceRow({ environmentId: "ws_00000000" });
    const input = {
      crewChatId: "cnv_00000000",
      crewEpoch: 0,
      subjectKind: "delegation",
      delegationId: "dlg_00000000",
      attempt: 1,
      runId: "run_00000000",
      operations: ["shell"],
      clientRequestId: "resource-request",
    };
    await expectSuccess("sprout_resource_request", input, row);
    await expectSuccess(
      "sprout_resource_request",
      { ...input, environmentId: "env_workspace" },
      resourceRow(),
    );
  });

  it("accepts a successful resource list", async () => {
    await expectSuccess("sprout_resource_list", {}, listBody);
  });

  it("accepts successful approve and revoke decisions", async () => {
    const decision = {
      resourceRequestId: "9b2f0c34-7a11-4d2e-9f3a-1c5e7b8d0a21",
      crewEpoch: 0,
      expectedRevision: 0,
    };
    const approved = resourceRow({
      approval: "approved",
      approvedByProfileId: "agp_00000000",
      approvedByInstanceId: "ins_00000000",
      revision: 1,
    });
    await expectSuccess("sprout_resource_approve", decision, approved);
    const revoked = resourceRow({
      approval: "revoked",
      state: "released",
      revision: 2,
      releasedAt: "2026-10-24T00:00:02.000Z",
      reason: "lead_revoked",
    });
    await expectSuccess("sprout_resource_revoke", { ...decision, expectedRevision: 1 }, revoked);
  });

  it("accepts a successful release", async () => {
    const released = resourceRow({
      id: "9b2f0c34-7a11-4d2e-9f3a-1c5e7b8d0a21",
      state: "releasing",
      mutationId: "lmu_00000000",
      revision: 3,
      reason: "worker_released",
    });
    await expectSuccess("sprout_resource_release", { resourceRequestId: released.id }, released);
  });

  it("accepts a successful takeover returning a new target row", async () => {
    const takeover = {
      resourceRequestId: "9b2f0c34-7a11-4d2e-9f3a-1c5e7b8d0a21",
      target: {
        subjectKind: "delegation",
        delegationId: "dlg_00000001",
        attempt: 1,
        runId: "run_00000001",
      },
      clientRequestId: "resource-takeover",
    };
    const target = resourceRow({
      id: "5e4a1b2c-8d3f-4e5a-9b6c-7d8e9f0a1b2c",
      runId: "run_00000001",
      delegationId: "dlg_00000001",
      clientRequestId: "resource-takeover",
      approval: "approved",
      approvedByProfileId: "agp_00000000",
      approvedByInstanceId: "ins_00000000",
      revision: 1,
    });
    await expectSuccess("sprout_resource_takeover", takeover, target);
  });

  for (const body of [
    "not JSON",
    JSON.stringify({ ok: false, error: { code: "forbidden", message: 42 }, requestId: "bad" }),
  ]) {
    it.each(calls)(
      `keeps an unparseable or invalid envelope unknown in $name (${body})`,
      async ({ name, input }) => {
        await withTools(403, body, async (tools) => {
          const result = await tools.get(name)!.execute("resource-path", input);
          expect(result.isError).toBe(true);
          expect(result.details).toMatchObject({ outcome: "unknown", reason: "invalid_response" });
          const content = result.content[0]!;
          expect(content.type).toBe("text");
          if (content.type === "text") expect(JSON.parse(content.text)).toEqual(result.details);
        });
      },
    );
  }
});
