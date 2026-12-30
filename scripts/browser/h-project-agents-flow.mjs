// 真实 Chromium 走完 P2 的 Project 配置、Agent profile 与成员管理，每步打印 PASS/FAIL。
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";
import { ensureAdminSession, resolveAuthCredentials } from "./auth-flow.mjs";
import {
  createProject,
  currentProjectName,
  navigate,
  readProjectFacts,
  waitForChats,
} from "./ui-navigation.mjs";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const EVIDENCE = process.env.SPROUT_UI_EVIDENCE_DIR
  ? `${process.env.SPROUT_UI_EVIDENCE_DIR.replace(/\/+$/, "")}/`
  : new URL("../../.verify/h-project-agents/evidence/", import.meta.url).pathname;

const results = [];
const consoleErrors = [];

function record(name, passed, detail) {
  results.push({ name, passed });
  console.log(`${passed ? "PASS" : "FAIL"} ${name} :: ${detail}`);
}

async function check(name, fn) {
  if (
    results.some(
      (result) =>
        !result.passed &&
        [
          "admin_session_ready",
          "admin_session_creates_project",
          "create_project_switches_to_new_chats",
        ].includes(result.name),
    )
  ) {
    console.log(`SKIP ${name}: setup failed`);
    return;
  }
  try {
    await fn();
  } catch (error) {
    record(name, false, `threw ${error.message}`);
  }
}

async function shot(page, name) {
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true });
}

mkdirSync(EVIDENCE, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();

page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("pageerror", (error) => consoleErrors.push(String(error)));
page.on("dialog", (dialog) => dialog.accept());

const stamp = Date.now();
const email = `h-project-agents-${stamp}@example.test`;
const password = "test-pass-h-project-agents";
const projectName = `P2-H 验收 ${stamp}`;
const agentName = `P2-H Agent ${stamp}`;
const initialPersona = "初始人设：谨慎的验收员";
const updatedPersona = "新人设：编辑后的验收员";
const gitRemote = "https://example.test/acme/repo.git";
const defaultBranch = "develop";
const pathOf = () => new URL(page.url()).pathname;
let project = {};
let providerUiReady = false;

const auth = resolveAuthCredentials({ email, password, name: "P2-H 验收" });

await check("admin_session_creates_project", async () => {
  await ensureAdminSession(page, { ...auth, base: BASE });
  await waitForChats(page);
  project = await createProject(page, {
    name: projectName,
    description: "P2 Project 配置与 Agent 成员验收",
  });
  record(
    "admin_session_creates_project",
    pathOf() === `${project.path}/chats`,
    `管理员会话创建 ${projectName}，落到 ${pathOf()}`,
  );
});

await check("project_root_enters_chats", async () => {
  await navigate(page, project.path);
  const landed = await waitForChats(page);
  const selected = await currentProjectName(page);
  await shot(page, "p2-h-project-chats");
  record(
    "project_root_enters_chats",
    landed.id === project.id && selected === projectName,
    `Project 根落到 ${pathOf()}，选择器为 ${JSON.stringify(selected)}`,
  );
});

const projectPath = project.path;

await check("settings_save_and_reload_persist", async () => {
  await page.click('[data-testid="tab-settings"]');
  await page.waitForSelector('[data-testid="config-project-source"]', { timeout: 20000 });
  await page.fill('[data-testid="config-project-source"]', gitRemote);
  await page.fill('[data-testid="config-default-branch"]', defaultBranch);
  await page.click('[data-testid="config-save"]');
  await page.waitForSelector('[data-testid="config-saved"]', { timeout: 20000 });
  await shot(page, "p2-h-project-settings");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="config-project-source"]', { timeout: 20000 });
  const values = await page.evaluate(() => ({
    gitRemote: document.querySelector('[data-testid="config-project-source"]')?.value,
    branch: document.querySelector('[data-testid="config-default-branch"]')?.value,
    path: location.pathname,
  }));
  await shot(page, "p2-h-project-settings-reload");
  record(
    "settings_save_and_reload_persist",
    values.gitRemote === gitRemote &&
      values.branch === defaultBranch &&
      values.path === `${projectPath}/settings`,
    `刷新后 ${JSON.stringify(values)}`,
  );
});

