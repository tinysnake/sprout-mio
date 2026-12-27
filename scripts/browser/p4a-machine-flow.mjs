import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import Database from "better-sqlite3";
import { chromium } from "playwright";
import {
  applySessionCookie,
  ensureAdminSession,
  resolveAuthCredentials,
  seedTestAccount,
} from "./auth-flow.mjs";
import { createProject, waitForChats } from "./ui-navigation.mjs";

const evidence = mkdtempSync(resolve(".verify/p4a-machine-flow-"));
const installation = mkdtempSync(join(tmpdir(), "sprout-ui-worker-"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "sprout-machine-root-")));
const nextRoot = realpathSync(mkdtempSync(join(tmpdir(), "sprout-machine-root-next-")));
const base = process.env.BASE_URL ?? "http://127.0.0.1:3120";
const port = new URL(base).port;
const database = join(evidence, "machine.sqlite");
const env = {
  ...process.env,
  DATABASE_URL: database,
  APP_ORIGIN: base,
  PORT: port,
  NITRO_PORT: port,
  NODE_ENV: "production",
  BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
  SPROUT_PI_ENABLED: "false",
  NO_PROXY: "localhost,127.0.0.1,::1",
  no_proxy: "localhost,127.0.0.1,::1",
};
const children = [];
function launch(args, name, options = {}) {
  const fd = openSync(join(evidence, name), "w", 0o600);
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", fd, fd], ...options });
  closeSync(fd);
  child.done = new Promise((done, reject) => {
    child.once("exit", (code) => done(code));
    child.once("error", reject);
  });
  children.push(child);
  return child;
}
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, label) {
  for (let n = 0; n < 150; n++) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error(`Timeout ${label}`);
}
/**
 * 自动重取的确定性来源：机器页只在 revision 变化时整页重取，不再有五秒定时器。
 * 因此等「一次 revision 读取之后的 getMachineFn」，而不是等某个周期到点。
 */
