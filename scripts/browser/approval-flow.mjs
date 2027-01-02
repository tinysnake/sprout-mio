import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { ensureAdminSession, resolveAuthCredentials } from "./auth-flow.mjs";

const BASE = process.env.BASE_URL;
const EVIDENCE = process.env.SPROUT_UI_EVIDENCE_DIR;
const DATABASE_URL = process.env.DATABASE_URL;
assert(BASE && EVIDENCE && DATABASE_URL, "isolated harness env required");
mkdirSync(EVIDENCE, { recursive: true });
const require = createRequire(join(process.cwd(), "package.json"));
const { chromium } = require("playwright");
const Database = require("better-sqlite3");
const load = (rel) => import(pathToFileURL(resolve(rel)).href);
const nav = await load("scripts/browser/ui-navigation.mjs");
const results = [];
function record(id, passed, detail = "") {
  results.push({ id, passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"} ${id} :: ${detail}`);
  assert(passed, `${id}: ${detail}`);
}
async function waitUntil(fn, message, timeout = 15000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`timeout: ${message} (last=${String(last)})`);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
const externalRequests = [];
const externalResponses = [];
const sandboxBlockedScripts = [];
const watchPage = (p) => {
  p.on("pageerror", (e) => errors.push(`pageerror: ${e}`));
  p.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    if (
      text.includes(
        "Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed",
      ) ||
      text.includes("Blocked autofocusing") ||
      text.includes("Refused to execute inline script") ||
      (text.includes("refresh") && text.includes("sandbox"))
    ) {
      sandboxBlockedScripts.push(text);
      return;
    }
    if (text.includes("Content Security Policy") || /Refused to (load|connect|frame)/.test(text))
      return;
    errors.push(`console: ${text}`);
  });
  p.on("request", (r) => {
    if (r.url().includes("example.test")) externalRequests.push(r);
  });
  p.on("response", (r) => {
    if (r.url().includes("example.test")) externalResponses.push(r.url());
  });
};
watchPage(page);
const shot = (p, name) => p.screenshot({ path: `${EVIDENCE}/${name}.png`, fullPage: false });
const stamp = Date.now();
const auth = resolveAuthCredentials({
  email: `approval-ui-${stamp}@example.test`,
  password: randomBytes(24).toString("base64url"),
  name: "审批验收 Human",
});
const email = auth.email;
let projectId,
  userId,
  dm,
  agentCtx,
  ctx,
  cards = {},
  profile;

