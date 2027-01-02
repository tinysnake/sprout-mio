import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { startModelFixture } from "../../scripts/verify/lib/model-fixture.mjs";
import { remoteEnvironmentId } from "../../src/contracts/environment.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const directory = mkdtempSync(join(tmpdir(), "p4b-tools-runner-"));
const evidencePath =
  process.env.SPROUT_REMOTE_TOOLS_EVIDENCE ?? "/tmp/p4b-tools-runner-evidence.json";
const projectId = "prj_00000000";
const machineId = "mch_00000000";
const environmentId = remoteEnvironmentId(projectId, machineId);
const requestId = "req_00000000";
const serverRequestId = "req_00000000";
const executionId = "exe_00000000";
const secret = randomBytes(32).toString("base64url");
let validCalls = 0;
let identityInjected = false;
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    const request = JSON.parse(body);
    validCalls += 1;
    identityInjected =
      req.url === "/api/remote/agent" &&
      req.method === "POST" &&
      req.headers.authorization === `Bearer ${secret}` &&
      !req.headers.origin &&
      !req.headers.cookie &&
      request.call.input.projectId === projectId &&
      request.call.input.environmentId === environmentId &&
      !Object.hasOwn(request.call.input, "instanceId") &&
      !Object.hasOwn(request.call.input, "runId");
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        ok: true,
        requestId: serverRequestId,
        data: {
          lease: {
            projectId,
            environmentId,
            machineId,
            generation: 0,
            state: "free",
            holderInstanceId: null,
            ownerKind: null,
            holderCrewChatId: null,
            changedAt: "2026-10-24T00:00:00.000Z",
            pendingMutationId: null,
            // 租约视图的必填字段（src/contracts/lease.ts 的 leaseViewSchema）：free 租约没有挂靠。
            escrow: null,
          },
          mutation: null,
        },
      }),
    );
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const probePath = join(directory, "probe.mjs");
const resultPath = join(directory, "probe.json");
const actualEntry = pathToFileURL(join(root, "pi/sprout-extension.ts")).href;
// 期望工具名从契约推导（由 tsx 加载 TypeScript 契约），probe 只拿到名词表，不写死数量。
const { approvalToolInputSchemas } = await import(
  pathToFileURL(join(root, "src/contracts/approval-card.ts")).href
);
const { remoteToolInputSchemas } = await import(
  pathToFileURL(join(root, "src/contracts/remote.ts")).href
);
const { taskToolInputSchemas } = await import(
  pathToFileURL(join(root, "src/contracts/task.ts")).href
);
const { infoHubToolInputSchemas } = await import(
  pathToFileURL(join(root, "src/contracts/info-hub-query.ts")).href
);
// 工具面从契约推导：remote、task、info-hub 各有一份输入 schema 表；sprout_status
// 的参数在 src/extension/status.ts 里内联声明；宿主时钟、等待与 git 工具由 runner 注册，
// 没有公共契约表，在这里点名列出。
const { crewDelegationToolInputSchemas, delegationToolInputSchemas } = await import(
  pathToFileURL(join(root, "src/contracts/delegation.ts")).href
);
const registryOnly = [
  "sprout_chat_send",
  ...Object.keys(crewDelegationToolInputSchemas),
  ...Object.keys(delegationToolInputSchemas),
].sort();
const expectedToolNames = [
  ...registryOnly.filter((name) => name !== "sprout_chat_send"),
  ...Object.keys(remoteToolInputSchemas),
  ...Object.keys(taskToolInputSchemas),
  ...Object.keys(infoHubToolInputSchemas),
  ...Object.keys(approvalToolInputSchemas),
  "sprout_status",
  "current_time",
  "sleep",
  "git_read",
].sort();
// 远程执行工具使用 environmentId 标识其执行环境。
const requiresEnvironment = (schema) => {
  const shape =
    schema?.shape ?? Object.assign({}, ...(schema?.options ?? []).map((option) => option.shape));
  const field = shape?.environmentId;
  return Boolean(field) && !field.isOptional();
};
const environmentScopedToolNames = Object.keys(remoteToolInputSchemas)
  .filter((name) => requiresEnvironment(remoteToolInputSchemas[name]))
  .sort();