await check("create_agent_profile_appears_in_list", async () => {
  await page.click('[data-testid="nav-agents"]');
  await page.waitForURL((url) => url.pathname === "/agents", { timeout: 20000 });
  await page.click('[data-testid="new-agent-trigger"]');
  await page.fill('[data-testid="agent-name-input"]', agentName);
  await page.fill('[data-testid="agent-persona-input"]', initialPersona);
  await page.click('[data-testid="agent-submit"]');
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="agent-item-name"]')].some(
        (node) => node.textContent === name,
      ),
    agentName,
    { timeout: 20000 },
  );
  const names = await page.$$eval('[data-testid="agent-item-name"]', (nodes) =>
    nodes.map((node) => node.textContent),
  );
  await shot(page, "p2-h-agents-list");
  record(
    "create_agent_profile_appears_in_list",
    names.includes(agentName),
    `列表包含 ${JSON.stringify(names)}`,
  );
});

let agentPath = "";
let agentId = "";

await check("agents_page_shows_provider_section", async () => {
  await page.goto(`${BASE}/agents`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-providers-section"]', { timeout: 20000 });
  await page.waitForFunction(
    () => {
      const section = document.querySelector('[data-testid="agent-providers-section"]');
      return (
        Boolean(section) &&
        !section.querySelector('[data-testid="agent-providers-load-error"]') &&
        !section.textContent?.includes("正在读取当前账号")
      );
    },
    undefined,
    { timeout: 20000 },
  );
  const providerSection = await page.evaluate(() => {
    const section = document.querySelector('[data-testid="agent-providers-section"]');
    return {
      heading: section?.querySelector("h2")?.textContent ?? "",
      ready: Boolean(section?.querySelector('[data-testid="agent-providers-providers"]')),
      loadError: Boolean(section?.querySelector('[data-testid="agent-providers-load-error"]')),
      text: section?.textContent ?? "",
    };
  });
  providerUiReady = providerSection.ready;
  await shot(page, "p2-h-agents-providers");
  record(
    "agents_page_shows_provider_section",
    providerSection.heading === "模型供应商" &&
      !providerSection.loadError &&
      (providerSection.ready || providerSection.text.includes("当前宿主无法加载")),
    `Agents 页面模型供应商区块：${JSON.stringify(providerSection.heading)}，ready=${providerSection.ready}`,
  );
});

await check("custom_provider_model_edit_keeps_row_visible", async () => {
  if (!providerUiReady) {
    record(
      "custom_provider_model_edit_keeps_row_visible",
      true,
      "当前宿主无法加载模型供应商，跳过该 UI 回归（后端思考档位测试仍运行）",
    );
    return;
  }
  await page.goto(`${BASE}/agents`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-providers-section"]', { timeout: 20000 });
  await page.waitForFunction(
    () => {
      const section = document.querySelector('[data-testid="agent-providers-section"]');
      return Boolean(section?.querySelector('[data-testid="agent-providers-providers"]'));
    },
    undefined,
    { timeout: 20000 },
  );
  await page.click('[data-testid="agent-providers-add-provider"]');
  await page.click('[data-testid="agent-providers-add-custom"]');
  await page.waitForSelector('[data-testid="pi-custom-provider-dialog"]', { timeout: 20000 });
  await page.fill('[data-testid="pi-custom-provider-id-input"]', "filter-edit-provider");
  await page.fill('[data-testid="pi-custom-provider-name-input"]', "Filter Edit Provider");
  await page.fill('[data-testid="pi-custom-provider-url-input"]', "http://example.test/v1");
  await page.fill('[data-testid="pi-custom-provider-key-input"]', "sk-test-value");
  await page.click('[data-testid="pi-custom-model-add"]');
  const modelIdInput = page.locator('[data-testid="pi-custom-model-id-0"]');
  await modelIdInput.pressSequentially("alpha-model", { delay: 5 });
  await page.click('[data-testid="pi-custom-model-done"]');
  await page.click('[data-testid="pi-custom-model-adjust"]');
  await page.fill('[data-testid="pi-custom-model-search"]', "alpha-model");
  await page.click('[data-testid="pi-custom-model-edit-0"]');
  const editInput = page.locator('[data-testid="pi-custom-model-id-0"]');
  await editInput.click();
  await page.keyboard.press("Control+A");
  await editInput.pressSequentially("beta-model", { delay: 10 });
  const editedId = await editInput.inputValue();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  record(
    "custom_provider_model_edit_keeps_row_visible",
    editedId === "beta-model",
    `筛选后编辑模型 ID 保持可见并可输入 ${JSON.stringify(editedId)}`,
  );
});

await check("custom_provider_thinking_levels_roundtrip", async () => {
  if (!providerUiReady) {
    record(
      "custom_provider_thinking_levels_roundtrip",
      true,
      "当前宿主无法加载模型供应商，跳过该 UI 回归（后端思考档位测试仍运行）",
    );
    return;
  }
  await page.goto(`${BASE}/agents`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-providers-section"]', { timeout: 20000 });
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-testid="agent-providers-providers"]')),
    undefined,
    { timeout: 20000 },
  );
  await page.click('[data-testid="agent-providers-add-provider"]');
  await page.click('[data-testid="agent-providers-add-custom"]');
  await page.waitForSelector('[data-testid="pi-custom-provider-dialog"]', { timeout: 20000 });
  await page.fill('[data-testid="pi-custom-provider-id-input"]', "thinking-provider");
  await page.fill('[data-testid="pi-custom-provider-name-input"]', "Thinking Provider");
  await page.fill('[data-testid="pi-custom-provider-url-input"]', "http://example.test/v1");
  await page.fill('[data-testid="pi-custom-provider-key-input"]', "sk-test-value");
  await page.click('[data-testid="pi-custom-model-add"]');
  await page
    .locator('[data-testid="pi-custom-model-id-0"]')
    .pressSequentially("reasoning-model", { delay: 5 });
  await page.check('[data-testid="pi-custom-model-reasoning-0"]');
  await page
    .locator('[data-testid="pi-custom-model-thinking-levels-0"]')
    .pressSequentially("off, low, high", { delay: 5 });
  await page.click('[data-testid="pi-custom-model-done"]');
  await page.click('[data-testid="pi-custom-provider-save"]');
  await page.waitForSelector('[data-testid="pi-custom-provider-card-thinking-provider"]', {
    timeout: 20000,
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="pi-custom-provider-card-thinking-provider"]', {
    timeout: 20000,
  });
  await page.click('[data-testid="pi-custom-provider-edit-thinking-provider"]');
  await page.waitForSelector('[data-testid="pi-custom-provider-dialog"]', { timeout: 20000 });
  await page.click('[data-testid="pi-custom-model-adjust"]');
  await page.click('[data-testid="pi-custom-model-edit-0"]');
  const reasoning = await page.isChecked('[data-testid="pi-custom-model-reasoning-0"]');
  const levels = await page.inputValue('[data-testid="pi-custom-model-thinking-levels-0"]');
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await shot(page, "p2-h-provider-thinking-levels");
  record(
    "custom_provider_thinking_levels_roundtrip",
    reasoning && levels === "off, low, high",
    `自定义模型思考档位保存并刷新后仍为 ${JSON.stringify(levels)}，reasoning=${reasoning}`,
  );
});