function waitForRevisionRefresh(page, ids) {
  assert(ids.getMachineActivityFn, "build must expose getMachineActivityFn");
  let revisionRead = false;
  return new Promise((done) => {
    const listener = (response) => {
      const url = response.url();
      if (url.endsWith(`/_serverFn/${ids.getMachineActivityFn}`)) {
        revisionRead = true;
        return;
      }
      if (!revisionRead || !url.endsWith(`/_serverFn/${ids.getMachineFn}`)) return;
      page.off("response", listener);
      done();
    };
    page.on("response", listener);
  });
}
const passes = [];
async function assertDetailPresentation(page, status) {
  const facts = await page.evaluate(() => {
    const section = document.querySelector('[data-testid="machine-enrollment-section"]');
    const connection = document.querySelector('[data-testid="machine-connection-section"]');
    const pairing = document.querySelector('[data-testid="machine-pairing"]');
    const install = document.querySelector('[data-testid="machine-install"]');
    return {
      enrollmentFirst: Boolean(
        section && section.compareDocumentPosition(connection) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
      pairingBeforeInstall: Boolean(
        pairing && pairing.compareDocumentPosition(install) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
      sectionTop: section?.getBoundingClientRect().top ?? null,
      sectionBottom: section?.getBoundingClientRect().bottom ?? null,
      connectionTop: connection.getBoundingClientRect().top,
    };
  });
  assert.equal(facts.enrollmentFirst, status === "pending");
  assert.equal(facts.pairingBeforeInstall, status === "pending", "待配对时配对必须先于安装");
  if (status === "active") {
    assert.equal(await page.getByTestId("machine-enrollment-status").count(), 0);
    assert.equal(await page.getByTestId("machine-enrollment-panel").count(), 0);
    const text = await page.getByTestId("machine-detail-page").innerText();
    assert.equal((text.match(/已配对/g) ?? []).length, 1);
    assert.doesNotMatch(text, /配对状态|票据到期|Worker 使用本机保存的身份重新连接/);
    const run = await page.getByTestId("machine-command-run").innerText();
    assert.match(run, /run --state-dir/);
    assert.doesNotMatch(run, /--ticket|--allow-http/);
  }
  if (status === "pending") assert.ok(facts.sectionBottom <= facts.connectionTop + 1);
  const note = page.getByTestId("machine-http-note");
  assert.equal(await note.isVisible(), false, "协议说明默认收起");
  await page.getByTestId("machine-http-help").click();
  await note.waitFor({ state: "visible" });
  const text = await note.innerText();
  assert.match(text, /默认只接受 loopback HTTP/);
  assert.match(text, /HTTPS 无需开关/);
  assert.match(text, /--server.*http:\/\/127\.0\.0\.1:3330/);
  assert.match(text, /init 时显式添加 --allow-http <完整 origin>/);
  assert.match(text, /只对该完整 origin（含端口）生效/);
  assert.match(text, /不放开同网段其他地址/);
  assert.match(text, /身份文件/);
  assert.doesNotMatch(text, /HTTP\s*开箱可用|http\s*开箱可用|没有 --allow-http|不支持通过配置放开/);
  await page.getByRole("button", { name: "关闭对话框" }).click();
  await note.waitFor({ state: "hidden" });
  const shellSummary = page.getByTestId("machine-shell-summary");
  const shellDetails = page.getByTestId("machine-shell-details");
  if (status === "pending") {
    assert.equal(await shellSummary.count(), 0);
    assert.equal(await shellDetails.count(), 0);
    assert.match(await page.getByTestId("machine-detail-page").innerText(), /Worker 已断连/);
    return { ...facts, shellAbsent: true };
  }
  assert.equal(await shellSummary.getAttribute("aria-expanded"), "false");
  assert.equal(await shellDetails.isVisible(), false);
  assert.equal(await shellSummary.getAttribute("aria-haspopup"), "dialog");
  await shellSummary.click();
  await shellDetails.waitFor({ state: "visible" });
  assert.equal(await shellSummary.getAttribute("aria-expanded"), "true");
  if (status === "active") {
    assert.ok((await page.getByTestId("machine-shell-item").count()) > 0);
    assert.match(await shellDetails.innerText(), /\//);
    assert.match(await shellDetails.innerText(), /自检/);
  }
  await page.keyboard.press("Escape");
  await shellDetails.waitFor({ state: "hidden" });
  assert.equal(await shellSummary.getAttribute("aria-expanded"), "false");
  return { ...facts, shellExpanded: ["false", "true", "false"] };
}

function pass(name, facts = {}) {
  passes.push({ name, ...facts });
  console.log(`PASS ${name}`);
  writeFileSync(join(evidence, "results.json"), JSON.stringify(passes, null, 2));
}
const req = createRequire(import.meta.resolve("@tanstack/react-start"));
const clientReq = createRequire(req.resolve("@tanstack/start-client-core/package.json"));
const { fromCrossJSON, toJSON } = clientReq("seroval");
function functionIds() {
  const walk = (path) =>
    readdirSync(path, { withFileTypes: true }).flatMap((item) =>
      item.isDirectory()
        ? walk(join(path, item.name))
        : item.name.endsWith(".mjs")
          ? [readFileSync(join(path, item.name), "utf8")]
          : [],
    );
  return Object.fromEntries(
    [
      ...walk(".output/server")
        .join("\n")
        .matchAll(/id: "([0-9a-f]{64})",\s*\n\s*name: "(\w+)"/g),
    ].map((m) => [m[2], m[1]]),
  );
}
async function assertPortFree() {
  const inUse = await fetch(base + "/api/health")
    .then(() => true)
    .catch(() => false);
  if (inUse)
    throw new Error(
      `${base} 已有进程在监听：门禁会连到别人的库上，静默给出错误结论。先释放端口再跑。`,
    );
}
let browser;
let db;
try {
  await assertPortFree();
  const server = launch([".output/server/index.mjs"], "production.log");
  await until(async () => {
    try {
      return (await fetch(base + "/api/health")).ok;
    } catch {
      return false;
    }
  }, "production health");
  const ids = functionIds();
  browser = await chromium.launch();
  // 这个门禁靠 page.route 拦住 getMachineFn 来模拟「刷新还在路上」；该 server fn 在
  // 只读离线白名单里，service worker 会先接住它，路由就永远不触发。PWA 缓存行为
  // 由 p7-client-pwa 证明，这里不看 service worker。
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  const browserRpcs = new Set();
  page.on("request", (request) => {
    for (const [name, id] of Object.entries(ids))
      if (request.url().endsWith(`/_serverFn/${id}`)) browserRpcs.add(name);
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  const ownerAuth = resolveAuthCredentials({
    email: `machine-owner-${randomBytes(8).toString("hex")}@example.test`,
    password: randomBytes(24).toString("base64url"),
    name: "machine-owner",
  });
  await ensureAdminSession(page, { ...ownerAuth, base });
  await waitForChats(page);
  const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  async function rpc(name, data, actor = cookie) {
    assert(ids[name], `production registration ${name}`);
    const response = await fetch(`${base}/_serverFn/${ids[name]}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tsr-serverfn": "true",
        origin: base,
        ...(actor ? { cookie: actor } : {}),
      },
      body: JSON.stringify(toJSON({ data })),
    });
    assert.equal(response.status, 200);
    const encoded = await response.json();
    const decoded = encoded.t ? fromCrossJSON(encoded, { refs: new Map() }) : encoded;
    return decoded.result ?? decoded;
  }
  await page.getByRole("link", { name: "Machines", exact: true }).click();
  assert.equal(await page.getByTestId("nav-machines").getAttribute("aria-current"), "page");
  await page.getByTestId("new-machine-trigger").click();
  await page.getByTestId("machine-name-input").fill("Production Mac");
  await page.getByTestId("machine-create-submit").click();
  await page.getByTestId("machine-detail-id").waitFor();
  const machineId = (await page.getByTestId("machine-detail-id").innerText()).trim();
  await page.getByTestId("machine-ticket-hidden").waitFor();
  const pendingPresentation = await assertDetailPresentation(page, "pending");
  await page.getByTestId("machine-ticket-toggle").click();
  const ticket = await page.getByTestId("machine-ticket-value").innerText();
  assert.equal(ticket.length, 43);
  await page.getByTestId("machine-ticket-toggle").click();
  const leaked = await page.evaluate(
    (value) =>
      JSON.stringify({
        local: Object.entries(localStorage),
        session: Object.entries(sessionStorage),
        state: history.state,
        url: location.href,
      }).includes(value),
    ticket,
  );
  assert.equal(leaked, false);
  await page.screenshot({ path: join(evidence, "created-ticket-hidden-1440.png"), fullPage: true });
  pass("real browser create and transient hidden ticket", { machineId, pendingPresentation });
  await page.getByTestId("machine-renew").click();
  await until(
    async () => !(await page.getByTestId("machine-renew").isDisabled()),
    "browser renewal",
  );
  await page.getByTestId("machine-ticket-toggle").click();
  const enrollmentTicket = await page.getByTestId("machine-ticket-value").innerText();
  assert.equal(enrollmentTicket.length, 43);
  assert(enrollmentTicket !== ticket, "renewal replaces the creation ticket");
  await page.getByTestId("machine-ticket-toggle").click();
  db = new Database(database);
  const credential = db
    .prepare("SELECT ticket_hash FROM machine_credential WHERE machine_id = ?")
    .get(machineId);
  assert.equal(
    credential.ticket_hash === createHash("sha256").update(enrollmentTicket).digest("hex"),
    true,
    "server credential matches the renewed ticket",
  );
  await page.getByTestId("machine-detail-back").click();
  await page.getByTestId("machine-list").waitFor();
  // 首次 revision 读取（null → rN）会触发一次自动重取；监听要在进入页面之前挂好，
  // 否则会像旧代码那样等一个不存在的五秒周期。
  const pendingAutoRefresh = waitForRevisionRefresh(page, ids);
  await page.getByTestId("machine-item").filter({ hasText: "Production Mac" }).click();
  assert.equal((await page.getByTestId("machine-detail-id").innerText()).trim(), machineId);
  await page.getByTestId("machine-ticket-hidden").waitFor();
  await page.getByTestId("machine-ticket-toggle").click();
  const reopenedTicket = await page.getByTestId("machine-ticket-value").innerText();
  assert(reopenedTicket !== ticket, "returning to Machine must not resurrect the creation ticket");
  assert.equal(reopenedTicket === enrollmentTicket, true, "returning retains the renewed ticket");
  await page.getByTestId("machine-ticket-toggle").click();
  await pendingAutoRefresh;
  await page.getByTestId("machine-ticket-toggle").click();
  assert.equal(
    await page.getByTestId("machine-ticket-value").innerText(),
    enrollmentTicket,
    "自动刷新保留本次会话续签后的票据",
  );
  assert.match(await page.getByTestId("machine-detail-enrollment").innerText(), /待配对/);
  await page.getByTestId("machine-ticket-toggle").click();
  pass("renewal replaces creation result across list and detail navigation", {
    renewChangedTicket: true,
    serverHashMatchesRenewed: true,
    creationTicketResurrected: false,
    renewedTicketRestored: true,
  });
  await page.getByTestId("machine-root-directory").fill(root);
  await page.getByTestId("machine-root-submit").click();
  await page.getByTestId("machine-root-success").waitFor();
  assert((await page.getByTestId("machine-root-current").innerText()).includes(root));
  copyFileSync("dist/worker/main.js", join(installation, "main.mjs"));
  const ticketFile = join(installation, "ticket");
  writeFileSync(ticketFile, reopenedTicket, { mode: 0o600 });
  const stateDir = join(installation, "identity");
  const init = launch(
    [
      join(installation, "main.mjs"),
      "init",
      "--server",
      base,
      "--machine",
      machineId,
      "--state-dir",
      stateDir,
      "--ticket-file",
      ticketFile,
    ],
    "init.log",
    { cwd: installation },
  );
  assert.equal(await init.done, 0);
  unlinkSync(ticketFile);
  let worker = launch(
    [join(installation, "main.mjs"), "run", "--state-dir", stateDir],
    "worker.log",
    { cwd: installation },
  );
  await until(
    async () => (await rpc("getMachineFn", { machineId })).data.connection.kind === "online",
    "Worker online",
  );
  await page.getByTestId("machine-refresh").click();
  await page.getByTestId("machine-detail-enrollment").filter({ hasText: "已配对" }).waitFor();
  await page.getByTestId("machine-detail-connection").getByText("在线", { exact: true }).waitFor();
  assert.equal(await page.getByTestId("machine-ticket-value").count(), 0);
  const activePresentation = await assertDetailPresentation(page, "active");
  pass("independently copied POSIX Worker connects and refresh reads active identity", {
    activePresentation,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    installation,
  });
  const projectA = await createProject(page, { name: "Machine Project A", description: "A" });
  const projectB = await createProject(page, { name: "Machine Project B", description: "B" });
  for (const project of [projectA, projectB]) {
    mkdirSync(join(root, project.id));
    mkdirSync(join(nextRoot, project.id));
  }
  async function openBinding(project) {
    await page.goto(`${base}${project.path}/settings`);
    const settingsUrl = page.url();
    await page.getByTestId("project-machine-select").selectOption(machineId);
    await page.getByTestId("machine-binding-form").waitFor();
    assert.equal(page.url(), settingsUrl, "selecting Machine stays in Project settings");
  }
  async function openDetail(project) {
    await page.goto(`${base}/machines/${machineId}?projectId=${project.id}`);
    await page.getByTestId("machine-binding-form").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("projectId"), project.id);
  }
  await openBinding(projectA);
  await page.getByTestId("machine-binding-description").fill("Project A directory");
  await page.getByTestId("machine-binding-submit").click();
  const settingsAUrl = page.url();
  await page.getByTestId("machine-binding-success").waitFor();
  assert.equal(page.url(), settingsAUrl);
  await page
    .getByTestId("info-hub-machine-binding")
    .filter({ hasText: "Project A directory" })
    .waitFor();
  await page.screenshot({
    path: join(evidence, "settings-inline-binding-saved.png"),
    fullPage: true,
  });
  await openDetail(projectA);
  await until(
    async () =>
      (await rpc("getMachineFn", { machineId, projectId: projectA.id })).data.bindings[0]
        ?.observation?.current,
    "directory observation",
  );
  await page.getByTestId("machine-refresh").click();
  await page.getByTestId("machine-binding-observation").filter({ hasText: "当前可达" }).waitFor();
  await page.getByTestId("machine-binding-description").fill("unsaved draft");
  const refreshPattern = `**/_serverFn/${ids.getMachineFn}`;
  let releaseDraftRefresh;
  let draftRefreshStarted;
  const draftRefreshGate = new Promise((done) => (releaseDraftRefresh = done));
  const draftRefreshRequest = new Promise((done) => (draftRefreshStarted = done));
  await page.route(
    refreshPattern,
    async (route) => {
      draftRefreshStarted();
      await draftRefreshGate;
      await route.continue();
    },
    { times: 1 },
  );
  const draftRefreshResponse = page.waitForResponse((response) =>
    response.url().endsWith(`/_serverFn/${ids.getMachineFn}`),
  );
  await page.getByTestId("machine-refresh").click();
  await draftRefreshRequest;
  assert.equal(await page.getByTestId("machine-binding-description").inputValue(), "unsaved draft");
  releaseDraftRefresh();
  await draftRefreshResponse;
  await page.unroute(refreshPattern);
  assert.equal(await page.getByTestId("machine-binding-description").inputValue(), "unsaved draft");
  await page.reload();
  assert.equal(
    await page.getByTestId("machine-binding-description").inputValue(),
    "Project A directory",
  );
  assert.equal(
    await page.getByTestId("machine-detail-back").getAttribute("href"),
    `${projectA.path}/settings`,
  );
  const rowA = db
    .prepare(
      "SELECT description, revision FROM project_machine WHERE project_id=? AND machine_id=?",
    )
    .get(projectA.id, machineId);
  const observationA = db
    .prepare(
      "SELECT real_path FROM directory_observation WHERE project_id=? AND machine_id=? ORDER BY generation DESC, seq DESC LIMIT 1",
    )
    .get(projectA.id, machineId);
  assert.equal(observationA.real_path, join(root, projectA.id));
  assert(
    (await page.getByTestId("machine-binding-path").innerText()).includes(observationA.real_path),
  );
  await page.screenshot({ path: join(evidence, "bound-current-1440-light.png"), fullPage: true });
  pass(
    "real binding persists, current observation agrees with HTTP and SQLite, refresh preserves draft",
    { projectId: projectA.id, revision: rowA.revision },
  );
  await page.getByTestId("machine-detail-back").click();
  await page.getByTestId("info-hub-project-machines").waitFor();
  await page.getByTestId("info-hub-project-machines").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: join(evidence, "project-settings-machines-1440.png"),
    fullPage: true,
  });
  assert(
    (await page.getByTestId("info-hub-project-machines").innerText()).includes("Production Mac"),
  );
  const bindingFacts = await page.getByTestId("info-hub-machine-binding").innerText();
  assert(
    bindingFacts.includes("Project A directory") && bindingFacts.includes(join(root, projectA.id)),
  );
  await page.goBack();
  await page.getByTestId("machine-detail-id").waitFor();
  await page.goForward();
  await page.getByTestId("project-machine-select").waitFor();
  await openBinding(projectB);
  await page.getByTestId("machine-binding-description").fill("Project B independent");
  await page.getByTestId("machine-binding-submit").click();
  const settingsBUrl = page.url();
  await page.getByTestId("machine-binding-success").waitFor();
  assert.equal(page.url(), settingsBUrl);
  await page.reload();
  await page.getByTestId("project-machine-select").selectOption(machineId);
  assert.equal(await page.getByTestId("machine-binding-directory").count(), 0);
  assert.equal(
    await page.getByTestId("machine-binding-description").inputValue(),
    "Project B independent",
  );
  assert.equal(
    db
      .prepare("SELECT description FROM project_machine WHERE project_id=? AND machine_id=?")
      .get(projectA.id, machineId).description,
    "Project A directory",
  );
  const browserList = await page.evaluate(
    async ({ url, body }) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tsr-serverfn": "true" },
        body: JSON.stringify(body),
      });
      return { status: response.status, encoded: await response.json() };
    },
    {
      url: `${base}/_serverFn/${ids.listProjectMachinesFn}`,
      body: toJSON({ data: { projectId: projectB.id } }),
    },
  );
  assert.equal(browserList.status, 200);
  const browserDecoded = browserList.encoded.t
    ? fromCrossJSON(browserList.encoded, { refs: new Map() })
    : browserList.encoded;
  const listed = browserDecoded.result ?? browserDecoded;
  assert.equal(listed.data.length, 1);
  assert.equal((await rpc("listMachinesFn", {})).data.length, 1);
  const hub = await rpc("getProjectInfoHubFn", { projectId: projectB.id });
  assert.equal(hub.data.machines.length, 1);
  assert.equal(hub.data.machines[0].machineId, machineId);
  assert.equal(hub.data.machines[0].projectMembership, "current");
  assert.equal(
    (await rpc("listProjectMachinesFn", { projectId: projectB.id })).data[0].bindings[0].intent
      .description,
    "Project B independent",
  );
  assert.equal(hub.data.leases.available, true);
  assert.deepEqual(hub.data.leases.items, []);
  await page.getByTestId("info-hub-leases").waitFor();
  await page.getByTestId("info-hub-leases-empty").waitFor();
  pass(
    "two Projects keep independent bindings and Info Hub exposes real Machine plus its own empty lease list",
  );
  await page.goto(`${base}/machines/${machineId}`);
  await page.getByTestId("machine-root-form").waitFor();
  await until(async () => {
    const detail = (await rpc("getMachineFn", { machineId })).data;
    return (
      detail.bindings.length === 2 &&
      detail.bindings.every(
        (item) => item.observation?.current && item.observation.fact.result.kind === "accessible",
      )
    );
  }, "two Project paths reachable");
  const conflictRefreshPattern = `**/_serverFn/${ids.getMachineFn}`;
  let refreshStarted;
  let releaseRefresh;
  const refreshRequested = new Promise((done) => (refreshStarted = done));
  const refreshGate = new Promise((done) => (releaseRefresh = done));
  await page.route(
    conflictRefreshPattern,
    async (route) => {
      refreshStarted();
      await refreshGate;
      await route.continue();
    },
    { times: 1 },
  );
  const automaticRefreshStartedAt = Date.now();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await refreshRequested;
  const automaticRefreshDelayMs = Date.now() - automaticRefreshStartedAt;
  // 重新可见时立刻补一次 revision 读并在事实变化时整页重取，不再等满旧的五秒周期。
  assert.ok(automaticRefreshDelayMs < 10_000, "详情页不需要手动刷新就会自己重新取数");
  const firstPaths = await page.getByTestId("machine-binding-path").allTextContents();
  assert.equal(firstPaths.length, 2);
  assert.notEqual(firstPaths[0], firstPaths[1]);
  for (const project of [projectA, projectB]) {
    const observed = db
      .prepare(
        "SELECT real_path FROM directory_observation WHERE machine_id=? AND project_id=? ORDER BY generation DESC, seq DESC LIMIT 1",
      )
      .get(machineId, project.id);
    assert.equal(observed.real_path, join(root, project.id));
    assert(firstPaths.some((text) => text.includes(observed.real_path)));
  }
  const rootBeforeConflict = (await rpc("getMachineFn", { machineId })).data.machine;
  const concurrentRoot = join(nextRoot, "concurrent-root");
  mkdirSync(concurrentRoot);
  // Suspend the real Worker so the UI can expose old observations before its next probe.
  worker.kill("SIGSTOP");
  try {
    await page.getByTestId("machine-root-directory").fill(nextRoot);
    const concurrentRootSave = await rpc("saveMachineRootDirectoryFn", {
      machineId,
      directory: concurrentRoot,
      expectedRevision: rootBeforeConflict.rootRevision,
    });
    assert(concurrentRootSave.ok);
    const refreshed = page.waitForResponse((response) =>
      response.url().endsWith(`/_serverFn/${ids.getMachineFn}`),
    );
    releaseRefresh();
    await refreshed;
    await until(
      async () =>
        (await page.getByTestId("machine-root-current").innerText()).includes(concurrentRoot),
      "in-flight loader displays concurrent root",
    );
    const rootWrites = [];
    const saveRootPattern = `**/_serverFn/${ids.saveMachineRootDirectoryFn}`;
    await page.route(saveRootPattern, async (route) => {
      const encoded = JSON.parse(route.request().postData());
      const decoded = fromCrossJSON(encoded.t, { refs: new Map() });
      rootWrites.push(decoded.data);
      await route.continue();
    });
    const submitted = page.waitForResponse((response) =>
      response.url().endsWith(`/_serverFn/${ids.saveMachineRootDirectoryFn}`),
    );
    await page.getByTestId("machine-root-submit").click();
    const submissionEncoded = await (await submitted).json();
    const submissionDecoded = submissionEncoded.t
      ? fromCrossJSON(submissionEncoded, { refs: new Map() })
      : submissionEncoded;
    const submission = submissionDecoded.result ?? submissionDecoded;
    writeFileSync(
      join(evidence, "root-draft-refresh.json"),
      JSON.stringify(
        {
          baselineRevision: rootBeforeConflict.rootRevision,
          inputBeforeRefresh: nextRoot,
          inputAfterRefresh: await page.getByTestId("machine-root-directory").inputValue(),
          automaticRefresh: true,
          automaticRefreshDelayMs,
          concurrentRevision: concurrentRootSave.data.revision,
          submittedRevision: rootWrites[0]?.expectedRevision,
          firstSubmissionCount: rootWrites.length,
          firstSubmissionRejected: !submission.ok && submission.error.code === "conflict",
        },
        null,
        2,
      ),
    );
    assert.equal(rootWrites.length, 1, "one click sends exactly one root save");
    assert.equal(
      rootWrites[0].expectedRevision,
      rootBeforeConflict.rootRevision,
      "loader refresh must preserve the dirty draft revision",
    );
    assert.equal(
      submission.error?.code,
      "conflict",
      "dirty draft must submit its original revision after loader refresh",
    );
    await page.getByTestId("machine-root-error").filter({ hasText: "conflict" }).waitFor();
    await until(
      async () =>
        (await page.getByTestId("machine-root-current").innerText()).includes(concurrentRoot),
      "conflict refreshes server root",
    );
    assert.equal(await page.getByTestId("machine-root-directory").inputValue(), nextRoot);
    assert.equal(
      (await rpc("getMachineFn", { machineId })).data.machine.rootDirectory,
      concurrentRoot,
    );
    await page.getByTestId("machine-root-section").scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(evidence, "root-conflict-draft-preserved.png"),
      fullPage: true,
    });
    await page.getByTestId("machine-root-submit").click();
    await page.getByTestId("machine-root-success").waitFor();
    assert.equal(rootWrites.length, 2, "the second save requires an explicit retry");
    assert.equal(
      rootWrites[1].expectedRevision,
      concurrentRootSave.data.revision,
      "retry uses the displayed server revision",
    );
    await page.unroute(saveRootPattern);
    await page
      .getByTestId("machine-binding-observation")
      .filter({ hasText: "旧观察" })
      .first()
      .waitFor();
    assert.equal(
      await page.getByTestId("machine-binding-observation").filter({ hasText: "旧观察" }).count(),
      2,
    );
    const stale = (await rpc("getMachineFn", { machineId })).data;
    assert(stale.bindings.every((item) => item.observation && !item.observation.current));
    assert(
      (await page.getByTestId("machine-binding-path").allTextContents()).every((text) =>
        text.includes(nextRoot),
      ),
    );
    await page.screenshot({
      path: join(evidence, "root-changed-old-observations.png"),
      fullPage: true,
    });
  } finally {
    releaseRefresh();
    await page.unroute(conflictRefreshPattern);
    worker.kill("SIGCONT");
  }
  await until(async () => {
    const detail = (await rpc("getMachineFn", { machineId })).data;
    return detail.bindings.every(
      (item) =>
        item.observation?.current &&
        item.observation.fact.result.kind === "accessible" &&
        item.observation.fact.result.realPath === join(nextRoot, item.intent.projectId),
    );
  }, "new root real Worker observations");
  await page.getByTestId("machine-refresh").click();
  await page
    .getByTestId("machine-binding-observation")
    .filter({ hasText: "当前可达" })
    .first()
    .waitFor();
  assert.equal(
    await page.getByTestId("machine-binding-observation").filter({ hasText: "当前可达" }).count(),
    2,
    "both Project observations become reachable after refresh",
  );
  for (const project of [projectA, projectB]) {
    const observed = db
      .prepare(
        "SELECT real_path FROM directory_observation WHERE machine_id=? AND project_id=? ORDER BY generation DESC, seq DESC LIMIT 1",
      )
      .get(machineId, project.id);
    assert.equal(observed.real_path, join(nextRoot, project.id));
    assert(
      (await page.getByTestId("machine-binding-path").allTextContents()).some((text) =>
        text.includes(observed.real_path),
      ),
    );
  }
  pass(
    "Machine root derives two real Project paths and changed root invalidates then refreshes observations",
    {
      settingsBindingStayedOnPage: true,
      twoProjectPathsDiffer: true,
      initialPathsMatchSQLite: true,
      dirtyDraftKeepsRevisionAcrossLoaderRefresh: true,
      firstClickSendsOneSaveAndConflicts: true,
      rootConflictRefreshesFactsAndPreservesDraft: true,
      rootRetryUsesCurrentRevision: true,
      rootChangeShowsOldObservations: true,
      refreshedPathsMatchSQLite: true,
      realHostWorker: process.platform === "darwin" || process.platform === "linux",
    },
  );
  await openDetail(projectB);
  await page.getByTestId("machine-root-directory").fill("relative/path");
  await page.getByTestId("machine-root-submit").click();
  assert.equal(
    await page.getByTestId("machine-root-directory").getAttribute("aria-invalid"),
    "true",
  );
  assert(await page.getByTestId("machine-root-directory").getAttribute("aria-describedby"));
  await page.getByTestId("machine-root-directory").fill(root);
  let blockedSaves = 0;
  const savePattern = `**/_serverFn/${ids.saveProjectMachineBindingFn}`;
  let pendingSurvivedRefresh = false;
  await page.route(savePattern, async (route) => {
    blockedSaves++;
    // 保存还在路上时要观察一次整页重取。旧形态靠五秒定时器制造这次刷新，现在只能由
    // 事实变化推进：在本页范围（Project B × Machine）里推进一步租约代次，相当于另一个
    // actor 走完一次转换。只改 changed_at 不行——时间类列刻意不进 revision。
    // 选租约而不是绑定，是为了不动本页后面要断言的绑定 revision 与目录观察。
    const autoRefresh = waitForRevisionRefresh(page, ids);
    const leaseEnvironmentId = `env_${machineId.slice(4, 12)}${projectB.id.slice(4, 12)}`;
    const bumped = db
      .prepare(
        "UPDATE environment_lease SET generation = generation + 1, changed_at = ? WHERE project_id=? AND environment_id=?",
      )
      .run(Date.now(), projectB.id, leaseEnvironmentId);
    if (bumped.changes === 0)
      db.prepare(
        "INSERT INTO environment_lease(project_id,environment_id,generation,state,changed_at) VALUES (?,?,0,'free',?)",
      ).run(projectB.id, leaseEnvironmentId, Date.now());
    await autoRefresh;
    assert.equal(await page.getByTestId("machine-binding-submit").isDisabled(), true);
    assert.equal(await page.getByTestId("machine-binding-form").getAttribute("aria-busy"), "true");
    pendingSurvivedRefresh = true;
    await route.abort("failed");
  });
  await page
    .getByTestId("machine-binding-description")
    .fill("draft retained after network failure");
  await page.getByTestId("machine-binding-submit").click();
  assert.equal(await page.getByTestId("machine-binding-submit").isDisabled(), true);
  await page.getByTestId("machine-binding-form").evaluate((form) => form.requestSubmit());
  await page.getByTestId("machine-binding-error").waitFor();
  assert.equal(blockedSaves, 1);
  assert.equal(pendingSurvivedRefresh, true);
  assert.equal(
    await page.getByTestId("machine-binding-description").inputValue(),
    "draft retained after network failure",
  );
  await page.unroute(savePattern);
  await page.getByTestId("machine-binding-description").fill("Project B independent");
  pass("field errors are associated, pending prevents duplicates, network failure retains draft");
  const concurrent = await rpc("saveProjectMachineBindingFn", {
    machineId,
    projectId: projectB.id,
    description: "concurrent edit",
    expectedRevision: 1,
  });
  assert(concurrent.ok);
  await page.getByTestId("machine-binding-description").fill("local conflict draft");
  const bindingRefresh = page.waitForResponse((response) =>
    response.url().endsWith(`/_serverFn/${ids.getMachineFn}`),
  );
  await bindingRefresh;
  await until(
    async () =>
      (await page.getByTestId("machine-detail-page").innerText()).includes("concurrent edit"),
    "automatic refresh displays concurrent binding fact",
  );
  assert.equal(
    await page.getByTestId("machine-binding-description").inputValue(),
    "local conflict draft",
  );
  const bindingWrites = [];
  await page.route(savePattern, async (route) => {
    const encoded = JSON.parse(route.request().postData());
    bindingWrites.push(fromCrossJSON(encoded.t, { refs: new Map() }).data);
    await route.continue();
  });
  await page.getByTestId("machine-binding-submit").click();
  await page.getByTestId("machine-binding-error").filter({ hasText: "conflict" }).waitFor();
  assert.equal(bindingWrites[0].expectedRevision, 1, "自动刷新不能重基绑定说明草稿");
  writeFileSync(
    join(evidence, "binding-draft-refresh.json"),
    JSON.stringify(
      {
        inputBeforeRefresh: "local conflict draft",
        inputAfterRefresh: await page.getByTestId("machine-binding-description").inputValue(),
        draftRevisionBefore: 1,
        submittedRevisionAfter: bindingWrites[0].expectedRevision,
        concurrentRevision: concurrent.data.revision,
      },
      null,
      2,
    ),
  );
  await page.unroute(savePattern);
  assert.equal(
    await page.getByTestId("machine-binding-description").inputValue(),
    "local conflict draft",
  );
  assert.equal(
    db
      .prepare("SELECT description FROM project_machine WHERE project_id=? AND machine_id=?")
      .get(projectB.id, machineId).description,
    "concurrent edit",
  );
  await page.reload();
  await page.getByTestId("machine-binding-description").fill("Project B independent");
  pass("stale revision rejects conflicting edit and preserves both service fact and local draft");
  await page.getByTestId("machine-root-directory").fill("/sprout-nonexistent-directory");
  await page.getByTestId("machine-root-submit").click();
  await page.getByTestId("machine-root-success").waitFor();
  await until(async () => {
    const binding = (await rpc("getMachineFn", { machineId, projectId: projectB.id })).data
      .bindings[0];
    return binding.observation?.current && binding.observation.fact.result.kind === "unavailable";
  }, "missing directory observation");
  await page.getByTestId("machine-refresh").click();
  await page.getByTestId("machine-binding-observation").filter({ hasText: "当前不可用" }).waitFor();
  const missingExplanation = await page.getByTestId("machine-binding-observation").innerText();
  assert.match(missingExplanation, /目录不存在.*需自行.*创建目录/s);
  assert.doesNotMatch(missingExplanation, /missing|已为你创建/);
  worker.kill("SIGTERM");
  assert.equal(await worker.done, 0);
  await page.getByTestId("machine-refresh").click();
  await page.getByTestId("machine-detail-connection").filter({ hasText: "断线" }).waitFor();
  const stoppedDetail = (await rpc("getMachineFn", { machineId, projectId: projectB.id })).data;
  assert.equal(stoppedDetail.bindings[0].observation.current, true);
  assert(
    (await page.getByTestId("machine-binding-observation").innerText()).includes("当前不可用"),
  );
  worker = launch(
    [join(installation, "main.mjs"), "run", "--state-dir", stateDir],
    "worker-reconnect.log",
    { cwd: installation },
  );
  await until(
    async () => (await rpc("getMachineFn", { machineId })).data.connection.kind === "online",
    "reconnect",
  );
  await page.getByTestId("machine-refresh").click();
  await page.getByTestId("machine-detail-connection").filter({ hasText: "在线" }).waitFor();
  pass(
    "directory revision failure, Worker stop and reconnect become visible through manual refresh",
  );
  // Advance browser time to prove cancellation without fixed sleeps.
  await page.clock.install({ time: new Date() });
  await page.clock.pauseAt(new Date(Date.now() + 100));
  await page.addInitScript(() => {
    const timers = new Set();
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    window.__machineRefreshTimers = timers;
    window.setTimeout = (callback, ms, ...args) => {
      let id;
      id = schedule(() => {
        timers.delete(id);
        callback(...args);
      }, ms);
      // 详情页的活性来源是 3 秒一次的 revision 读取；整页重取只在 revision 变化时发生。
      // 计时器集合因此看的是那条读取的周期，而不是旧的五秒 invalidate。
      if (ms === 3000) timers.add(id);
      return id;
    };
    window.clearTimeout = (id) => {
      timers.delete(id);
      cancel(id);
    };
  });
  let loaderRequests = 0;
  const observeLoader = (request) => {
    if (request.url().endsWith(`/_serverFn/${ids.getMachineFn}`)) loaderRequests++;
  };
  page.on("request", observeLoader);
  await page.reload();
  await page.getByTestId("machine-detail-page").waitFor();
  await until(
    () => page.evaluate(() => window.__machineRefreshTimers.size === 1),
    "visible refresh timer",
  );
  const focusedRootBaseline = (await rpc("getMachineFn", { machineId })).data.machine;
  const focusedRootInput = await page.getByTestId("machine-root-directory").inputValue();
  await page.getByTestId("machine-root-directory").focus();
  const focusedRootUpdate = await rpc("saveMachineRootDirectoryFn", {
    machineId,
    directory: join(nextRoot, "focused-auto-root"),
    expectedRevision: focusedRootBaseline.rootRevision,
  });
  assert(focusedRootUpdate.ok);
  const visibleRefresh = page.waitForResponse((response) =>
    response.url().endsWith(`/_serverFn/${ids.getMachineFn}`),
  );
  await page.clock.runFor(5100);
  await visibleRefresh;
  await until(
    async () =>
      (await page.getByTestId("machine-root-current").innerText()).includes("focused-auto-root"),
    "focused root receives new fact",
  );
  assert.equal(
    await page.getByTestId("machine-root-directory").inputValue(),
    focusedRootInput,
    "聚焦且尚未修改的 root 输入不被自动刷新覆盖",
  );
  await until(
    () => page.evaluate(() => window.__machineRefreshTimers.size === 1),
    "next refresh scheduled",
  );
  const focusedBindingBaseline = (
    await rpc("getMachineFn", { machineId, projectId: projectB.id })
  ).data.bindings.find((binding) => binding.intent.projectId === projectB.id).intent;
  const focusedBindingInput = await page.getByTestId("machine-binding-description").inputValue();
  await page.getByTestId("machine-binding-description").focus();
  const focusedBindingUpdate = await rpc("saveProjectMachineBindingFn", {
    machineId,
    projectId: projectB.id,
    description: "focused server edit",
    expectedRevision: focusedBindingBaseline.revision,
  });
  assert(focusedBindingUpdate.ok);
  const focusedBindingRefresh = page.waitForResponse((response) =>
    response.url().endsWith(`/_serverFn/${ids.getMachineFn}`),
  );
  await page.clock.runFor(5100);
  await focusedBindingRefresh;
  await until(
    async () =>
      (await page.getByTestId("machine-detail-page").innerText()).includes("focused server edit"),
    "focused binding receives new fact",
  );
  assert.equal(
    await page.getByTestId("machine-binding-description").inputValue(),
    focusedBindingInput,
    "聚焦且尚未修改的绑定说明不被自动刷新覆盖",
  );
  const focusedWrites = {};
  for (const [fn, submitId, errorId, revision] of [
    [
      "saveMachineRootDirectoryFn",
      "machine-root-submit",
      "machine-root-error",
      focusedRootBaseline.rootRevision,
    ],
    [
      "saveProjectMachineBindingFn",
      "machine-binding-submit",
      "machine-binding-error",
      focusedBindingBaseline.revision,
    ],
  ]) {
    const pattern = `**/_serverFn/${ids[fn]}`;
    await page.route(
      pattern,
      async (route) => {
        const encoded = JSON.parse(route.request().postData());
        focusedWrites[fn] = fromCrossJSON(encoded.t, { refs: new Map() }).data.expectedRevision;
        await route.continue();
      },
      { times: 1 },
    );
    await page.getByTestId(submitId).click();
    await page.getByTestId(errorId).filter({ hasText: "conflict" }).waitFor();
    await until(
      async () => !(await page.getByTestId(submitId).isDisabled()),
      "focused conflict settled",
    );
    assert.equal(focusedWrites[fn], revision, "聚焦期间刷新不能重基未修改的草稿 revision");
    await page.unroute(pattern);
  }
  writeFileSync(
    join(evidence, "focused-draft-refresh.json"),
    JSON.stringify(
      {
        root: {
          inputBefore: focusedRootInput,
          inputAfter: await page.getByTestId("machine-root-directory").inputValue(),
          revisionBefore: focusedRootBaseline.rootRevision,
          submittedRevisionAfter: focusedWrites.saveMachineRootDirectoryFn,
          serverRevision: focusedRootUpdate.data.revision,
        },
        binding: {
          inputBefore: focusedBindingInput,
          inputAfter: await page.getByTestId("machine-binding-description").inputValue(),
          revisionBefore: focusedBindingBaseline.revision,
          submittedRevisionAfter: focusedWrites.saveProjectMachineBindingFn,
          serverRevision: focusedBindingUpdate.data.revision,
        },
      },
      null,
      2,
    ),
  );
  await until(
    () => page.evaluate(() => window.__machineRefreshTimers.size === 1),
    "timer after focused conflicts",
  );
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal(await page.evaluate(() => window.__machineRefreshTimers.size), 0);
  const hiddenRequests = loaderRequests;
  await page.clock.runFor(16000);
  assert.equal(loaderRequests, hiddenRequests, "后台三个刷新周期没有重新取数");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const resumedRefresh = page.waitForResponse((response) =>
    response.url().endsWith(`/_serverFn/${ids.getMachineFn}`),
  );
  await page.clock.runFor(5100);
  await resumedRefresh;
  await until(
    () => page.evaluate(() => window.__machineRefreshTimers.size === 1),
    "refresh resumes after visibility",
  );
  await page.getByTestId("machine-detail-back").click();
  await page.getByTestId("machine-detail-page").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.__machineRefreshTimers.size), 0, "卸载清除计时器");
  const unmountedRequests = loaderRequests;
  await page.clock.runFor(16000);
  assert.equal(loaderRequests, unmountedRequests, "卸载后三个刷新周期没有残留请求");
  page.off("request", observeLoader);
  await page.clock.resume();
  await openDetail(projectB);
  writeFileSync(
    join(evidence, "auto-refresh-lifecycle.json"),
    JSON.stringify(
      {
        visibleRefresh: true,
        hiddenRequests,
        unmountedRequests,
        hiddenCyclesWithoutRequests: 3,
        unmountedCyclesWithoutRequests: 3,
        hiddenTimers: 0,
        unmountedTimers: 0,
      },
      null,
      2,
    ),
  );
  for (const scheme of ["light", "dark"]) {
    await page.evaluate((value) => {
      localStorage.setItem("sprout:theme", value);
      document.documentElement.classList.toggle("dark", value === "dark");
    }, scheme);
    for (const width of [390, 899, 900, 901, 1024, 1199, 1200, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await delay(80);
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${scheme} ${width} overflow`,
      );
      const nav = page.getByRole("link", { name: "Machines", exact: true });
      assert.equal(await nav.getAttribute("aria-current"), "page");
      await page.screenshot({
        path: join(evidence, `detail-${width}-${scheme}.png`),
        fullPage: true,
      });
      if (width === 390) {
        await page.getByTestId("machine-root-section").scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(evidence, `root-390-${scheme}.png`), fullPage: true });
        await page.getByTestId("machine-binding-form").scrollIntoViewIfNeeded();
        await page.screenshot({
          path: join(evidence, `binding-390-${scheme}.png`),
          fullPage: true,
        });
        await page.getByTestId("machine-install").scrollIntoViewIfNeeded();
        await page.screenshot({
          path: join(evidence, `install-390-${scheme}.png`),
          fullPage: true,
        });
        await page.getByTestId("machine-detail-name").scrollIntoViewIfNeeded();
      }
    }
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(base + "/machines");
      await page.getByTestId("machine-item-name").waitFor();
      await page.screenshot({
        path: join(evidence, `list-${width}-${scheme}.png`),
        fullPage: true,
      });
    }
    await page.goto(`${base}/machines/${machineId}?projectId=${projectB.id}`);
    await page.getByTestId("machine-binding-form").waitFor();
  }
  await page.goto(`${base}/machines/${machineId}`);
  assert.equal(await page.getByTestId("machine-detail-back").getAttribute("href"), "/machines");
  pass("deep links, browser back forward and 900/1200 navigation boundaries across both themes");
  async function readTicket(label) {
    try {
      await page.getByTestId("machine-ticket-hidden").waitFor({ timeout: 8000 });
    } catch (error) {
      throw new Error(`${label}: ${String(error.message).split("\n")[0]}`);
    }
    await page.getByTestId("machine-ticket-toggle").click();
    await page.getByTestId("machine-ticket-value").waitFor();
    const value = (await page.getByTestId("machine-ticket-value").innerText()).trim();
    await page.getByTestId("machine-ticket-toggle").click();
    await page.getByTestId("machine-ticket-hidden").waitFor();
    return value;
  }
  async function openMachineList() {
    await page.getByTestId("machine-detail-back").click();
    await page.getByTestId("machine-list").waitFor();
  }
  async function createPendingMachine(name) {
    await openMachineList();
    await page.getByTestId("new-machine-trigger").click();
    await page.getByTestId("machine-name-input").fill(name);
    await page.getByTestId("machine-create-submit").click();
    await page.getByTestId("machine-detail-id").waitFor();
    const id = (await page.getByTestId("machine-detail-id").innerText()).trim();
    return { id, ticket: await readTicket(`create ticket ${name}`) };
  }
  const raceA = await createPendingMachine("Race Mac A");
  const raceB = await createPendingMachine("Race Mac B");
  const renewPattern = `**/_serverFn/${ids.renewMachineEnrollmentFn}`;
  await page.route(renewPattern, async (route) => {
    await delay(2500);
    await route.continue();
  });
  const lateRenewal = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/_serverFn/${ids.renewMachineEnrollmentFn}`) &&
      response.request().method() === "POST",
  );
  await openMachineList();
  await page.getByTestId("machine-item").filter({ hasText: "Race Mac A" }).click();
  await page.getByTestId("machine-renew").click();
  await page.getByTestId("machine-detail-back").click();
  await page.getByTestId("machine-list").waitFor();
  await page.getByTestId("machine-item").filter({ hasText: "Race Mac B" }).click();
  await page.getByTestId("machine-detail-id").waitFor();
  assert.equal((await page.getByTestId("machine-detail-id").innerText()).trim(), raceB.id);
  assert.equal(
    await readTicket("before late result"),
    raceB.ticket,
    "A 的续签在途时 B 的创建票据可见",
  );
  await lateRenewal;
  await delay(800);
  assert.equal(
    await readTicket("after late result"),
    raceB.ticket,
    "A 的迟到续签结果不能改写 B 的票据",
  );
  assert.equal(
    (await rpc("getMachineFn", { machineId: raceB.id })).data.enrollmentStatus,
    "pending",
    "B 在服务端仍是待配对",
  );
  await page.unroute(renewPattern);
  await openMachineList();
  await page.getByTestId("machine-item").filter({ hasText: "Race Mac A" }).click();
  await page.getByTestId("machine-renew").waitFor();
  await page.getByTestId("machine-renew").click();
  await until(
    async () => !(await page.getByTestId("machine-renew").isDisabled()),
    "race machine renewal",
  );
  const raceRenewed = await readTicket("renewed ticket");
  assert(raceRenewed !== raceA.ticket, "回到 A 看到的是续签后的新票据");
  assert.equal(
    db.prepare("SELECT ticket_hash FROM machine_credential WHERE machine_id = ?").get(raceA.id)
      .ticket_hash === createHash("sha256").update(raceRenewed).digest("hex"),
    true,
    "A 的续签票据与 SQLite 哈希一致",
  );
  pass("late renewal from a previous Machine does not replace the current parent enrollment", {
    lateRenewalHeldInFlight: true,
    secondMachineKeptCreationTicket: true,
    secondMachineServerStillPending: true,
    firstMachineCreationTicketResurrected: false,
  });
  const sameMachine = await createPendingMachine("Same Mac In Flight");
  let renewalFetched;
  let releaseRenewal;
  const fetchedGate = new Promise((done) => (renewalFetched = done));
  const deliveryGate = new Promise((done) => (releaseRenewal = done));
  await page.route(
    renewPattern,
    async (route) => {
      const response = await route.fetch();
      renewalFetched();
      await deliveryGate;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await openMachineList();
  await page.getByTestId("machine-item").filter({ hasText: "Same Mac In Flight" }).click();
  await page.getByTestId("machine-renew").click();
  await fetchedGate;
  await page.getByTestId("machine-detail-back").click();
  await page.getByTestId("machine-list").waitFor();
  const renewalDelivered = page.waitForResponse((response) =>
    response.url().endsWith(`/_serverFn/${ids.renewMachineEnrollmentFn}`),
  );
  releaseRenewal();
  await renewalDelivered;
  await delay(800);
  await page.getByTestId("machine-item").filter({ hasText: "Same Mac In Flight" }).click();
  await page.getByTestId("machine-detail-id").waitFor();
  const reopenedCount = await page.getByTestId("machine-ticket-toggle").count();
  let displayed = null;
  if (reopenedCount > 0) {
    await page.getByTestId("machine-ticket-toggle").click();
    displayed = (await page.getByTestId("machine-ticket-value").innerText()).trim();
    await page.getByTestId("machine-ticket-toggle").click();
  }
  assert(displayed !== sameMachine.ticket, "在途时离开详情不能重放已被服务端替换的创建票据");
  if (displayed !== null)
    assert.equal(
      createHash("sha256").update(displayed).digest("hex"),
      db
        .prepare("SELECT ticket_hash FROM machine_credential WHERE machine_id = ?")
        .get(sameMachine.id).ticket_hash,
      "重开后展示的票据必须与服务端 ticket_hash 一致",
    );
  const renewDisabled = await page.getByTestId("machine-renew").isDisabled();
  assert.equal(renewDisabled, false, "撤销后仍然可以再次续签");
  pass("abandoned in-flight renewal revokes the same Machine parent ticket", {
    sameMachineCreationTicketResurrected: displayed === sameMachine.ticket,
    sameMachineDisplayedTicketIsNullOrCurrent:
      displayed === null || displayed !== sameMachine.ticket,
    sameMachineParentTicketRevoked: displayed === null,
    sameMachineRenewableAfterRevocation: !renewDisabled,
  });
  await page.unroute(renewPattern);
  const anonymous = await browser.newContext();
  const anon = await anonymous.newPage();
  await anon.goto(`${base}/machines/${machineId}`);
  await anon.waitForURL(/\/login/);
  assert.equal((await rpc("getMachineFn", { machineId }, "")).error.code, "unauthorized");
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();
  const otherAuth = seedTestAccount("machine-other", {
    email: `machine-other-${randomBytes(8).toString("hex")}@example.test`,
    password: randomBytes(24).toString("base64url"),
    name: "machine-other",
    env,
  });
  await applySessionCookie(otherContext, otherAuth.cookie, base);
  await otherPage.goto(`${base}/machines/${machineId}?projectId=${projectA.id}`);
  await otherPage.getByText("not_found", { exact: false }).waitFor();
  const otherCookie = (await otherContext.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  for (const [name, input] of [
    ["getMachineFn", { machineId }],
    ["saveMachineRootDirectoryFn", { machineId, directory: null, expectedRevision: 1 }],
    ["listProjectMachinesFn", { projectId: projectA.id }],
    [
      "saveProjectMachineBindingFn",
      {
        machineId,
        projectId: projectA.id,
        description: "steal",
        expectedRevision: null,
      },
    ],
  ]) {
    const denied = await rpc(name, input, otherCookie);
    assert.equal(denied.error.code, "not_found");
    const deniedBody = JSON.stringify(denied);
    for (const value of ["Production Mac", machineId, projectA.id])
      assert.equal(deniedBody.includes(value), false);
  }
  pass("unauthenticated navigation and second Human cannot read or bind Machine");
  assert.deepEqual(errors, []);
  for (const name of [
    "createMachineFn",
    "renewMachineEnrollmentFn",
    "listMachinesFn",
    "getMachineFn",
    "listProjectMachinesFn",
    "saveProjectMachineBindingFn",
    "saveMachineRootDirectoryFn",
  ])
    assert(browserRpcs.has(name), `actual browser called ${name}`);
  pass(
    "no browser runtime errors; all seven real production Machine RPCs callable without discovery hook",
  );
  console.log(`EVIDENCE ${evidence}`);
  server.kill("SIGTERM");
} catch (error) {
  console.error(error.stack ?? error.message);
  console.error(`EVIDENCE ${evidence}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
  await Promise.all(children.map((child) => child.done));
  db?.close();
}