writeFileSync(
  probePath,
  `
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import actualEntry from ${JSON.stringify(actualEntry)};
const expectedToolNames = ${JSON.stringify(expectedToolNames)};
const environmentScopedToolNames = ${JSON.stringify(environmentScopedToolNames)};
export default function probe(pi) {
  actualEntry(pi);
  const registered = new Map();
  const register = pi.registerTool.bind(pi);
  pi.registerTool = (tool) => { registered.set(tool.name, tool); register(tool); };
  pi.on('session_start', async () => {
    const tools = [...registered.values()];
    // 工具面数量从契约推导，不写死常量：新增工具不会再让这里变成过期断言。
    assert.deepEqual(tools.map(tool=>tool.name).sort(), expectedToolNames);
    assert.ok(expectedToolNames.includes('sprout_remote_execution_cancel'));
    assert.ok(expectedToolNames.includes('sprout_remote_execution_log'));
    // 参数 schema 必须拒绝未知字段；联合类型的工具（如 Info Hub 的四个 view）
    // 把 additionalProperties 写在每个分支上，而不是顶层。
    const rejectsUnknown = (schema) => {
      if (schema.additionalProperties === false) return true;
      const branches = schema.anyOf ?? schema.oneOf;
      return Array.isArray(branches) && branches.length > 0 && branches.every(rejectsUnknown);
    };
    // Task/Chat/Approval 工具从 run 的授权里取 Project 与 Chat。
    for (const tool of tools) {
      assert.equal(tool.parameters.type, 'object', tool.name + ' parameters root must be object');
      assert.ok(rejectsUnknown(tool.parameters), tool.name + ' parameters must reject unknown fields');
      assert.equal(
        (tool.parameters.required ?? []).includes('environmentId'),
        environmentScopedToolNames.includes(tool.name),
        tool.name,
      );
    }
    for (const name of ['sprout_remote_execution_cancel', 'sprout_remote_execution_log']) {
      const schema = registered.get(name).parameters;
      assert.ok(schema.required.includes('environmentId'), name + ' must require an explicit Environment');
      assert.equal(schema.additionalProperties, false);
      const missing = await registered.get(name).execute('missing', {executionId:${JSON.stringify(executionId)}});
      assert.equal(missing.isError, true);
      assert.equal(missing.details.error.code, 'validation_failed');
    }
    const slept = await registered.get('sleep').execute('sleep', {ms:1});
    assert.equal(slept.isError, false);
    assert.equal(slept.details.outcome, 'slept');
    assert.equal(slept.details.sleptMs, 1);
    // 旧的 waitMs 是 worker 快照窗口，已移出工具面；创建工具现在只接受 blockMs。
    const legacyWait = await registered.get('sprout_remote_shell').execute('legacy', {environmentId:${JSON.stringify(environmentId)},authorizationGeneration:1,command:'true',waitMs:1000});
    assert.equal(legacyWait.isError, true);
    assert.equal(legacyWait.details.error.code, 'validation_failed');
    assert.ok(legacyWait.details.error.message.includes('blockMs'), 'waitMs rejection must point at blockMs');
    const negativeBlock = await registered.get('sprout_remote_execution_wait').execute('block', {environmentId:${JSON.stringify(environmentId)},executionId:${JSON.stringify(executionId)},blockMs:-1});
    assert.equal(negativeBlock.isError, true);
    assert.equal(negativeBlock.details.error.code, 'validation_failed');
    const abortController = new AbortController();
    abortController.abort();
    const cancelledWait = await registered.get('sprout_remote_execution_wait').execute('wait', {environmentId:${JSON.stringify(environmentId)},executionId:${JSON.stringify(executionId)}}, abortController.signal);
    assert.equal(cancelledWait.isError, false);
    assert.equal(cancelledWait.details.outcome, 'cancelled');
    const shell = registered.get('sprout_remote_shell');
    const missing = await shell.execute('missing', {authorizationGeneration:1,command:'true'});
    const forgedRequestId = await shell.execute('forged-request-id', {environmentId:${JSON.stringify(environmentId)},requestId:${JSON.stringify(requestId)},authorizationGeneration:1,command:'true'});
    assert.equal(forgedRequestId.isError, true);
    assert.equal(forgedRequestId.details.error.code, 'validation_failed');
    assert.equal(missing.isError, true);
    assert.equal(missing.details.error.code, 'validation_failed');
    const get = registered.get('sprout_lease_get');
    for (const forged of [{projectId:'prj_11111111'}, {instanceId:'ins_11111111'}, {runId:'run_11111111'}]) {
      const denied = await get.execute('forged', {environmentId:${JSON.stringify(environmentId)},...forged});
      assert.equal(denied.isError, true);
      assert.equal(denied.details.error.code, 'validation_failed');
    }
    const valid = await get.execute('valid', {environmentId:${JSON.stringify(environmentId)}});
    assert.equal(valid.isError, false, JSON.stringify(valid.details));
    assert.equal(valid.details.data.lease.projectId, ${JSON.stringify(projectId)});
    const cancel = registered.get('sprout_remote_execution_cancel');
    const cancelled = await cancel.execute('cancel', {environmentId:${JSON.stringify(environmentId)},executionId:${JSON.stringify(executionId)},authorizationGeneration:1,policy:'kill',termWaitMs:10001});
    assert.equal(cancelled.isError, true);
    assert.equal(cancelled.details.error.code, 'validation_failed');
    const log = registered.get('sprout_remote_execution_log');
    const oversized = await log.execute('log', {environmentId:${JSON.stringify(environmentId)},executionId:${JSON.stringify(executionId)},cursor:null,limitBytes:65537});
    assert.equal(oversized.isError, true);
    assert.equal(oversized.details.error.code, 'validation_failed');
    writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
      toolNames: tools.map(tool=>tool.name).sort(),
      schemas: Object.fromEntries(tools.map(tool=>[tool.name,tool.parameters])),
      missingEnvironmentRejected:true, forgedIdentityRejected:true, validCallSucceeded:true,
      termWaitRejected:true, limitBytesRejected:true, localSleepSucceeded:true, legacyWaitMsRejected:true, negativeBlockMsRejected:true, executionWaitCancelled:true
    }));
  });
}
`,
);
let runner;
let fixture;
try {
  fixture = await startModelFixture({ privateDir: directory });
  runner = spawn(process.execPath, ["--import", "tsx", join(root, "scripts/pi-host-runner.mjs")], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      PI_TELEMETRY: "0",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
    },
  });
  // Consume private runner streams without echoing any protocol or session content.
  let buffer = "";
  let ready;
  const opened = new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error("runner ready timed out")), 45000);
    runner.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let event;
        try {
          event = JSON.parse(raw);
        } catch {
          continue;
        }
        if (event.type === "ready") {
          ready = event.snapshot;
          clearTimeout(timer);
          done();
        }
        if (event.type === "failure") {
          clearTimeout(timer);
          reject(new Error(`runner ${event.code}: ${event.message}`));
        }
      }
    });
    runner.stderr.on("data", () => {});
    runner.on("error", () => {
      clearTimeout(timer);
      reject(new Error("runner failed to spawn"));
    });
    runner.on("exit", () => {
      if (!ready) {
        clearTimeout(timer);
        reject(new Error("runner exited before ready"));
      }
    });
  });
  const runId = "run_00000000";
  runner.stdin.write(
    `${JSON.stringify({
      type: "open",
      side: "working",
      id: runId,
      instanceId: "ins_00000000",
      sessionId: randomUUID(),
      sessionDirectory: join(directory, "sessions"),
      cwd: join(directory, "workspace"),
      agentDir: fixture.agentDir,
      profileDir: fixture.profileDir,
      providerDir: fixture.profileDir,
      extensionPath: probePath,
      // 协议必填字段（src/server/pi-host/protocol.ts 的 OpenSession）：缺省等同 disabled，但必须显式写出。
      resources: { kind: "disabled" },
      profile: {
        id: "cfg_00000000-0000-4000-8000-000000000000",
        name: "Remote tools verification",
        persona: "Verification only.",
        harness: "pi",
        model: fixture.model("status"),
        updatedAt: "2026-10-24T00:00:00.000Z",
      },
      remote: {
        endpoint: `http://127.0.0.1:${port}/api/remote/agent`,
        secret,
        projectId,
      },
    })}\n`,
  );
  await opened;
  const probe = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(validCalls, 1);
  assert.equal(identityInjected, true);
  assert.ok(!JSON.stringify(ready).includes(secret));
  assert.ok(!Object.hasOwn(ready, "remote"));
  const inactive = probe.toolNames.filter((name) => !ready.tools.includes(name));
  assert.deepEqual(inactive, registryOnly);
  const evidence = {
    ...probe,
    sdkVersion: ready.sdkVersion,
    identityInjected: true,
    httpCalls: validCalls,
    grantAbsentFromSnapshot: true,
    directLoopbackDespiteProxy: true,
    scope:
      "Real pi-host-runner and installed SDK; controlled real HTTP transport endpoint. Production grant authorization, SQLite, macOS Worker execution and Chromium are integration checks, not exercised by this transport probe.",
  };
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  console.log(
    `PASS real runner: ${probe.toolNames.length} tools (registry-derived); N12 missing Environment rejected; forged identity rejected; termWaitMs/limitBytes rejected; legacy waitMs rejected in favor of blockMs; execution wait tool cancels; 1 HTTP call with injected Project; safe evidence ${evidencePath}`,
  );
} finally {
  if (runner && runner.exitCode === null) {
    runner.stdin.end(`${JSON.stringify({ type: "close", id: "run_00000000" })}\n`);
    const timer = setTimeout(() => runner.kill("SIGKILL"), 3000);
    await once(runner, "exit");
    clearTimeout(timer);
  }
  await fixture?.close();
  server.closeAllConnections();
  server.close();
  rmSync(directory, { recursive: true, force: true });
}