await check("edit_persona_persists_with_same_id", async () => {
  await page.click(`[data-testid="agent-item-name"] >> text=${agentName}`);
  await page.waitForSelector('[data-testid="agent-detail-name"]', { timeout: 20000 });
  agentPath = pathOf();
  agentId = (await page.textContent('[data-testid="agent-detail-id"]')) ?? "";
  const note = await page.textContent('[data-testid="agent-edit-note"]');
  await page.fill('[data-testid="agent-edit-persona"]', updatedPersona);
  await page.click('[data-testid="agent-edit-save"]');
  await page.waitForSelector('[data-testid="agent-edit-saved"]', { timeout: 20000 });
  const afterSave = await page.evaluate(() => ({
    id: document.querySelector('[data-testid="agent-detail-id"]')?.textContent,
    path: location.pathname,
  }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-persona"]', { timeout: 20000 });
  const afterReload = await page.evaluate(() => ({
    persona: document.querySelector('[data-testid="agent-edit-persona"]')?.value,
    id: document.querySelector('[data-testid="agent-detail-id"]')?.textContent,
    path: location.pathname,
  }));
  await shot(page, "p2-h-agent-detail");
  record(
    "edit_persona_persists_with_same_id",
    /下一轮运行生效/.test(note ?? "") &&
      afterSave.id === agentId &&
      afterSave.path === agentPath &&
      afterReload.persona === updatedPersona &&
      afterReload.id === agentId &&
      afterReload.path === agentPath &&
      /^agp_[0-9a-f]{8,16}$/.test(agentId),
    `id ${agentId} 未变，URL ${afterReload.path}，人设 ${JSON.stringify(afterReload.persona)}`,
  );
});

await check("add_and_remove_member_roundtrip", async () => {
  const removableName = `P2-H Member ${stamp}`;
  await page.goto(`${BASE}/agents`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("new-agent-trigger").click();
  await page.getByTestId("agent-name-input").fill(removableName);
  await page.getByTestId("agent-persona-input").fill("非 lead 成员移除验收");
  await page.getByTestId("agent-submit").click();
  await page.getByTestId("agent-item-name").filter({ hasText: removableName }).waitFor();
  await page.goto(`${BASE}${projectPath}/members`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="add-member-trigger"]', { timeout: 20000 });
  await page.click('[data-testid="add-member-trigger"]');
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="add-member-select"] option')].some(
        (option) => option.textContent === name,
      ),
    agentName,
    { timeout: 20000 },
  );
  await page.selectOption('[data-testid="add-member-select"]', { label: agentName });
  await page.click('[data-testid="add-member-submit"]');
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="member-item-name"]')].some(
        (node) => node.textContent === name,
      ),
    agentName,
    { timeout: 20000 },
  );
  await shot(page, "p2-h-project-members");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="member-item-name"]')].some(
        (node) => node.textContent === name,
      ),
    agentName,
    { timeout: 20000 },
  );
  const afterReload = await page.evaluate(
    (name) =>
      [...document.querySelectorAll('[data-testid="member-item-name"]')].some(
        (node) => node.textContent === name,
      ),
    agentName,
  );
  // 项目负责人固定为小助理：不可移除、显示固定身份；普通 worker 可移除，不受负责人阻塞。
  const assistantRow = page.locator('[data-testid="member-item"]', {
    has: page.locator('[data-testid="member-item-name"]', { hasText: /^Lulu/ }),
  });
  await assistantRow.waitFor();
  const assistantText = await assistantRow.innerText();
  const assistantRemovable = (await assistantRow.getByTestId("member-remove").count()) > 0;
  if (!assistantText.includes("小助理 · 项目负责人") || assistantRemovable) {
    throw new Error("小助理成员必须显示固定身份且不可移除");
  }
  const workerRow = page.locator(`[data-testid="member-item"][data-agent-profile-id="${agentId}"]`);
  await workerRow.getByTestId("member-remove").click();
  await page.getByTestId("confirm-member-mutation").click();
  const removedFeedbackLocator = page.getByTestId("members-feedback");
  await removedFeedbackLocator.waitFor();
  if (!(await removedFeedbackLocator.innerText()).includes("Agent 已从 Project 移除")) {
    throw new Error("普通 worker 移除应直接成功，不再被负责人阻塞");
  }
  await workerRow.waitFor({ state: "detached" });
  if ((await assistantRow.count()) !== 1) throw new Error("移除 worker 不能影响小助理成员");
  await shot(page, "p2-h-project-members-after-worker-removal");

  await page.getByTestId("add-member-trigger").click();
  await page.getByTestId("add-member-select").selectOption({ label: removableName });
  await page.getByTestId("add-member-submit").click();
  const removableRow = page.getByTestId("member-item").filter({ hasText: removableName });
  await removableRow.waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  await removableRow.waitFor();
  await removableRow.getByTestId("member-remove").click();
  await page.getByTestId("cancel-member-mutation").click();
  const afterCancel = await removableRow.isVisible();
  await removableRow.getByTestId("member-remove").click();
  await page.getByTestId("confirm-member-mutation").click();
  await removableRow.waitFor({ state: "hidden" });
  await shot(page, "p2-h-project-members-empty");
  record(
    "add_and_remove_member_roundtrip",
    afterReload &&
      afterCancel &&
      (await assistantRow.count()) === 1 &&
      pathOf() === `${projectPath}/members`,
    `小助理固定不可移除；普通 worker ${removableName} 加入刷新后保留、取消后保留、确认后消失`,
  );
});

