// DM + Crew 正式页面：管理员会话、成员治理、标题、消息持久化与窄屏。
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { chromium } from "playwright";
import { ensureAdminSession, resolveAuthCredentials } from "./auth-flow.mjs";
import { createProject, waitForChats, waitForRailChat } from "./ui-navigation.mjs";

const BASE = process.env.BASE_URL;
const EVIDENCE = process.env.SPROUT_UI_EVIDENCE_DIR;
assert(BASE && EVIDENCE && process.env.DATABASE_URL, "isolated browser harness is required");
mkdirSync(EVIDENCE, { recursive: true });
const results = [];
function record(id, passed, detail = "") {
  results.push({ id, passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"} ${id} :: ${detail}`);
  assert(passed, `${id}: ${detail}`);
}
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
const database = new Database(process.env.DATABASE_URL, { readonly: true });
const shot = (name) => page.screenshot({ path: `${EVIDENCE}/${name}.png`, fullPage: true });
let crewPath;
let dmPath;
try {
  const stamp = Date.now();
  const auth = resolveAuthCredentials({
    email: `crew-ui-${stamp}@example.test`,
    password: randomBytes(24).toString("hex"),
    name: "Crew UI Human",
  });
  await ensureAdminSession(page, { ...auth, base: BASE });
  await waitForChats(page);
  const project = await createProject(page, {
    name: `Crew UI ${stamp}`,
    description: "DM + Crew gate",
  });
  record("project_created_to_chats", true, project.path);
  // 新契约：新建 Project 不自动建 Crew，先由创建者显式加成员再新建 Crew。
  const assistant = database
    .prepare(
      "SELECT p.lead_profile_id AS id, ap.name AS name FROM project p JOIN agent_profile ap ON ap.id = p.lead_profile_id WHERE p.id = ?",
    )
    .get(project.id);
  assert.ok(assistant?.id, "Project 小助理 profile 必须存在");
  const names = [`Lead ${stamp}`, `Worker ${stamp}`];
  const profileIds = {};
  for (const name of names) {
    await page.getByTestId("nav-agents").click();
    await page.waitForURL((url) => url.pathname === "/agents");
    await page.getByTestId("new-agent-trigger").click();
    await page.getByTestId("agent-name-input").fill(name);
    await page.getByTestId("agent-persona-input").fill("Crew browser fixture");
    await page.getByTestId("agent-submit").click();
    await page.getByTestId("agent-item-name").filter({ hasText: name }).waitFor();
    await page.goto(`${BASE}${project.path}/members`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("add-member-trigger").click();
    await page.getByTestId("add-member-select").selectOption({ label: name });
    await page.getByTestId("add-member-submit").click();
    await page.getByTestId("member-item-name").filter({ hasText: name }).waitFor();
    profileIds[name] = database.prepare("SELECT id FROM agent_profile WHERE name = ?").get(name).id;
  }
  record("agent_members_created", true, profileIds);
  await page.goto(`${BASE}${project.path}/chats`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("chat-list-content").waitFor();
  record(
    "project_starts_without_crew",
    database
      .prepare("SELECT count(*) AS n FROM chat WHERE project_id = ? AND kind = 'crew'")
      .get(project.id).n === 0,
    "新建 Project 的 Crew 数为 0",
  );
  await page.getByTestId("new-chat").click();
  await page.getByTestId("new-chat-dialog").waitFor();
  await page.getByTestId("new-crew").click();
  await page.getByTestId("crew-title-input").fill(`Crew ${stamp}`);
  await page.getByTestId("crew-lead-select").selectOption(assistant.id);
  await page.getByTestId("crew-create-submit").click();
  await page.waitForURL((url) => /\/chats\/cnv_[0-9a-f]{8,16}$/.test(url.pathname), {
    timeout: 20000,
  });
  await page.goto(`${BASE}${project.path}/chats`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("chat-list-content").waitFor();
  const crewItem = page.locator('[data-testid="chat-item"][data-chat-kind="crew"]');
  await crewItem.waitFor();
  record("crew_present_in_list", (await crewItem.count()) === 1);
  record(
    "chat_filters_dm_and_crew",
    (await page.getByTestId("filter-dm").count()) === 1 &&
      (await page.getByTestId("filter-crew").count()) === 1,
  );
  await crewItem.click();
  await page.waitForURL((url) => /\/chats\/[^/]+$/.test(url.pathname));
  crewPath = new URL(page.url()).pathname;
  const crewId = crewPath.split("/").at(-1);
  await waitForRailChat(page, crewId);
  record(
    "crew_human_owner",
    (await page.getByTestId("chat-owner-name").textContent()).includes("Human"),
  );
  record(
    "crew_initial_lead",
    assistant.name === "Lulu" &&
      (await page.getByTestId("chat-member-lead-badge").locator("..").textContent()).includes(
        assistant.name,
      ),
    `显式指定的小助理 ${assistant.name} 负责 Crew`,
  );
  record(
    "crew_explicit_members",
    (await page.getByTestId("chat-member-select").count()) === 1,
    "Project worker is not automatically a Crew member",
  );
  const boxes = await page.evaluate(() =>
    ["chat-list-panel", "chat-detail-panel", "chat-inspector"].map((id) => {
      const rect = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      return rect && { x: rect.x, width: rect.width };
    }),
  );
  record(
    "three_columns_visible",
    boxes.every((box) => box?.width > 0) && boxes[0].x < boxes[1].x && boxes[1].x < boxes[2].x,
    JSON.stringify(boxes),
  );
  record(
    "crew_details_sections",
    (await page.getByTestId("chat-details-members").count()) === 1 &&
      (await page.getByTestId("chat-details-owner").count()) === 1 &&
      (await page.getByTestId("chat-details-activity").count()) === 1,
  );
  record(
    "crew_details_drop_instance_row",
    (await page.getByTestId("inspector-instance-id").count()) === 0,
  );
  record(
    "crew_governance_entries_unique",
    (await page.getByTestId("crew-governance-open").count()) === 1 &&
      (await page.getByTestId("crew-lead-select").count()) === 0 &&
      (await page.getByTestId("crew-archive").count()) === 0 &&
      (await page.getByTestId("chat-member-add").count()) === 1,
    "Crew 治理收成一个入口，右栏不直接展开治理表单",
  );
  await page.getByTestId("chat-member-add").click();
  await page.getByTestId("chat-member-add-select").selectOption({ label: names[1] });
  await page.getByTestId("chat-member-add-submit").click();
  await page.getByTestId("chat-member-select").filter({ hasText: names[1] }).waitFor();
  record(
    "crew_worker_added_explicitly",
    (await page.getByTestId("chat-member-select").count()) === 2,
  );
  await page.getByTestId("chat-member-select").filter({ hasText: names[1] }).click();
  record(
    "member_row_selects_profile",
    (await page.getByTestId("inspector-agent-name").textContent()).includes(names[1]),
  );
  const ownerBefore = await page.getByTestId("chat-owner-name").textContent();
  record(
    "crew_governance_entries_visible",
    (await page.getByTestId("chat-details-crew").textContent()).includes("Crew 治理") &&
      (await page.getByTestId("crew-governance-open").count()) === 1,
  );
  await page.getByTestId("crew-governance-open").click();
  await page.getByTestId("crew-governance-dialog").waitFor();
  record(
    "crew_governance_modal_contains_all_sections",
    (await page.getByTestId("crew-rules-input").count()) === 1 &&
      (await page.getByTestId("crew-lead-select").count()) === 1 &&
      (await page.getByTestId("crew-archive").count()) === 1,
    "规则、改任 lead 与归档都在治理弹窗内",
  );
  const ruleText = `先读 docs/project-conventions.md（${stamp}）`;
  await page.getByTestId("crew-rules-input").fill(ruleText);
  await page.getByTestId("crew-rules-save").click();
  await page.waitForFunction(
    (expected) =>
      document
        .querySelector('[data-testid="crew-rules-status"]')
        ?.textContent?.includes("已设置") === true &&
      document.querySelector('[data-testid="crew-rules-input"]')?.value === expected,
    ruleText,
    { timeout: 10000 },
  );
  record(
    "crew_rules_saved_from_governance_dialog",
    database.prepare("SELECT crew_rules AS rules FROM chat WHERE id = ?").get(crewId).rules ===
      ruleText,
  );
  await page.screenshot({ path: `${EVIDENCE}/crew-governance-dialog.png` });
  // 新契约：创建者可从当前 Crew Agent 成员中改任 lead；lead_profile_id、crew_epoch 与治理版本一起推进。
  const beforeHandover = database
    .prepare(
      "SELECT lead_profile_id AS lead, crew_epoch AS epoch, governance_revision AS rev FROM chat WHERE id = ?",
    )
    .get(crewId);
  await page.getByTestId("crew-lead-select").selectOption(profileIds[names[1]]);
  await page.getByTestId("crew-lead-submit").click();
  await page.waitForFunction(
    (expected) =>
      [...document.querySelectorAll('[data-testid="chat-member-lead-badge"]')].some((badge) =>
        badge.parentElement?.textContent?.includes(expected),
      ),
    names[1],
    { timeout: 10000 },
  );
  const afterHandover = database
    .prepare(
      "SELECT lead_profile_id AS lead, crew_epoch AS epoch, governance_revision AS rev FROM chat WHERE id = ?",
    )
    .get(crewId);
  record(
    "crew_lead_transferred",
    afterHandover.lead === profileIds[names[1]] &&
      afterHandover.epoch === beforeHandover.epoch + 1 &&
      afterHandover.rev === beforeHandover.rev + 1 &&
      (await page.getByTestId("chat-member-lead-badge").locator("..").textContent()).includes(
        names[1],
      ),
    `Crew lead 改任为 ${names[1]}；epoch ${beforeHandover.epoch}→${afterHandover.epoch}，治理版本 ${beforeHandover.rev}→${afterHandover.rev}`,
  );
  record(
    "crew_owner_unchanged_after_transfer",
    (await page.getByTestId("chat-owner-name").textContent()) === ownerBefore,
  );
  record(
    "crew_lead_has_no_remove_button",
    (await page
      .getByTestId("chat-member-lead-badge")
      .locator("..")
      .getByTestId("chat-member-remove")
      .count()) === 0,
  );
  await page.keyboard.press("Escape");
  await page.getByTestId("crew-governance-dialog").waitFor({ state: "hidden" });
  await page.getByTestId("chat-title-edit").click();
  await page.getByTestId("chat-title-input").fill("   ");
  await page.getByTestId("chat-title-save").click();
  await page.getByTestId("chat-title-dialog").waitFor({ state: "hidden" });
  record(
    "crew_blank_title_restores_default",
    database.prepare("SELECT title FROM chat WHERE id=?").get(crewId).title === null,
  );
  await page.getByTestId("chat-title-edit").click();
  const renamed = `Crew renamed ${stamp}`;
  await page.getByTestId("chat-title-input").fill(renamed);
  await page.getByTestId("chat-title-save").click();
  await page.getByTestId("chat-title-dialog").waitFor({ state: "hidden" });
  await page
    .getByTestId("chat-details-title")
    .filter({ hasText: renamed })
    .waitFor({ timeout: 5000 });
  record(
    "crew_title_edited_from_details_rail",
    (await page.getByTestId("chat-details-title").textContent()).includes(renamed),
  );
  const message = `@${names[0]} @${names[1]} Crew human message ${stamp}`;
  await page.getByTestId("message-input").fill(message);
  await page.getByTestId("message-send").click();
  await page
    .getByTestId("message-body")
    .filter({ hasText: `Crew human message ${stamp}` })
    .waitFor();
  record(
    "crew_message_actual_sender",
    database
      .prepare("SELECT sender_kind FROM message WHERE chat_id=? AND body=?")
      .get(crewId, message)?.sender_kind === "human",
  );
  const runs = database
    .prepare(
      "SELECT i.agent_profile_id,p.name FROM agent_run r JOIN agent_instance i ON i.id=r.instance_id JOIN agent_profile p ON p.id=i.agent_profile_id WHERE r.chat_id=?",
    )
    .all(crewId);
  record(
    "crew_human_message_only_wakes_lead",
    runs.length === 1 && runs[0].name === names[1],
    JSON.stringify(runs),
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .getByTestId("message-body")
    .filter({ hasText: `Crew human message ${stamp}` })
    .waitFor();
  record("crew_message_persisted_after_reload", true);
  record(
    "chat_page_hides_request_id",
    !/req_[0-9a-f]{8,}/.test(await page.getByTestId("chat-pane").textContent()),
  );
  await shot("crew-desktop");
  await page.getByTestId("new-chat").click();
  await page.getByTestId("new-chat-dialog").waitFor();
  await page.getByTestId("dm-member-list").waitFor();
  const dmModeVisible =
    (await page.getByTestId("new-dm").count()) === 1 &&
    (await page.getByTestId("new-crew").count()) === 1 &&
    (await page.getByTestId("dm-start").count()) === 3;
  await page.getByTestId("new-crew").click();
  await page.getByTestId("crew-title-input").waitFor();
  const crewLeadOptions = await page.getByTestId("crew-lead-select").locator("option").count();
  await page.getByTestId("new-dm").click();
  await page.getByTestId("dm-member-list").waitFor();
  record(
    "new_chat_dialog_supports_dm_and_crew",
    dmModeVisible && crewLeadOptions === 3,
    "新建对话提供 DM 与新建 Crew 两种类型，Crew lead 候选来自本 Project Agent 成员",
  );
  await page
    .getByTestId("dm-member-item")
    .filter({ hasText: names[0] })
    .getByTestId("dm-start")
    .click();
  await page.waitForURL((url) => url.pathname.includes("/chats/") && url.pathname !== crewPath);
  dmPath = new URL(page.url()).pathname;
  await waitForRailChat(page, dmPath.split("/").at(-1));
  record(
    "dm_keeps_counterpart_and_activity_only",
    (await page.getByTestId("chat-details-counterpart").count()) === 1 &&
      (await page.getByTestId("chat-details-activity").count()) === 1 &&
      (await page.getByTestId("chat-details-members").count()) === 0 &&
      (await page.getByTestId("chat-details-owner").count()) === 0,
  );
  record(
    "dm_has_no_crew_governance",
    (await page.getByTestId("chat-details-crew").count()) === 0 &&
      (await page.getByTestId("crew-governance-open").count()) === 0 &&
      (await page.getByTestId("crew-lead-select").count()) === 0 &&
      (await page.getByTestId("crew-archive").count()) === 0 &&
      (await page.getByTestId("chat-member-add").count()) === 0,
  );
  await shot("dm-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}${crewPath}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("chat-title").waitFor();
  record(
    "mobile_390_no_horizontal_overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
  );
  await page.getByTestId("toggle-inspector").click();
  await page.getByTestId("chat-inspector").waitFor();
  record(
    "mobile_details_screen_no_overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
  );
  await page.getByTestId("crew-governance-open").click();
  await page.getByTestId("crew-governance-dialog").waitFor();
  record(
    "mobile_governance_dialog_no_overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
  );
  await page.keyboard.press("Escape");
  await page.getByTestId("crew-governance-dialog").waitFor({ state: "hidden" });
  await shot("crew-mobile");
  record("no_console_errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  results.push({ id: "flow_exception", passed: false, detail: String(error) });
  console.error(error);
  await shot("failure").catch(() => {});
} finally {
  writeFileSync(`${EVIDENCE}/results.json`, JSON.stringify({ crewPath, dmPath, results }, null, 2));
  database.close();
  await browser.close();
}
if (results.some((result) => !result.passed)) process.exitCode = 1;