try {
  await ensureAdminSession(page, { ...auth, base: BASE });
  await nav.waitForChats(page);
  const project = await nav.createProject(page, {
    name: `审批验收 ${stamp}`,
    description: "Approval UI verification",
  });
  projectId = project.id;
  await page.goto(`${BASE}${project.path}/inbox`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("approval-list-empty").waitFor();
  await page.getByTestId("approval-preview-empty").waitFor();
  record("empty_approvals_state", true, project.path);

  const dbRead = new Database(DATABASE_URL, { readonly: true });
  userId = (
    await waitUntil(
      () => dbRead.prepare("select id from user where email=?").get(email),
      "user row",
    )
  ).id;
  dbRead.close();
  ctx = {
    userId,
    requestId: (await load("src/contracts/ids.ts")).newId(
      (await load("src/contracts/ids.ts")).ID_PREFIXES.request,
    ),
  };

  const dbm = await load("src/db/index.ts");
  const schema = await load("src/db/schema.ts");
  const domain = await load("src/domain/approval-card.ts");
  const agentDomain = await load("src/domain/agent.ts");
  const chatDomain = await load("src/domain/chat.ts");
  const idsMod = await load("src/contracts/ids.ts");
  profile = agentDomain.createAgentProfile(
    { name: `审批助手 ${stamp}`, persona: "在验收中发出审批条目", harness: "pi" },
    ctx,
  );
  agentDomain.addProjectMember(projectId, profile.id, ctx);
  dm = chatDomain.createDirectChat(projectId, profile.id, ctx).chat;
  const instance = chatDomain.ensureInstance(dm.id, profile.id, ctx);
  const run = dbm.db
    .insert(schema.agentRun)
    .values({
      id: idsMod.newId(idsMod.ID_PREFIXES.run),
      instanceId: instance.id,
      chatId: dm.id,
      projectId,
      requestId: ctx.requestId,
      sessionId: instance.id,
      status: "running",
      startedAt: new Date(),
    })
    .returning()
    .get();
  agentCtx = {
    ...ctx,
    agent: { runId: run.id, instanceId: instance.id, agentProfileId: profile.id },
  };
  const create = (input, now) => domain.createApprovalCard(projectId, input, agentCtx, now);
  const now = Date.now();

  cards.A = create(
    {
      kind: "blocking",
      title: "补充发布说明",
      description: "确认是否把回滚步骤写进发布说明。",
      questions: [
        {
          id: "a_note",
          type: "short_text",
          html: '<p style="color:#2f6f42">补充一句话说明</p>',
          required: true,
        },
      ],
    },
    new Date(now - 3000),
  );
  cards.B = create({
    kind: "blocking",
    title: "确认截图里的文案",
    description: "设计稿中的首页副标题需要最终确认。",
    deadlineAt: new Date(now + 30 * 60000).toISOString(),
    timeoutMessage: "超时后将沿用现有文案。",
    questions: [
      {
        id: "b_choice",
        type: "single_choice",
        html: "<p>选择最终文案</p>",
        required: true,
        options: [
          { id: "b_keep", label: "沿用现有文案" },
          { id: "b_new", label: "采用截图里的新文案" },
        ],
      },
    ],
  });
  cards.C = create({
    kind: "blocking",
    title: "发布 v2.4 前确认方案",
    description: "上线前请确认发布批次、通知范围与备注。",
    deadlineAt: new Date(now + 15 * 60000).toISOString(),
    timeoutMessage: "超时后默认按方案 A 继续。",
    questions: [
      {
        id: "q1",
        type: "single_choice",
        html: '<section style="display:flex;gap:8px;align-items:center"><strong>发布版本</strong><span style="color:#b45309">v2.4</span></section><div data-test-graphic style="height:260px;background:#bbb">图表展示</div><meta http-equiv="refresh" content="0;url=https://example.test/refresh"><script>document.body.innerHTML="HACK"</script><form action="https://example.test/post"><input name="x"></form>',
        required: true,
        options: [
          {
            id: "opt_a",
            html: '<span><strong>方案 A</strong><img src="https://example.test/a.png" alt=""></span>',
          },
          { id: "opt_b", label: "方案 B（分两批）" },
        ],
      },
      {
        id: "q2",
        type: "multi_choice",
        html: "<p>选择通知渠道</p>",
        required: true,
        options: [
          { id: "opt_inapp", label: "站内" },
          { id: "opt_email", label: "邮件" },
          { id: "opt_webhook", label: "Webhook" },
        ],
      },
      { id: "q3", type: "short_text", html: "<p>窗口备注</p>", required: true },
      { id: "q4", type: "long_text", html: "<p>补充细节</p>", required: false },
    ],
  });
  cards.answer = create({
    kind: "answer_needed",
    title: "值班排期确认",
    description: "补位人员需在周五前确定。",
    questions: [
      {
        id: "duty",
        type: "single_choice",
        html: "<p>选择周末值班人</p>",
        required: true,
        options: [
          { id: "duty_a", label: "小安" },
          { id: "duty_b", label: "小柏" },
        ],
      },
    ],
  });
  cards.report = create({
    kind: "report",
    title: "夜间回归测试报告",
    description: "构建 #482 通过，2 个已知失败与昨日一致。",
  });

  const tOld = new Date(now - 30 * 60000);
  const oldReport = create(
    { kind: "report", title: "每日构建报告", description: "构建 #481 成功。" },
    tOld,
  );
  domain.markApprovalCardRead({ cardId: oldReport.cardId }, ctx, new Date(tOld.getTime() + 1000));
  const oldBlocking = create(
    {
      kind: "blocking",
      title: "已归档：值班安排",
      description: "已完成的旧审批。",
      questions: [
        {
          id: "old_q",
          type: "single_choice",
          html: "<p>选择值班安排</p>",
          required: true,
          options: [
            { id: "old_a", label: "周一" },
            { id: "old_b", label: "周二" },
          ],
        },
      ],
    },
    new Date(tOld.getTime() - 1000),
  );
  domain.submitApprovalAnswer(
    {
      cardId: oldBlocking.cardId,
      expectedRevision: 0,
      answers: [{ questionId: "old_q", value: "old_a" }],
    },
    ctx,
    new Date(tOld.getTime()),
  );
  for (let i = 0; i < 52; i++) {
    const t = new Date(tOld.getTime() - (i + 1) * 60000);
    const archived = create(
      {
        kind: "report",
        title: `归档报告 ${String(i + 1).padStart(2, "0")}`,
        description: `历史报告 ${i + 1}`,
      },
      t,
    );
    domain.markApprovalCardRead({ cardId: archived.cardId }, ctx, new Date(t.getTime() + 1000));
  }
  domain.sweepApprovalCards(new Date(tOld.getTime() + 6 * 60000));
  cards.oldBlocking = oldBlocking;

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="approval-list-item"]').first().waitFor();
  const waitNavUnread = (n) =>
    waitUntil(async () => {
      const label = await page
        .locator('[data-testid="tab-approvals"]')
        .first()
        .getAttribute("aria-label");
      return label === `Inbox, ${n} unread` ? label : false;
    }, `nav unread ${n}`);
  await waitNavUnread(5);
  record(
    "nav_red_dot_and_unread_count",
    await page.getByTestId("approvals-unread-dot").first().isVisible(),
    await page.locator('[data-testid="tab-approvals"]').first().getAttribute("aria-label"),
  );
  const projectMenuItems = (p) =>
    p.getByTestId("project-submenu").getByRole("link").allTextContents();
  const expectedMenuItems = ["Inbox", "Chats", "Tasks", "Members", "Project settings"];
  record(
    "desktop_cards_first_in_project_menu",
    JSON.stringify(await projectMenuItems(page)) === JSON.stringify(expectedMenuItems) &&
      (await page.getByRole("heading", { name: "Inbox", exact: true }).isVisible()),
  );
  await shot(page, "01-approvals-empty-then-seeded");

  // 首页恢复最近项目，且 Inbox 有未读时落到 Inbox。
  await waitUntil(
    () => page.evaluate((id) => localStorage.getItem("sprout:last-project") === id, projectId),
    "last project persisted",
  );
  await nav.navigate(page, "/");
  await page.waitForURL((u) => u.pathname === `/projects/${projectId}/inbox`, { timeout: 20000 });
  await page.locator('[data-testid="approval-list-item"]').first().waitFor();
  record("home_restores_project_and_opens_inbox_for_unread", true, page.url());

  // Chat 黄点与数字未读并排。
  await page.locator('[data-testid="tab-chats"]').first().click();
  await page.waitForURL((u) => u.pathname.endsWith("/chats"));
  const dmRow = page.locator(`[data-testid="chat-item"][data-chat-id="${dm.id}"]`).first();
  await dmRow.waitFor();
  const yellow = dmRow.getByTestId("chat-approval-unread-badge");
  await yellow.waitFor();
  record(
    "chat_yellow_approval_badge",
    (await yellow.textContent())?.trim() === "5",
    await yellow.getAttribute("aria-label"),
  );
  record(
    "chat_numeric_unread_beside_yellow",
    (await dmRow.getByTestId("chat-unread-badge").count()) === 1,
  );
  const orderOk = await dmRow.evaluate((el) => {
    const numeric = el.querySelector('[data-testid="chat-unread-badge"]');
    const yellowEl = el.querySelector('[data-testid="chat-approval-unread-badge"]');
    if (!numeric || !yellowEl) return false;
    return numeric.compareDocumentPosition(yellowEl) & Node.DOCUMENT_POSITION_FOLLOWING;
  });
  record("yellow_badge_after_numeric_unread", Boolean(orderOk));
  await shot(page, "02-chat-approval-unread-badge");

  await page.locator('[data-testid="tab-approvals"]').first().click();
  await page.waitForURL((u) => u.pathname.endsWith("/inbox"));
  await page.locator('[data-testid="approval-list-item"]').first().waitFor();
  const groups = await page.locator('[data-testid="approval-group"]').evaluateAll((els) =>
    els.map((el) => ({
      title: el.getAttribute("data-group"),
      items: [...el.querySelectorAll('[data-testid="approval-list-item-title"]')].map((x) =>
        x.textContent?.trim(),
      ),
    })),
  );
  record(
    "approval_groups_backend_order",
    JSON.stringify(groups.map((g) => g.title)) === JSON.stringify(["等待答复", "非阻塞"]) &&
      JSON.stringify(groups[0].items) ===
        JSON.stringify(["发布 v2.4 前确认方案", "确认截图里的文案", "补充发布说明"]),
    JSON.stringify(groups),
  );
  record(
    "list_exposure_does_not_mark_read",
    (await page.locator('[data-testid="approval-list-unread-badge"]').count()) === 5 &&
      (await page.locator('[data-testid="tab-approvals"]').first().getAttribute("aria-label")) ===
        "Inbox, 5 unread",
  );
  await page.getByTestId("approval-preview").waitFor();
  record(
    "desktop_preview_no_read",
    (await page.getByTestId("approval-preview").textContent())?.includes("发布 v2.4 前确认方案") &&
      (await page.getByTestId("approval-preview-open").isVisible()) &&
      (await page.getByTestId("approval-form").count()) === 0,
  );
  await shot(page, "03-approvals-desktop-list-preview");

  // 胶囊与底部表单：默认最新，前后切换，最小化，展开标已读。
  const capsule = page.getByTestId("approval-capsule");
  await capsule.waitFor();
  record(
    "capsule_blocking_only",
    (await page.getByTestId("approval-capsule-pending").textContent())?.includes("3 条待答") &&
      (await page.getByTestId("approval-capsule-unread").textContent())?.trim() === "3",
  );
  await capsule.click();
  const sheet = page.getByTestId("approval-sheet");
  await sheet.waitFor();
  await waitUntil(
    async () =>
      (await sheet.getByTestId("approval-detail-title").textContent())?.includes(
        "发布 v2.4 前确认方案",
      ),
    "sheet newest title",
  );
  record(
    "capsule_sheet_newest_default",
    (await sheet.getByTestId("approval-sheet-position").textContent())?.trim() === "1 / 3",
  );
  await waitNavUnread(4);
  record(
    "capsule_expand_marks_read",
    (await page.locator('[data-testid="approval-list-unread-badge"]').count()) === 4,
  );
  await sheet.getByTestId("approval-sheet-next").click();
  await waitUntil(
    async () =>
      (await sheet.getByTestId("approval-detail-title").textContent())?.includes(
        "确认截图里的文案",
      ),
    "sheet next B",
  );
  record(
    "capsule_next_card",
    (await sheet.getByTestId("approval-sheet-position").textContent())?.trim() === "2 / 3",
  );
  await waitNavUnread(3);
  await sheet.getByTestId("approval-sheet-prev").click();
  await waitUntil(
    async () =>
      (await sheet.getByTestId("approval-detail-title").textContent())?.includes(
        "发布 v2.4 前确认方案",
      ),
    "sheet prev C",
  );
  await shot(page, "04-desktop-capsule-sheet-c");
  await sheet.getByTestId("approval-sheet-minimize").click();
  await sheet.waitFor({ state: "hidden" });
  record("capsule_minimize_keeps_pending", await capsule.isVisible());

  // 跨入口：Chat 黄点同步已读变化（不刷新页面）。
  await page.locator('[data-testid="tab-chats"]').first().click();
  await page.waitForURL((u) => u.pathname.endsWith("/chats"));
  const dmRow2 = page.locator(`[data-testid="chat-item"][data-chat-id="${dm.id}"]`).first();
  await waitUntil(
    async () =>
      (await dmRow2.getByTestId("chat-approval-unread-badge").textContent())?.trim() === "3",
    "chat badge updates to 3",
  );
  record("chat_badge_cross_entry_update", true);
  await page.locator('[data-testid="tab-approvals"]').first().click();
  await page.waitForURL((u) => u.pathname.endsWith("/inbox"));
  await capsule.click();
  await sheet.waitFor();
  await waitUntil(
    async () =>
      (await sheet.getByTestId("approval-detail-title").textContent())?.includes(
        "发布 v2.4 前确认方案",
      ),
    "sheet reopen C",
  );
  const frame = sheet.locator('iframe[data-testid="approval-html-frame"]').first();
  await frame.waitFor();
  const frameDoc = frame.contentFrame();
  await waitUntil(
    async () => (await frameDoc.locator("body").textContent())?.includes("发布版本"),
    "iframe isolated html text",
  );
  const frameText = await frameDoc.locator("body").textContent();
  record(
    "approval_html_isolated_no_scripts",
    frameText?.includes("发布版本") &&
      (await frameDoc.locator("section").count()) >= 1 &&
      (await frameDoc.locator("body").textContent())?.trim() !== "HACK",
    String(frameText).slice(0, 80),
  );
  await waitUntil(
    async () => (await frame.boundingBox())?.height >= 280,
    "HTML graphic fully visible",
  );
  record("approval_html_auto_height", true, JSON.stringify(await frame.boundingBox()));
  record(
    "approval_html_sandbox_and_csp",
    (await frame.getAttribute("sandbox")) === "allow-same-origin" &&
      (await frame.getAttribute("referrerpolicy")) === "no-referrer" &&
      (await frameDoc.locator("form").count()) >= 1,
  );
  const sheetQ = (id) =>
    sheet.locator(`[data-testid="approval-question"][data-question-id="${id}"]`);
  await sheetQ("q1").locator('input[value="opt_a"]').check();
  await sheetQ("q2").locator('input[value="opt_inapp"]').check();
  await sheetQ("q2").locator('input[value="opt_email"]').check();
  await sheetQ("q3").locator('[data-testid="approval-text-input"]').fill("两周内可以发布");
  await sheetQ("q4")
    .locator('[data-testid="approval-text-input"]')
    .fill("请提前通知值班同学，周五晚间灰度。");
  await shot(page, "05-desktop-capsule-form-filled");
  await sheet.getByTestId("approval-submit-button").click();
  await sheet.waitFor({ state: "hidden", timeout: 10000 });
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-capsule-pending").textContent())?.includes("2 条待答"),
    "capsule exits after submit",
  );
  record("capsule_immediate_exit_after_submit", true);
  await waitNavUnread(3);

  // 已提交版本与修正。
  await page.goto(`${BASE}/projects/${projectId}/inbox/${cards.C.cardId}`, {
    waitUntil: "domcontentloaded",
  });
  const detail = page.getByTestId("approval-detail");
  await detail.waitFor();
  await waitUntil(
    async () => (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已提交",
    "C answered status",
  );
  record(
    "submitted_revision_and_disabled_form",
    (await page.getByTestId("approval-submitted-revision").textContent())?.includes(
      "已提交第 1 版",
    ) &&
      (await page.getByTestId("approval-status-line").textContent())?.includes(
        "已提交第 1 版 · 等待归档",
      ) &&
      !(await page.getByTestId("approval-text-input").first().isEditable()) &&
      (await page.locator('input[value="opt_a"]').isDisabled()),
  );
  await page.getByTestId("approval-edit-button").click();
  await page.getByTestId("approval-exit-edit").waitFor();
  await waitUntil(
    async () => !(await page.getByTestId("approval-text-input").first().isDisabled()),
    "edit inputs enabled",
  );
  record(
    "edit_session_prefills_latest_answer",
    (await page.locator('input[value="opt_a"]').isChecked()) &&
      (await page.getByTestId("approval-text-input").first().inputValue()) === "两周内可以发布",
    `line=${await page.getByTestId("approval-status-line").textContent()}`,
  );
  await page
    .locator('[data-testid="approval-question"][data-question-id="q1"] input[value="opt_b"]')
    .check();
  await page
    .locator(
      '[data-testid="approval-question"][data-question-id="q3"] [data-testid="approval-text-input"]',
    )
    .fill("修正后的意见");
  await page.getByTestId("approval-submit-button").click();
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已修正 · 第 2 版",
    "revision 2 status",
  );
  record(
    "revision_two_recorded",
    (await page.getByTestId("approval-submitted-revision").textContent())?.includes(
      "已提交第 2 版",
    ) && (await page.getByTestId("approval-versions").count()) === 1,
  );
  await page.getByTestId("approval-versions").locator("summary").click();
  const versionsText = await page.getByTestId("approval-versions").textContent();
  record(
    "version_history_lists_both",
    versionsText?.includes("第 1 版") &&
      versionsText?.includes("第 2 版") &&
      versionsText?.includes("修正后的意见"),
    String(versionsText),
  );
  await shot(page, "06-desktop-detail-revision-history");

  // 持久编辑会话 + 5 分钟默认在领域测试覆盖；这里把服务端会话期限缩短后重载，验证无操作自动退出并保留第 2 版。
  await page.getByTestId("approval-edit-button").click();
  await page.getByTestId("approval-exit-edit").waitFor();
  const dbWrite = new Database(DATABASE_URL);
  const sessionRow = await waitUntil(
    () =>
      dbWrite
        .prepare("select id from approval_edit_session where card_id=? and state='active'")
        .get(cards.C.cardId),
    "active session row",
  );
  dbWrite
    .prepare("update approval_edit_session set expires_at=? where id=?")
    .run(Date.now() + 6000, sessionRow.id);
  dbWrite.close();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("approval-detail").waitFor();
  await page.getByTestId("approval-exit-edit").waitFor();
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-exit-edit").count()) === 0 &&
      (await page.getByTestId("approval-edit-button").isVisible()) &&
      (await page.getByTestId("approval-status-line").textContent())?.includes(
        "已提交第 2 版 · 等待归档",
      ),
    "idle auto exit",
    15000,
  );
  record(
    "idle_edit_auto_exit_keeps_submission",
    (await page.getByTestId("approval-exit-edit").count()) === 0 &&
      (await page.getByTestId("approval-submitted-revision").textContent())?.includes(
        "已提交第 2 版",
      ) &&
      (await page.getByTestId("approval-edit-button").isVisible()) &&
      !(await page.getByTestId("approval-text-input").first().isEditable()),
  );

  // 人类取消等待：继续等待保留输入；确认取消即时停止输入。
  await page.goto(`${BASE}/projects/${projectId}/inbox/${cards.B.cardId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("approval-detail").waitFor();
  await page.getByTestId("approval-cancel-button").click();
  await page.getByTestId("approval-cancel-dialog").waitFor();
  await shot(page, "07-desktop-cancel-dialog");
  await page.getByTestId("approval-cancel-keep").click();
  await page.getByTestId("approval-cancel-dialog").waitFor({ state: "hidden" });
  record(
    "cancel_keep_option_still_editable",
    (await page.getByTestId("approval-cancel-button").isVisible()) &&
      !(await page.locator('input[value="b_keep"]').isDisabled()),
  );
  await page.getByTestId("approval-cancel-button").click();
  await page.getByTestId("approval-cancel-confirm").click();
  await waitUntil(
    async () => (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已取消",
    "canceled status",
  );
  record(
    "human_cancel_stops_input",
    (await page.getByTestId("approval-status-line").textContent())?.includes(
      "你已取消等待，Agent 已收到通知。",
    ) &&
      (await page.getByTestId("approval-form").count()) === 0 &&
      (await page.getByTestId("approval-cancel-button").count()) === 0,
  );

  // 只读报告：打开标已读并立即归档，报告内容可见。
  await page.goto(`${BASE}/projects/${projectId}/inbox/${cards.report.cardId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("approval-detail").waitFor();
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已读报告",
    "report read archived",
  );
  record(
    "report_read_archives_keeps_content",
    (await page.getByTestId("approval-report-content").textContent())?.includes("构建 #482 通过") &&
      (await page.getByTestId("approval-form").count()) === 0,
    await page.getByTestId("approval-status-pill").textContent(),
  );

  // 历史分页与直接归档详情。
  await page.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="approval-list-item"]').first().waitFor();
  await page.getByTestId("approval-mode-toggle").click();
  await waitUntil(
    async () =>
      new URL(page.url()).searchParams.get("view") === "history" &&
      (await page.locator('[data-testid="approval-workspace"]').getAttribute("data-mode")) ===
        "history",
    "history URL",
  );
  await waitUntil(
    async () => (await page.locator('[data-testid="approval-list-item"]').count()) === 50,
    "history first page loaded",
    15000,
  );
  const firstCount = await page.locator('[data-testid="approval-list-item"]').count();
  record("history_first_page_50", firstCount === 50, String(firstCount));
  await page.getByTestId("approval-history-more").click();
  await waitUntil(
    async () => (await page.locator('[data-testid="approval-list-item"]').count()) > 50,
    "history second page",
  );
  const totalHistory = await page.locator('[data-testid="approval-list-item"]').count();
  record(
    "history_pagination_loads_rest",
    totalHistory === 55 && (await page.getByTestId("approval-history-more").count()) === 0,
    String(totalHistory),
  );
  await shot(page, "08-desktop-history");
  await page.getByTestId("approval-list-item").filter({ hasText: "已归档：值班安排" }).click();
  await page.waitForURL((u) => u.pathname.endsWith(`/inbox/${cards.oldBlocking.cardId}`));
  await page.getByTestId("approval-detail").waitFor();
  await waitUntil(
    async () => (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已提交",
    "archived answered detail",
  );
  record(
    "archived_detail_direct_from_history",
    (await page.getByTestId("approval-status-line").textContent())?.includes(
      "已归档 · 已提交第 1 版",
    ) && (await page.getByTestId("approval-edit-button").count()) === 0,
    new URL(page.url()).search,
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByTestId("approval-detail").waitFor();
  record(
    "archived_detail_direct_url_reload",
    (await page.getByTestId("approval-detail-title").textContent())?.trim() === "已归档：值班安排",
  );
  await page.goBack({ waitUntil: "domcontentloaded" });
  await waitUntil(
    async () =>
      new URL(page.url()).searchParams.get("view") === "history" &&
      (await page.locator('[data-testid="approval-workspace"]').getAttribute("data-mode")) ===
        "history",
    "browser back to history",
  );

  // Agent 取消打开的条目：输入立刻停止，已提交版本保留。
  const cancelCard = create({
    kind: "blocking",
    title: "Agent 取消中的条目",
    description: "用于验证 Agent 取消。",
    questions: [{ id: "e_q", type: "short_text", html: "<p>先回答再修正</p>", required: true }],
  });
  await page.goto(`${BASE}/projects/${projectId}/inbox/${cancelCard.cardId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("approval-detail").waitFor();
  await page.getByTestId("approval-text-input").fill("第一版回答");
  await page.getByTestId("approval-submit-button").click();
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-submitted-revision").textContent())?.includes(
        "已提交第 1 版",
      ),
    "cancel card submitted",
  );
  await page.getByTestId("approval-edit-button").click();
  await page.getByTestId("approval-exit-edit").waitFor();
  await page.getByTestId("approval-text-input").fill("尚未提交的修改");
  domain.cancelApprovalCardByAgent(
    projectId,
    { cardId: cancelCard.cardId, reason: "Agent 已切换到新方案" },
    agentCtx,
  );
  await waitUntil(
    async () => (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已取消",
    "agent canceled detail",
    40000,
  );
  record(
    "agent_cancel_stops_input_keeps_revision",
    (await page.getByTestId("approval-status-line").textContent())?.includes("本条目已取消") &&
      (await page.getByTestId("approval-exit-edit").count()) === 0 &&
      !(await page.getByTestId("approval-text-input").first().isEditable()) &&
      (await page.getByTestId("approval-submitted-revision").textContent())?.includes(
        "已提交第 1 版",
      ),
  );

  // 超时：Agent 收结果，打开详情立即显示已超时。
  const timeoutCard = create({
    kind: "blocking",
    title: "即将超时的确认",
    deadlineAt: new Date(Date.now() + 6000).toISOString(),
    timeoutMessage: "超时默认继续。",
    questions: [{ id: "t_q", type: "short_text", html: "<p>补充说明</p>", required: false }],
  });
  await page.goto(`${BASE}/projects/${projectId}/inbox/${timeoutCard.cardId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByTestId("approval-detail").waitFor();
  await waitUntil(
    async () => (await page.getByTestId("approval-status-pill").textContent())?.trim() === "已超时",
    "timeout event detail",
    20000,
  );
  record(
    "timeout_event_updates_open_detail",
    (await page.getByTestId("approval-status-line").textContent())?.includes(
      "等待已超时，Agent 已收到通知。",
    ) && (await page.getByTestId("approval-submit-button").count()) === 0,
  );

  // 非阻塞两种 toast：复用 Chat 小提醒；查看跳转详情。
  await page.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="approval-list-item"]').first().waitFor();
  await new Promise((r) => setTimeout(r, 500));
  const toastAnswer = create({
    kind: "answer_needed",
    title: "临时上线窗口确认",
    description: "请确认今晚窗口。",
    questions: [
      {
        id: "tw",
        type: "single_choice",
        html: "<p>是否可用</p>",
        required: true,
        options: [
          { id: "yes", label: "可以" },
          { id: "no", label: "不行" },
        ],
      },
    ],
  });
  const toastReport = create({
    kind: "report",
    title: "冒烟测试报告",
    description: "新报告正文。",
  });
  const answerToast = page.getByTestId("chat-toast").filter({ hasText: "收到非阻塞请求" });
  const reportToast = page.getByTestId("chat-toast").filter({ hasText: "收到只读报告" });
  await answerToast.waitFor({ timeout: 40000 });
  await reportToast.waitFor({ timeout: 10000 });
  record(
    "nonblocking_answer_needed_toast",
    (await answerToast.textContent())?.includes("临时上线窗口确认") &&
      (await answerToast.getByTestId("chat-toast-action").textContent())?.includes("查看"),
  );
  record(
    "nonblocking_report_toast",
    (await reportToast.textContent())?.includes("冒烟测试报告") &&
      (await reportToast.getByTestId("chat-toast-action").count()) === 1,
  );
  await shot(page, "09-desktop-nonblocking-toasts");
  await answerToast.getByTestId("chat-toast-action").click();
  await page.waitForURL((u) => u.pathname.endsWith(`/inbox/${toastAnswer.cardId}`));
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-detail-title").textContent())?.includes("临时上线窗口确认"),
    "toast action detail title",
  );
  record("nonblocking_toast_action_opens_detail", true);
  await page.goto(`${BASE}/projects/${projectId}/inbox/${toastReport.cardId}`, {
    waitUntil: "domcontentloaded",
  });
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-report-content").textContent())?.includes("新报告正文"),
    "report toast action detail",
  );

  // 胶囊事件后立即退出：打开胶囊 sheet 后让 Agent 取消当前卡。
  create({
    kind: "blocking",
    title: "胶囊事件退出验证",
    questions: [{ id: "ev", type: "short_text", html: "<p>随便填</p>", required: false }],
  });
  await page.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  await page.locator('[data-testid="approval-list-item"]').first().waitFor();
  await waitUntil(
    async () => await page.getByTestId("approval-capsule").isVisible(),
    "capsule available before event",
  );
  await page.getByTestId("approval-capsule").click();
  await page.getByTestId("approval-sheet").waitFor();
  await waitUntil(
    async () =>
      (
        await page.getByTestId("approval-sheet").getByTestId("approval-detail-title").textContent()
      )?.includes("胶囊事件退出验证"),
    "event card default sheet",
  );
  await page.getByTestId("approval-sheet").getByTestId("approval-cancel-button").click();
  await page.getByTestId("approval-cancel-dialog").waitFor();
  await page.getByTestId("approval-cancel-confirm").click();
  await page.getByTestId("approval-sheet").waitFor({ state: "hidden", timeout: 10000 });
  record("capsule_closes_immediately_on_event", true);

  // 来源 Chat 锚点：旧历史消息 + 直接 URL + 刷新/前进后退 + 可见才已读 + Chat 条目回详情 + 跨窗口。
  const deepCard = create({
    kind: "blocking",
    title: "历史锚点确认",
    description: "锚点落在旧历史里。",
    questions: [
      { id: "deep_q", type: "short_text", html: "<p>确认旧消息锚点</p>", required: true },
    ],
  });
  for (let i = 0; i < 58; i++) {
    chatDomain.sendMessage(
      dm.id,
      { senderKind: "human", senderId: userId, body: `滚动填充消息 ${i + 1}` },
      ctx,
      {},
      [],
      { wake: false },
    );
  }
  const deepUrl = `${BASE}/projects/${projectId}/chats/${dm.id}?anchor=${deepCard.anchorMessageId}`;
  const page2 = await context.newPage();
  watchPage(page2);
  await page2.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  await page2.locator('[data-testid="approval-list-item"]').first().waitFor();
  const countBeforeLabel = await page2
    .locator('[data-testid="tab-approvals"]')
    .first()
    .getAttribute("aria-label");
  const beforeCount = Number(countBeforeLabel?.match(/Inbox, (\d+) unread/)?.[1] ?? NaN);
  await page.goto(deepUrl, { waitUntil: "domcontentloaded" });
  const anchorLi = page.locator(
    `[data-testid="message-history"] [data-approval-card-id="${deepCard.cardId}"]`,
  );
  await anchorLi.waitFor({ timeout: 20000 });
  await waitUntil(
    async () =>
      anchorLi.evaluate((el) => {
        const scroller = document.querySelector('[data-testid="message-history"]');
        if (!scroller) return false;
        const r = el.getBoundingClientRect();
        const s = scroller.getBoundingClientRect();
        return r.bottom > s.top + 2 && r.top < s.bottom - 2;
      }),
    "anchor visible in chat viewport",
  );
  record(
    "chat_anchor_direct_url_scrolls_old_history",
    new URL(page.url()).searchParams.get("anchor") === deepCard.anchorMessageId &&
      (await anchorLi.getByTestId("approval-message-link").isVisible()),
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  const anchorLiReload = page.locator(
    `[data-testid="message-history"] [data-approval-card-id="${deepCard.cardId}"]`,
  );
  await anchorLiReload.waitFor({ timeout: 20000 });
  await waitUntil(
    () =>
      anchorLiReload.evaluate((el) => {
        const s = document
          .querySelector('[data-testid="message-history"]')
          ?.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return s && r.bottom > s.top && r.top < s.bottom;
      }),
    "anchor visible after reload",
  );
  record("chat_anchor_reload_supported", true);
  const afterCount = await waitUntil(async () => {
    const label = await page
      .locator('[data-testid="tab-approvals"]')
      .first()
      .getAttribute("aria-label");
    const n = Number(label?.match(/Inbox, (\d+) unread/)?.[1] ?? NaN);
    return Number.isFinite(n) && n === beforeCount - 1 ? n : false;
  }, "anchor visible marks read");
  record(
    "chat_anchor_visible_marks_read",
    afterCount === beforeCount - 1,
    `${beforeCount}->${afterCount}`,
  );
  await waitUntil(async () => {
    const label = await page2
      .locator('[data-testid="tab-approvals"]')
      .first()
      .getAttribute("aria-label");
    const n = Number(label?.match(/Inbox, (\d+) unread/)?.[1] ?? NaN);
    return Number.isFinite(n) && n === beforeCount - 1;
  }, "second window updates via feed/poll");
  record("cross_window_approval_read_update", true);
  await shot(page, "10-chat-anchor-old-history");
  await anchorLiReload.getByTestId("approval-message-link").click();
  await page.waitForURL((u) => u.pathname.endsWith(`/inbox/${deepCard.cardId}`));
  await waitUntil(
    async () =>
      (await page.getByTestId("approval-detail-title").textContent())?.includes("历史锚点确认"),
    "chat entry detail title",
  );
  record("chat_entry_returns_to_approval_detail", true);
  await page2.close();

  // 手机独立详情：列表/详情切换、历史上下文（分页 + 滚动 + URL）返回保留。
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    storageState: await context.storageState(),
  });
  const mobile = await mobileContext.newPage();
  watchPage(mobile);
  await mobile.goto(`${BASE}/projects/${projectId}/inbox`, { waitUntil: "domcontentloaded" });
  await mobile.locator('[data-testid="approval-list-pane"]').waitFor();
  await mobile.getByTestId("mobile-projects").click();
  await mobile.getByTestId("project-submenu").waitFor();
  record(
    "mobile_cards_first_in_project_menu",
    JSON.stringify(await projectMenuItems(mobile)) === JSON.stringify(expectedMenuItems),
  );
  await shot(mobile, "11-mobile-project-menu");
  await mobile.getByTestId("mobile-projects").click();
  const mListBox = await mobile.locator('[data-testid="approval-list-pane"]').boundingBox();
  const mDetailBox0 = await mobile.locator('[data-testid="approval-detail-pane"]').boundingBox();
  record(
    "mobile_list_only",
    Boolean(mListBox && mListBox.width > 300 && (!mDetailBox0 || mDetailBox0.width === 0)),
    JSON.stringify({ mListBox, mDetailBox0 }),
  );
  await mobile.getByTestId("approval-mode-toggle").click();
  await waitUntil(
    async () =>
      new URL(mobile.url()).searchParams.get("view") === "history" &&
      (await mobile.locator('[data-testid="approval-workspace"]').getAttribute("data-mode")) ===
        "history",
    "mobile history mode",
  );
  await mobile.locator('[data-testid="approval-list-item"]').first().waitFor();
  if (
    await mobile
      .getByTestId("approval-history-more")
      .isVisible()
      .catch(() => false)
  ) {
    await mobile.getByTestId("approval-history-more").click();
    await waitUntil(
      async () => (await mobile.locator('[data-testid="approval-list-item"]').count()) > 50,
      "mobile history page 2",
    );
  }
  const mListCountBefore = await mobile.locator('[data-testid="approval-list-item"]').count();
  await mobile.locator('[data-testid="approval-list-pane"]').evaluate((el) => {
    el.scrollTop = 420;
  });
  const scrollBefore = await mobile
    .locator('[data-testid="approval-list-pane"]')
    .evaluate((el) => el.scrollTop);
  await shot(mobile, "11-mobile-history-list");
  const mTarget = mobile
    .locator('[data-testid="approval-list-item"]')
    .filter({ hasText: "归档报告 20" });
  await mTarget.evaluate((el) => {
    const pane = el.closest('[data-testid="approval-list-pane"]');
    const delta = el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 140;
    pane.scrollTop += delta;
  });
  await mobile.waitForTimeout(120);
  const scrollAtClick = await mobile
    .locator('[data-testid="approval-list-pane"]')
    .evaluate((el) => el.scrollTop);
  await mTarget.click();
  await mobile.waitForURL(
    (u) => u.pathname.endsWith(`/inbox/${oldReport.cardId}`) || u.pathname.includes("/inbox/"),
  );
  await mobile.getByTestId("approval-detail").waitFor();
  const mListDetailOpen = await mobile
    .locator('[data-testid="approval-detail-pane"]')
    .boundingBox();
  record(
    "mobile_independent_detail_screen",
    Boolean(mListDetailOpen && mListDetailOpen.width > 300) &&
      (await mobile.getByTestId("approval-list-pane").isHidden()) &&
      (await mobile.getByTestId("approval-back").isVisible()),
  );
  const back = mobile.getByTestId("approval-back");
  const backBox = await back.boundingBox();
  const titleBox = await mobile.getByRole("heading", { name: "Inbox", exact: true }).boundingBox();
  const backLabel = await back.getAttribute("aria-label");
  await shot(mobile, "12-mobile-detail");
  record(
    "mobile_detail_back_in_header",
    backLabel === "返回历史列表" &&
      Boolean(
        backBox &&
        titleBox &&
        backBox.x + backBox.width <= titleBox.x &&
        backBox.y <= titleBox.y &&
        backBox.y + backBox.height >= titleBox.y + titleBox.height,
      ) &&
      (await mobile.locator("header").filter({ has: back }).count()) === 1,
    JSON.stringify({ backLabel, backBox, titleBox, url: mobile.url() }),
  );
  await mobile.getByTestId("approval-back").click();
  await waitUntil(
    async () =>
      new URL(mobile.url()).searchParams.get("view") === "history" &&
      (await mobile.locator('[data-testid="approval-list-pane"]').isVisible()),
    "mobile back list restored",
  );
  const mCountAfter = await mobile.locator('[data-testid="approval-list-item"]').count();
  const scrollAfter = await mobile
    .locator('[data-testid="approval-list-pane"]')
    .evaluate((el) => el.scrollTop);
  record(
    "mobile_back_preserves_history_context",
    mCountAfter === mListCountBefore &&
      Math.abs(scrollAfter - scrollAtClick) <= 4 &&
      scrollAtClick > 0,
    JSON.stringify({ mListCountBefore, mCountAfter, scrollBefore, scrollAtClick, scrollAfter }),
  );
  const overflow = await mobile.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  record("mobile_no_horizontal_overflow", !overflow);
  await mobile.close();
  await mobileContext.close();

  await new Promise((r) => setTimeout(r, 200));
  const unblocked = externalRequests.filter((request) => {
    const failure = request.failure()?.errorText ?? "";
    return !failure.includes("csp");
  });
  record(
    "no_external_example_test_requests",
    unblocked.length === 0 && externalResponses.length === 0,
    JSON.stringify({
      attempted: externalRequests.length,
      blockedByCsp: externalRequests.length - unblocked.length,
      unblocked: unblocked.map((request) => ({
        url: request.url(),
        failure: request.failure()?.errorText ?? null,
      })),
      responses: externalResponses,
    }),
  );
  record(
    "approval_html_blocks_script_console",
    sandboxBlockedScripts.length >= 1,
    `blocked=${sandboxBlockedScripts.length}`,
  );
  record("no_console_or_page_errors", errors.length === 0, JSON.stringify(errors.slice(0, 5)));
} catch (error) {
  console.error("E2E FAILURE", error);
  try {
    await page.screenshot({ path: `${EVIDENCE}/99-failure.png`, fullPage: false });
  } catch {}
  try {
    console.log(
      "NAV LABEL",
      await page.locator('[data-testid="tab-approvals"]').first().getAttribute("aria-label"),
    );
  } catch {}
  process.exitCode = 1;
} finally {
  await browser.close();
}