await check("deep_link_settings_renders", async () => {
  await page.goto(`${BASE}${projectPath}/settings`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="config-project-source"]', { timeout: 20000 });
  const remote = await page.inputValue('[data-testid="config-project-source"]');
  const facts = await readProjectFacts(page);
  await shot(page, "p2-h-deep-settings");
  record(
    "deep_link_settings_renders",
    remote === gitRemote &&
      (facts.id ?? "").includes(project.id) &&
      pathOf() === `${projectPath}/settings`,
    `深链直达配置页，git remote ${JSON.stringify(remote)}，Project 事实 ${JSON.stringify(facts)}`,
  );
});

await check("deep_link_agent_renders", async () => {
  await page.goto(`${BASE}/agents/${agentId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-persona"]', { timeout: 20000 });
  const persona = await page.inputValue('[data-testid="agent-edit-persona"]');
  await shot(page, "p2-h-deep-agent");
  record(
    "deep_link_agent_renders",
    persona === updatedPersona && pathOf() === `/agents/${agentId}`,
    `深链直达 profile ${agentId}`,
  );
});

await check("project_settings_has_no_models_tab", async () => {
  await page.goto(`${BASE}${projectPath}/settings`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="config-project-source"]', { timeout: 20000 });
  const settingsNav = await page.evaluate(() => ({
    modelTab: Boolean(document.querySelector('[data-testid="tab-models"]')),
    piModelLinks: [...document.querySelectorAll('nav[aria-label="Project 设置分类"] a')]
      .map((node) => node.textContent?.trim() ?? "")
      .filter((label) => label.includes("Pi 模型")),
  }));
  record(
    "project_settings_has_no_models_tab",
    !settingsNav.modelTab && settingsNav.piModelLinks.length === 0,
    `Project 设置分类不再包含 Pi 模型：${JSON.stringify(settingsNav)}`,
  );
});

await check("agent_model_edit_without_project_context", async () => {
  await page.goto(`${BASE}/agents/${agentId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-model"]', { timeout: 20000 });
  await page.click('[data-testid="agent-edit-model"]');
  await page
    .locator('[data-testid="agent-edit-model"]')
    .pressSequentially("browser-fixture/plain", { delay: 5 });
  await page.click('[data-testid="agent-edit-save"]');
  await page.waitForSelector('[data-testid="agent-edit-saved"]', { timeout: 20000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-model"]', { timeout: 20000 });
  const model = await page.inputValue('[data-testid="agent-edit-model"]');
  await shot(page, "p2-h-agent-model-edit");
  record(
    "agent_model_edit_without_project_context",
    model === "browser-fixture/plain" && pathOf() === `/agents/${agentId}`,
    `无 Project 上下文编辑模型并刷新后保持 ${JSON.stringify(model)}`,
  );
});

await check("agent_model_effort_options_from_custom_thinking_levels", async () => {
  if (!providerUiReady) {
    record(
      "agent_model_effort_options_from_custom_thinking_levels",
      true,
      "当前宿主无法加载模型供应商，跳过该 UI 回归（后端思考档位测试仍运行）",
    );
    return;
  }
  await page.goto(`${BASE}/agents/${agentId}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-model"]', { timeout: 20000 });
  await page.fill('[data-testid="agent-edit-model"]', "thinking-provider/reasoning-model");
  const effortTrigger = page.locator('[data-testid="agent-edit-effort"]');
  await page.waitForFunction(
    () => {
      const trigger = document.querySelector('[data-testid="agent-edit-effort"]');
      return Boolean(trigger) && !trigger.disabled;
    },
    undefined,
    { timeout: 20000 },
  );
  await effortTrigger.click();
  await page.waitForSelector('[data-testid="agent-edit-effort-option"]', {
    timeout: 20000,
  });
  const options = await page.$$eval('[data-testid="agent-edit-effort-option"]', (nodes) =>
    nodes.map((node) => node.getAttribute("data-value")),
  );
  const expected = ["", "off", "low", "high"];
  if (JSON.stringify(options) !== JSON.stringify(expected)) {
    throw new Error(`思考强度选项不符: ${JSON.stringify(options)}`);
  }
  await page.click('[data-testid="agent-edit-effort-option"][data-value="high"]');
  await page.click('[data-testid="agent-edit-save"]');
  await page.waitForSelector('[data-testid="agent-edit-saved"]', { timeout: 20000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-effort"]', { timeout: 20000 });
  const model = await page.inputValue('[data-testid="agent-edit-model"]');
  const effort = await effortTrigger.innerText();
  await shot(page, "p2-h-agent-thinking-levels");
  record(
    "agent_model_effort_options_from_custom_thinking_levels",
    model === "thinking-provider/reasoning-model" && effort.trim() === "high",
    `自定义 Provider 思考档位驱动 Agent 选项 ${JSON.stringify(options)}，刷新后 effort=${JSON.stringify(effort.trim())}`,
  );
});

await check("back_forward_keep_target_and_project_context", async () => {
  await page.goBack({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="config-project-source"]', { timeout: 20000 });
  const backPath = pathOf();
  await page.goForward({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-edit-persona"]', { timeout: 20000 });
  await navigate(page, `${projectPath}/chats`);
  await page.waitForSelector('[data-testid="chats-title"]', { timeout: 20000 });
  await page.click('[data-testid="tab-agents"]');
  await page.waitForSelector('[data-testid="member-list"], [data-testid="members-empty"]', {
    timeout: 20000,
  });
  const membersPath = pathOf();
  await page.goBack({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="chats-title"]', { timeout: 20000 });
  const chatsPath = pathOf();
  await page.goForward({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="member-list"], [data-testid="members-empty"]', {
    timeout: 20000,
  });
  record(
    "back_forward_keep_target_and_project_context",
    backPath === `${projectPath}/settings` &&
      membersPath === `${projectPath}/members` &&
      chatsPath === `${projectPath}/chats` &&
      pathOf() === `${projectPath}/members`,
    `后退到 ${backPath}，前进与项目内前进后退经 ${chatsPath} 回到 ${pathOf()}`,
  );
});

await check("agent_model_input_after_profile_navigation", async () => {
  await page.goto(`${BASE}/agents`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="agent-item-name"]', { timeout: 20000 });
  await page.click(`[data-testid="agent-item-name"] >> text=${agentName}`);
  await page.waitForSelector('[data-testid="agent-edit-model"]', { timeout: 20000 });
  if (await page.locator('[data-testid="agent-edit-model-clear"]').count()) {
    await page.click('[data-testid="agent-edit-model-clear"]');
  }
  await page.click('[data-testid="agent-edit-model"]');
  await page.locator('[data-testid="agent-edit-model"]').pressSequentially("agent-a-model", {
    delay: 10,
  });
  const valueA = await page.inputValue('[data-testid="agent-edit-model"]');
  await page.click('[data-testid="agent-detail-back-to-agents"]');
  await page.waitForURL((url) => url.pathname === "/agents", { timeout: 20000 });
  await page.getByTestId("agent-item-name").filter({ hasText: "Lulu" }).first().click();
  await page.waitForSelector('[data-testid="agent-edit-model"]', { timeout: 20000 });
  await page.click('[data-testid="agent-edit-model"]');
  await page.locator('[data-testid="agent-edit-model"]').pressSequentially("agent-b-model", {
    delay: 10,
  });
  const valueB = await page.inputValue('[data-testid="agent-edit-model"]');
  record(
    "agent_model_input_after_profile_navigation",
    valueA === "agent-a-model" && valueB === "agent-b-model",
    `A 输入 ${JSON.stringify(valueA)}，返回后进入 B 再输入 ${JSON.stringify(valueB)}`,
  );
});

await check("missing_project_settings_shows_not_found", async () => {
  await page.goto(`${BASE}/projects/prj_00000000/settings`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector('[data-testid="project-error"]', { timeout: 20000 });
  const meta = await page.textContent('[data-testid="project-error-meta"]');
  await shot(page, "p2-h-settings-not-found");
  record(
    "missing_project_settings_shows_not_found",
    /not_found/.test(meta ?? "") && /req_[0-9a-f]{8,16}/.test(meta ?? ""),
    `不存在的 projectId 子页显示 ${JSON.stringify(meta)}`,
  );
});

await check("missing_agent_profile_shows_not_found", async () => {
  await page.goto(`${BASE}/agents/agp_00000000`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForSelector('[data-testid="agent-error"]', { timeout: 20000 });
  const meta = await page.textContent('[data-testid="agent-error-meta"]');
  await shot(page, "p2-h-agent-not-found");
  record(
    "missing_agent_profile_shows_not_found",
    /not_found/.test(meta ?? "") && /req_[0-9a-f]{8,16}/.test(meta ?? ""),
    `不存在的 profileId 显示 ${JSON.stringify(meta)}`,
  );
});

record(
  "no_console_errors",
  consoleErrors.length === 0,
  consoleErrors.length === 0 ? "无 console.error 与未捕获异常" : consoleErrors.join(" | "),
);

await browser.close();

const failed = results.filter((result) => !result.passed);
console.log(`browser checks: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
