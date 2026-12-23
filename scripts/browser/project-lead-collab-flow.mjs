import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { chromium } from "playwright";

const BASE = process.env.BASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;
const EVIDENCE = process.env.SPROUT_UI_EVIDENCE_DIR;
assert(BASE && DATABASE_URL && EVIDENCE, "isolated harness environment required");
mkdirSync(EVIDENCE, { recursive: true });
const require = createRequire(resolve("package.json"));
const nav = await import(pathToFileURL(resolve("scripts/browser/ui-navigation.mjs")).href);
const load = (rel) => import(pathToFileURL(resolve(rel)).href);

const results = [];
function record(id, detail = "") {
  results.push({ id, passed: true, detail });
  console.log(`PASS ${id} :: ${detail}`);
}
async function waitUntil(fn, message, timeout = 20000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((done) => setTimeout(done, 120));
  }
  throw new Error(`timeout: ${message} (last=${String(last)})`);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));
const shot = (name) => page.screenshot({ path: resolve(EVIDENCE, `${name}.png`), fullPage: false });

const stamp = Date.now();
const email = `pl-ui-${stamp}@example.test`;
const password = `${randomBytes(20).toString("base64url")}!aA1`;
let projectId;
const fixtures = {};

try {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("register-tab").click();
  await page.locator('input[name="name"]').fill("Project Lead 验收");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await nav.waitForChats(page);
  const project = await nav.createProject(page, { name: `Project Lead 验收 ${stamp}` });
  projectId = project.id;
  fixtures.projectId = projectId;

  const db = await load("src/db/index.ts");
  const schema = await load("src/db/schema.ts");
  const ids = await load("src/contracts/ids.ts");
  const agentDomain = await load("src/domain/agent.ts");
  const chats = await load("src/domain/chat.ts");
  const threads = await load("src/domain/thread.ts");
  const runs = await load("src/domain/agent-run.ts");
  const collab = await load("src/domain/collab.ts");
  const fault = await load("src/domain/fault-store.ts");
  const approvals = await load("src/domain/approval-card.ts");
  const Database = require("better-sqlite3");
  const readonlyDb = new Database(DATABASE_URL, { readonly: true });
  const userId = (
    await waitUntil(
      () => readonlyDb.prepare("select id from user where email=?").get(email),
      "registered user row",
    )
  ).id;
  readonlyDb.close();
  const ctx = { userId, requestId: ids.newId(ids.ID_PREFIXES.request) };
  const now = new Date();
  const sqlite = db.sqlite;

  // 1. 等待首位 Agent：设置页说明 + 事件先落库
  const settingsPath = `/projects/${projectId}/settings`;
  await page.goto(`${BASE}${settingsPath}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("project-lead-waiting").waitFor();
  assert.match(await page.getByTestId("project-lead-waiting").innerText(), /等待首位 Agent/);
  assert.equal(await page.getByTestId("project-lead-reassign-open").count(), 0);
  await shot("01-waiting-lead-wide");
  record("waiting_lead_settings", settingsPath);

  const waitingEvent = fault.recordSystemEvent(
    {
      projectId,
      category: "model_upstream",
      scopeKey: "browser-waiting-lead",
      impact: "模型上游暂时不可用",
      summary: "等待首位 Agent 时保存的故障事实",
      detail: { observed: true, upstream: "browser-test" },
      refs: { upstream: "browser-test" },
    },
    { now, wake: true },
  );
  fixtures.systemChatId = waitingEvent.event.collabChatId;
  fixtures.waitingEventId = waitingEvent.event.id;
  const waitingList = collab.listSystemEvents(projectId, ctx, { limit: 50 });
  assert.equal(
    waitingList.find((event) => event.id === waitingEvent.event.id)?.delivery?.state,
    "waiting_lead",
  );
  await page.goto(`${BASE}${settingsPath}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("project-lead-waiting").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("01b-waiting-lead-narrow");
  await page.setViewportSize({ width: 1440, height: 1000 });
  record("waiting_lead_event_persisted", waitingEvent.event.id);

  // 2. 首位普通 Agent 自动任命，准备第二负责人与普通成员
  const lead1 = agentDomain.createAgentProfile(
    { name: `Lead 甲 ${stamp}`, persona: "负责项目协调", harness: "pi" },
    ctx,
  );
  const lead2 = agentDomain.createAgentProfile(
    { name: `Lead 乙 ${stamp}`, persona: "负责接手协调", harness: "pi" },
    ctx,
  );
  const worker = agentDomain.createAgentProfile(
    { name: `Worker 丙 ${stamp}`, persona: "负责执行交付", harness: "pi" },
    ctx,
  );
  agentDomain.addProjectMember(projectId, lead1.id, ctx);
  agentDomain.addProjectMember(projectId, lead2.id, ctx);
  agentDomain.addProjectMember(projectId, worker.id, ctx);
  fixtures.lead1 = { id: lead1.id, name: lead1.name };
  fixtures.lead2 = { id: lead2.id, name: lead2.name };
  fixtures.worker = { id: worker.id, name: worker.name };
  assert.equal(
    sqlite.prepare("select lead_profile_id from project where id=?").get(projectId).lead_profile_id,
    lead1.id,
  );
  const dmLead1 = chats.createDirectChat(projectId, lead1.id, ctx).chat;
  const dmLead2 = chats.createDirectChat(projectId, lead2.id, ctx).chat;
  const dmWorker = chats.createDirectChat(projectId, worker.id, ctx).chat;
  threads.createThread({ parentChatId: dmWorker.id }, ctx);
  fixtures.dmLead1Id = dmLead1.id;
  fixtures.dmLead2Id = dmLead2.id;
  fixtures.dmWorkerId = dmWorker.id;

  await page.goto(`${BASE}${settingsPath}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("project-lead-value").waitFor();
  assert.match(await page.getByTestId("project-lead-value").innerText(), new RegExp(lead1.name));
  await shot("02-lead-auto-appointed");

  // 等待期间记录的事件在 Lead 加入后真实投递给当前 Lead
  const deliveredAfterJoin = collab.listSystemEvents(projectId, ctx, { limit: 50 });
  assert.equal(
    deliveredAfterJoin.find((event) => event.id === waitingEvent.event.id)?.delivery?.state,
    "delivered",
  );
  record(
    "first_agent_auto_lead_and_waiting_event_delivery",
    `${lead1.id} ${deliveredAfterJoin.find((event) => event.id === waitingEvent.event.id)?.delivery?.state}`,
  );

  // 3. 普通 Agent 协作：仅记录、运行中、唤醒失败、未投递、运行未完成
  chats.sendMessage(
    dmLead1.id,
    { senderKind: "human", senderId: userId, body: "开始一次 Lead 协作" },
    ctx,
  );
  const lead1Run = runs.listAgentRuns(dmLead1.id, ctx)[0];
  assert(lead1Run, "lead DM run");
  const lead1Agent = {
    ...ctx,
    agent: { runId: lead1Run.id, instanceId: lead1Run.instanceId, agentProfileId: lead1.id },
  };
  const recordedCollab = collab.createCollab(
    {
      projectId,
      target: { kind: "agent", agentProfileId: worker.id },
      body: "仅记录：请评估发布路径",
      wake: false,
    },
    lead1Agent,
    `browser-recorded-${stamp}`,
    new Date(),
  );
  const liveCollab = collab.createCollab(
    {
      projectId,
      target: { kind: "agent", agentProfileId: worker.id },
      body: "运行中：请整理发布清单",
      wake: true,
    },
    lead1Agent,
    `browser-live-${stamp}`,
    new Date(),
  );
  fixtures.recordedCollabId = recordedCollab.collabChatId;
  fixtures.liveCollabId = liveCollab.collabChatId;

  const liveRun = sqlite
    .prepare("select run_id from collab_delivery where message_id=?")
    .get(liveCollab.messageId).run_id;
  sqlite
    .prepare(
      "update agent_run set status='running', started_at=unixepoch(), settled_at=null where id=?",
    )
    .run(liveRun);

  const quiet = collab.sendCollab(
    { projectId, collabChatId: liveCollab.collabChatId, body: "结论只记录在协作里", wake: false },
    lead1Agent,
    `browser-quiet-${stamp}`,
    new Date(),
  );
  const queuedMsg = collab.sendCollab(
    { projectId, collabChatId: liveCollab.collabChatId, body: "唤醒重试消息", wake: true },
    lead1Agent,
    `browser-queued-${stamp}`,
    new Date(),
  );
  const invalidMsg = collab.sendCollab(
    { projectId, collabChatId: liveCollab.collabChatId, body: "目标失效消息", wake: true },
    lead1Agent,
    `browser-invalid-${stamp}`,
    new Date(),
  );
  const failedMsg = collab.sendCollab(
    { projectId, collabChatId: liveCollab.collabChatId, body: "运行失败消息", wake: true },
    lead1Agent,
    `browser-failed-${stamp}`,
    new Date(),
  );
  fixtures.messageIds = {
    live: liveCollab.messageId,
    quiet: quiet.messageId,
    queued: queuedMsg.messageId,
    invalid: invalidMsg.messageId,
    failed: failedMsg.messageId,
  };
  await page.goto(`${BASE}${settingsPath}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("project-lead-value").waitFor();
  assert.match(await page.getByTestId("project-lead-value").innerText(), new RegExp(lead1.name));
  await shot("02b-lead-reassign-open");

  // 4. 换任弹窗：换到第二个普通 Agent，弹窗说明将迁移入口与未接手投递
  const future = Math.floor(Date.now() / 1000) + 30 * 60;
  const pendingEvent = fault.recordSystemEvent(
    {
      projectId,
      category: "lease_contention",
      scopeKey: "browser-pending-reassign",
      impact: "Machine browser-machine 的租约被其他 Crew 持有",
      summary: "换任前尚未接手的系统事件唤醒",
      detail: { observed: true, holder: "other" },
      refs: { machineId: "browser-machine" },
    },
    { now: new Date(), wake: true },
  );
  fixtures.pendingEventId = pendingEvent.event.id;
  sqlite
    .prepare(
      "update system_collab_wake set state='pending', last_error='lead_wake_failed', next_attempt_at=? where event_id=?",
    )
    .run(future, pendingEvent.event.id);

  await page.getByTestId("project-lead-reassign-open").click();
  await page.getByTestId("project-lead-dialog").waitFor();
  await page.getByTestId("project-lead-select").selectOption(lead2.id);
  await page.getByTestId("project-lead-impact").waitFor();
  assert.match(
    await page.getByTestId("project-lead-impact").innerText(),
    /系统事件入口与未接手的投递会移到新负责人。已开始的 run 由原执行者继续。/,
  );
  await shot("03-lead-reassign-dialog");
  await page.getByTestId("project-lead-confirm").click();
  await page.getByTestId("project-lead-feedback").waitFor();
  assert.match(
    await page.getByTestId("project-lead-feedback").innerText(),
    new RegExp(`已换任 ${lead2.name}`),
  );
  await waitUntil(
    async () => (await page.getByTestId("project-lead-value").innerText()).includes(lead2.name),
    "settings reload to new Lead",
  );
  await shot("04-lead-reassigned");
  assert.equal(
    sqlite.prepare("select lead_profile_id from project where id=?").get(projectId).lead_profile_id,
    lead2.id,
  );
  const pendingAfter = collab
    .listSystemEvents(projectId, ctx, { limit: 50 })
    .find((event) => event.id === pendingEvent.event.id);
  assert.equal(pendingAfter?.delivery?.state, "delivered");
  record("reassign_and_pending_event_migrated", `${lead1.id} -> ${lead2.id}`);

  // 换任后准备普通协作各投递状态的展示夹具（服务端字段与真实状态机同形）：
  // 运行中沿用 live run；失败消息使用独立失败 run；queued/invalid 不改写消息。
  sqlite
    .prepare(
      "update collab_delivery set status='queued', last_error='delivery_failed', next_attempt_at=? where message_id=?",
    )
    .run(future, queuedMsg.messageId);
  sqlite
    .prepare(
      "update collab_delivery set status='invalid', last_error='target_unavailable', target_profile_id=null where message_id=?",
    )
    .run(invalidMsg.messageId);
  const failedRunId = ids.newId(ids.ID_PREFIXES.run);
  sqlite
    .prepare(
      `insert into agent_run (id, instance_id, chat_id, project_id, request_id, status, queued_at, started_at, settled_at, error_code, error_message, session_id, config_snapshot)
       select ?, instance_id, chat_id, project_id, request_id, 'failed', queued_at, unixepoch(), unixepoch(), 'upstream_error', 'upstream_error: fetch failed', session_id, config_snapshot
       from agent_run where id=?`,
    )
    .run(failedRunId, liveRun);
  sqlite
    .prepare(
      "update collab_delivery set status='delivered', run_id=?, last_error=null where message_id=?",
    )
    .run(failedRunId, failedMsg.messageId);
  sqlite
    .prepare(
      "update collab_delivery set run_id=?, status='delivered', last_error=null where message_id=?",
    )
    .run(liveRun, liveCollab.messageId);

  // 5. 新 Lead 系统事件入口与历史连续性
  await page.goto(`${BASE}/projects/${projectId}/chats/${dmLead2.id}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("crew-rail").waitFor();
  const ensureRail = async () => {
    const toggle = page.getByTestId("crew-rail-toggle");
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    const tab = page.getByTestId("child-sessions-tab-collab");
    if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  };
  await ensureRail();
  const systemRow = page.locator('[data-testid="collab-rail-row"][data-collab-kind="system"]');
  await systemRow.waitFor();
  assert.equal(await systemRow.count(), 1);
  assert.equal(await systemRow.getAttribute("data-chat-id"), fixtures.systemChatId);
  assert.match(await systemRow.innerText(), /系统事件/);
  await shot("05-system-entry-on-new-lead");

  await page.goto(`${BASE}/projects/${projectId}/chats/${dmLead1.id}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("crew-rail").waitFor();
  await ensureRail();
  assert.equal(
    await page.locator('[data-testid="collab-rail-row"][data-collab-kind="system"]').count(),
    0,
  );
  assert(
    (await page.locator('[data-testid="collab-rail-row"]').count()) >= 2,
    "old Lead keeps ordinary collaboration entries",
  );
  record("system_entry_follows_new_lead_and_history_kept", fixtures.systemChatId);

  // 6. 上方上游事件：故障等待重试 -> 恢复证据
  const upstream = fault.recordSystemEvent(
    {
      projectId,
      category: "model_upstream",
      scopeKey: "browser-upstream-recovery",
      impact: "模型上游持续失败",
      summary: "模型上游临时不可用，等待重试",
      detail: { observed: true, failedRuns: 3 },
      refs: { upstream: "browser-test" },
    },
    { now: new Date(), wake: true },
  );
  fixtures.upstreamEventId = upstream.event.id;
  sqlite
    .prepare(
      "update system_collab_wake set state='pending', last_error='lead_wake_failed', attempts=2, next_attempt_at=? where event_id=?",
    )
    .run(future, upstream.event.id);

  // 7. 系统事件事实、故障等待与恢复投影
  // 系统协作页面：等待重试事件、历史事件、审批出处在桌面可读
  await page.goto(`${BASE}/projects/${projectId}/chats/${fixtures.systemChatId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("collab-readonly-notice").waitFor();
  assert.match(
    await page.getByTestId("collab-readonly-notice").innerText(),
    /系统写入事实，Project Lead 记录判断与处置/,
  );
  await page.getByTestId("system-event-list").waitFor();
  assert.equal(
    await page
      .locator(`[data-testid="system-event-card"][data-event-id="${fixtures.waitingEventId}"]`)
      .count(),
    1,
  );
  assert.equal(
    await page
      .locator(`[data-testid="system-event-card"][data-event-id="${fixtures.pendingEventId}"]`)
      .count(),
    1,
  );
  const upstreamCard = page.locator(
    `[data-testid="system-event-card"][data-event-id="${fixtures.upstreamEventId}"]`,
  );
  await upstreamCard.waitFor();
  assert.match(await upstreamCard.getByTestId("system-event-handoff").innerText(), /待重试/);
  await upstreamCard.locator("[data-event-details] summary").click();
  assert.match(await upstreamCard.innerText(), /最近错误/);
  assert.match(await upstreamCard.innerText(), /Project Lead 唤醒失败/);
  await shot("06-system-events-fault");

  const resolved = fault.resolveSystemEvent({
    projectId,
    category: "model_upstream",
    scopeKey: "browser-upstream-recovery",
    now: new Date(),
    summary: "模型上游已恢复，待处理事项保留原状态",
    detail: { recovery: "successful_run_observed", successfulRuns: 3 },
  });
  assert.equal(resolved?.status, "resolved");
  assert.equal(
    collab
      .listSystemEvents(projectId, ctx, { limit: 50 })
      .find((event) => event.id === fixtures.upstreamEventId)?.status,
    "resolved",
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("system-event-list").waitFor();
  const resolvedCard = page.locator(
    `[data-testid="system-event-card"][data-event-id="${fixtures.upstreamEventId}"]`,
  );
  await resolvedCard.waitFor();
  assert.match(await resolvedCard.getByTestId("system-event-status").innerText(), /已恢复/);
  await resolvedCard.locator("[data-event-details] summary").click();
  assert.match(await resolvedCard.innerText(), /恢复时间/);
  assert.match(await resolvedCard.innerText(), /successful_run_observed/);
  await shot("07-system-events-recovered");
  record("system_event_fault_and_recovery", fixtures.upstreamEventId);

  // 7. 系统事件中等待 Human 决定：真实审批卡与 Inbox 回链
  const systemRun = sqlite
    .prepare(
      `select r.id as id, r.instance_id as instanceId, r.session_id as sessionId
       from agent_run r join agent_instance i on i.id=r.instance_id
       where r.chat_id=? and i.agent_profile_id=?
       order by r.queued_at desc, r.id desc limit 1`,
    )
    .get(fixtures.systemChatId, lead2.id);
  assert(systemRun, "lead2 system collaboration run");
  runs.transitionAgentRun(
    systemRun.id,
    "running",
    {
      configSnapshot: {
        provider: "test",
        model: "test/model",
        thinking: "off",
        tools: ["read"],
        extensions: ["sprout-extension"],
        sessionId: systemRun.sessionId,
        sessionFile: `/tmp/${systemRun.sessionId}.jsonl`,
        cwd: "/tmp",
        sdkVersion: "protocol-stub",
        profile: {
          id: lead2.id,
          name: lead2.name,
          persona: lead2.persona ?? "",
          harness: "pi",
          model: lead2.model ?? "test/model",
          effort: lead2.effort ?? "off",
          updatedAt: lead2.updatedAt,
        },
      },
    },
    ctx,
  );
  const approval = approvals.createApprovalCard(
    projectId,
    {
      kind: "blocking",
      title: `是否继续等待租约 ${stamp}`,
      description: "系统事件需要 Human 决定是否继续等待租约。",
      systemEventId: pendingEvent.event.id,
      questions: [
        {
          id: "decision",
          type: "single_choice",
          html: "<p>继续等待还是终止占用</p>",
          options: [
            { id: "wait", label: "继续等待" },
            { id: "stop", label: "终止占用" },
          ],
        },
      ],
    },
    {
      ...ctx,
      agent: { runId: systemRun.id, instanceId: systemRun.instanceId, agentProfileId: lead2.id },
    },
    new Date(),
  );
  fixtures.approvalCardId = approval.cardId;
  fixtures.approvalTitle = `是否继续等待租约 ${stamp}`;

  // 8. Inbox 的请求可回链授权事件；窄屏独立详情与返回
  await page.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  const item = page.getByTestId("approval-list-item").filter({ hasText: fixtures.approvalTitle });
  await item.waitFor();
  await item.click();
  await page.getByTestId("approval-detail").waitFor();
  assert.match(await page.getByTestId("approval-detail").innerText(), /系统事件需要 Human 决定/);
  const eventLink = page.getByTestId("approval-system-event-link");
  await eventLink.waitFor();
  const eventHref = await eventLink.getAttribute("href");
  const eventUrl = new URL(eventHref, BASE);
  assert.equal(eventUrl.pathname, `/projects/${projectId}/chats/${fixtures.systemChatId}`);
  assert.equal(eventUrl.searchParams.get("event"), fixtures.pendingEventId);
  assert.equal(eventUrl.searchParams.get("inboxCard"), approval.cardId);
  await shot("08-inbox-approval-wide");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  const narrowItem = page
    .getByTestId("approval-list-item")
    .filter({ hasText: fixtures.approvalTitle });
  await narrowItem.waitFor();
  await narrowItem.click();
  await page.getByTestId("approval-detail").waitFor();
  await page.getByTestId("approval-back").waitFor();
  await page.getByTestId("approval-system-event-link").waitFor();
  await shot("09-inbox-approval-narrow");
  await page.setViewportSize({ width: 1440, height: 1000 });

  // 9. 从审批链接回到具体事件：系统协作窄屏视图、事件定位展开、后台事实
  await page.goto(eventUrl.toString(), { waitUntil: "domcontentloaded" });
  await page.getByTestId("system-event-list").waitFor();
  const focusedCard = page.locator(
    `[data-testid="system-event-card"][data-event-id="${fixtures.pendingEventId}"]`,
  );
  await focusedCard.waitFor();
  assert.equal(await focusedCard.getAttribute("data-focused"), "true");
  assert.equal(
    await focusedCard.locator("[data-event-details]").evaluate((node) => node.open),
    true,
  );
  const inboxBack = page.getByTestId("collab-back-link");
  await inboxBack.waitFor();
  assert.equal(await inboxBack.innerText(), "");
  assert.equal(await inboxBack.getAttribute("aria-label"), "返回 Inbox 条目");
  assert.match(
    await inboxBack.getAttribute("href"),
    new RegExp(`/projects/${projectId}/inbox/${approval.cardId}$`),
  );
  await shot("10-system-event-focused-wide");

  // 窄屏从系统协作回链 + 返回 Inbox
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("system-event-list").waitFor();
  assert.equal(await page.getByTestId("collab-readonly-notice").isVisible(), true);
  await shot("11-system-event-narrow");
  await page.getByTestId("collab-back-link").click();
  await page.waitForURL(
    (url) => url.pathname === `/projects/${projectId}/inbox/${approval.cardId}`,
  );
  await page.getByTestId("approval-detail").waitFor();
  await page.getByTestId("approval-back").waitFor();
  await page.setViewportSize({ width: 1440, height: 1000 });
  record("inbox_approval_event_link_and_focus", `${approval.cardId} -> ${fixtures.pendingEventId}`);

  // 10. 提交 Human 决定（复用现有 Inbox 审批动作）并保持来源
  await page.getByTestId("approval-option").first().click();
  await page.getByTestId("approval-submit-button").click();
  await waitUntil(
    async () => (await page.getByTestId("approval-submitted-revision").count()) > 0,
    "approval submitted revision",
  );
  assert.match(await page.getByTestId("approval-detail").innerText(), /已提交第 1 版/);
  await shot("12-inbox-answer-submitted");
  assert.equal(
    sqlite
      .prepare("select system_event_id, status from approval_card where id=?")
      .get(approval.cardId).system_event_id,
    fixtures.pendingEventId,
  );
  record("approval_answer_retains_event_provenance", approval.cardId);

  // 11. 双方打开同一普通协作 Chat，投递与运行状态按后台投影展示
  await page.goto(`${BASE}/projects/${projectId}/chats/${dmLead1.id}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("crew-rail").waitFor();
  await page.getByTestId("chat-list").waitFor();
  assert.equal(await page.locator('[data-testid="chat-item"][data-chat-kind="collab"]').count(), 0);
  await ensureRail();
  const liveRow = page.locator(
    `[data-testid="collab-rail-row"][data-chat-id="${fixtures.liveCollabId}"]`,
  );
  await liveRow.waitFor();
  assert.equal(await liveRow.getAttribute("data-collab-kind"), "agent");
  const recordedRow = page.locator(
    `[data-testid="collab-rail-row"][data-chat-id="${fixtures.recordedCollabId}"]`,
  );
  await recordedRow.waitFor();
  assert.match(await recordedRow.innerText(), /仅记录/);
  await shot("13-rail-collab-wide");

  await liveRow.click();
  await page.waitForURL(
    (url) => url.pathname === `/projects/${projectId}/chats/${fixtures.liveCollabId}`,
  );
  await page.getByTestId("collab-readonly-notice").waitFor();
  await page.getByTestId("message-item").first().waitFor();
  const messagesText = await page.locator('[data-testid="message-item"]').allInnerTexts();
  for (const expected of [
    "运行中：请整理发布清单",
    "结论只记录在协作里",
    "唤醒重试消息",
    "目标失效消息",
    "运行失败消息",
  ]) {
    assert(
      messagesText.some((text) => text.includes(expected)),
      `collab message missing: ${expected}`,
    );
  }
  const details = page.getByTestId("collab-delivery-details");
  await details.waitFor();
  assert.equal(await details.evaluate((node) => node.open), false);
  await details.locator("summary").click();
  await details.waitFor();
  const statusLabels = await details.getByTestId("collab-delivery-status").allInnerTexts();
  for (const label of ["仅记录", "运行中", "唤醒失败", "未投递", "运行未完成"]) {
    assert(
      statusLabels.includes(label),
      `missing delivery status ${label}: ${statusLabels.join(",")}`,
    );
  }
  const rowStatuses = await details
    .getByTestId("collab-delivery-row")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-status")));
  for (const status of ["recorded", "delivered", "queued", "invalid"]) {
    assert(rowStatuses.includes(status), `missing delivery row status ${status}: ${rowStatuses}`);
  }
  assert.match(await page.getByTestId("collab-readonly-notice").innerText(), /Human 可查看/);
  assert.equal(await page.getByTestId("message-input").count(), 0);
  await shot("14-collab-delivery-wide");

  const sourceBack = page.getByTestId("collab-back-link");
  assert.equal(await sourceBack.innerText(), "");
  assert.equal(await sourceBack.getAttribute("aria-label"), "返回来源");
  assert.equal(
    new URL(await sourceBack.getAttribute("href"), BASE).pathname,
    `/projects/${projectId}/chats/${dmLead1.id}`,
  );
  await sourceBack.click();
  await page.waitForURL((url) => url.pathname === `/projects/${projectId}/chats/${dmLead1.id}`);
  record("ordinary_collab_lead_entry_and_statuses", fixtures.liveCollabId);

  // Worker 端入口打开同一个 Chat ID 与共享记录
  await page.goto(`${BASE}/projects/${projectId}/chats/${dmWorker.id}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("crew-rail").waitFor();
  await ensureRail();
  const workerLiveRow = page.locator(
    `[data-testid="collab-rail-row"][data-chat-id="${fixtures.liveCollabId}"]`,
  );
  await workerLiveRow.waitFor();
  assert.equal(await workerLiveRow.getAttribute("data-chat-id"), fixtures.liveCollabId);
  await workerLiveRow.click();
  await page.waitForURL(
    (url) => url.pathname === `/projects/${projectId}/chats/${fixtures.liveCollabId}`,
  );
  await page.getByTestId("message-item").first().waitFor();
  assert.match(
    await page.locator('[data-testid="message-item"]').first().innerText(),
    /Lead 甲|Worker 丙|Human 已确认的工作提案|运行中：请整理发布清单/,
  );
  assert.equal(
    new URL(await page.getByTestId("collab-back-link").getAttribute("href"), BASE).pathname,
    `/projects/${projectId}/chats/${dmWorker.id}`,
  );
  await shot("15-collab-worker-same-chat");
  record("both_entries_same_collab_chat", fixtures.liveCollabId);

  // 12. 窄屏列表只显示顶层会话，从入口 DM 的 ?info=1 子会话打开同一协作
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/projects/${projectId}/chats`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("chat-list").waitFor();
  assert.equal(await page.locator('[data-testid="chat-item"][data-chat-kind="collab"]').count(), 0);
  await page.goto(`${BASE}/projects/${projectId}/chats/${dmWorker.id}?info=1`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("chat-details").waitFor();
  await page.getByTestId("crew-rail").waitFor();
  await ensureRail();
  const narrowLive = page.locator(
    `[data-testid="collab-rail-row"][data-chat-id="${fixtures.liveCollabId}"]`,
  );
  await narrowLive.waitFor();
  await shot("16-rail-collab-narrow");
  await narrowLive.click();
  await page.waitForURL(
    (url) => url.pathname === `/projects/${projectId}/chats/${fixtures.liveCollabId}`,
  );
  await page.getByTestId("collab-readonly-notice").waitFor();
  await page.getByTestId("message-item").first().waitFor();
  await page.getByTestId("collab-delivery-details").waitFor();
  const narrowBack = page.getByTestId("collab-back-link");
  assert.equal(await narrowBack.innerText(), "");
  assert.equal(await narrowBack.getAttribute("aria-label"), "返回来源");
  await shot("17-collab-delivery-narrow");
  await narrowBack.click();
  await page.waitForURL((url) => url.pathname === `/projects/${projectId}/chats/${dmWorker.id}`);
  assert.equal(new URL(page.url()).searchParams.get("info"), "1");
  await page.getByTestId("chat-details").waitFor({ state: "visible" });
  assert.equal(
    await page.getByTestId("child-sessions-tab-collab").getAttribute("aria-selected"),
    "true",
  );
  await narrowLive.waitFor({ state: "visible" });
  await shot("17b-collab-return-to-rail-narrow");
  await page.setViewportSize({ width: 1440, height: 1000 });
  record("narrow_rail_and_collab_detail", fixtures.liveCollabId);

  // 13. 现任 Lead 移除阻塞：Members 现有流程说明与设置入口
  await page.goto(`${BASE}/projects/${projectId}/members`, { waitUntil: "domcontentloaded" });
  const lead2Row = page.locator("li").filter({ hasText: lead2.name }).first();
  await lead2Row.waitFor();
  const removeButton = lead2Row.getByRole("button", { name: /移除/ });
  await removeButton.first().click();
  await page.getByTestId("confirm-member-mutation").click();
  await page.getByTestId("members-blocked-note").waitFor();
  const blocker = page.getByTestId("member-blocker-project_lead");
  await blocker.waitFor();
  assert.match(await blocker.innerText(), /现任 Project Lead 不能直接移除/);
  assert.match(await blocker.innerText(), /前往项目设置换任/);
  const link = page.getByTestId("member-blocker-project-lead-link");
  assert.match(await link.getAttribute("href"), new RegExp(`/projects/${projectId}/settings$`));
  assert.equal(await page.getByTestId("force-remove-member").count(), 0);
  await shot("18-member-lead-blocked");
  record("current_lead_removal_blocker_ui", lead2.name);

  writeFileSync(
    resolve(EVIDENCE, "results.json"),
    JSON.stringify({ passed: results, fixtures, pageErrors }, null, 2),
  );
  assert.equal(pageErrors.length, 0, `page errors: ${pageErrors.join(" | ")}`);
  console.log(`PASS all ${results.length} checks; evidence ${EVIDENCE}`);
} finally {
  await browser.close();
}
