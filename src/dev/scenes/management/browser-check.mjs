// 管理页场景的浏览器核对：浅暗主题、390 / 1440 宽度、真实交互与错误状态。
// 运行：先起 dev server，再
//   SCENE_URL=http://localhost:3061/__dev/ui/ node src/dev/scenes/management/browser-check.mjs
// 默认指向统一 gallery 宿主（`src/dev/ui/`，按 `?scene=` 选择场景）。
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const BASE = process.env.SCENE_URL ?? "http://localhost:3061/__dev/ui/";
const EVIDENCE = process.env.SCENE_EVIDENCE ?? "/tmp/ui-migrate-management/";
const results = [];

function record(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"} ${name} :: ${detail}`);
}

async function check(name, run) {
  try {
    await run();
  } catch (error) {
    record(name, false, `threw ${error.message}`);
  }
}

mkdirSync(EVIDENCE, { recursive: true });
const browser = await chromium.launch();

async function open({ scene, width = 1440, height = 900, colorScheme = "light" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme,
  });
  const page = await context.newPage();
  if (colorScheme === "dark")
    await page.addInitScript(() => {
      try {
        localStorage.setItem("sprout:theme", "dark");
      } catch {
        /* Storage is optional. */
      }
    });
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  const url = new URL(BASE);
  url.searchParams.set("scene", scene);
  await page.goto(url.toString(), { waitUntil: "networkidle" });
  return { context, page, errors };
}

async function shot(page, name) {
  // 对话框和遮罩有进入动画；截图前等动画结束，避免把半透明中间帧当成最终外观。
  await page.waitForTimeout(240);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: false });
}

const test = (page, id) => page.locator(`[data-testid="${id}"]`);

await check("login_light_desktop", async () => {
  const { context, page, errors } = await open({ scene: "login" });
  await test(page, "auth-title").waitFor();
  await shot(page, "light-1440-login");
  const inputs = await page.locator("form input").count();
  record(
    "login_light_desktop",
    inputs === 2 && errors.length === 0,
    `${inputs} 个输入，${errors.length} 条控制台错误`,
  );
  await context.close();
});

await check("login_validation_error", async () => {
  const { context, page } = await open({ scene: "login", width: 390, height: 844 });
  await page.locator("#email").waitFor();
  await page.locator("#email").fill("lin@example.com");
  await page.locator("#password").fill("SproutMio2026");
  await shot(page, "light-390-login");
  await test(page, "scene-fail").check();
  await test(page, "auth-submit").click();
  await test(page, "auth-error").waitFor({ timeout: 5000 });
  const text = await test(page, "auth-error").innerText();
  await shot(page, "light-390-login-error");
  record(
    "login_validation_error",
    /邮箱或密码不正确/.test(text) && /req_/.test(text),
    "登录失败展示错误与 requestId",
  );
  await context.close();
});

await check("agents_list_and_create", async () => {
  const { context, page, errors } = await open({ scene: "agents" });
  await test(page, "agent-list").waitFor();
  const count = await page.locator('[data-testid="agent-item"]').count();
  await shot(page, "light-1440-agents");
  await test(page, "new-agent-trigger").click();
  await test(page, "agent-name-input").fill("验收助手");
  await test(page, "agent-job-title-input").fill("只做验收");
  await test(page, "agent-persona-input").fill("先给结论，再给证据。");
  await shot(page, "light-1440-agents-create-dialog");
  await test(page, "agent-submit").click();
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="agent-name-input"]'),
    undefined,
    { timeout: 8000 },
  );
  const after = await page.locator('[data-testid="agent-item"]').count();
  record(
    "agents_list_and_create",
    count === 3 && after === 4 && errors.length === 0,
    `列表 ${count} 条，创建后 ${after} 条`,
  );
  await context.close();
});

await check("agent_persona_dirty_and_failure_keeps_input", async () => {
  const { context, page } = await open({ scene: "agent-detail" });
  await test(page, "agent-edit-persona").waitFor();
  const disabledBefore = await test(page, "agent-edit-save").isDisabled();
  await test(page, "agent-edit-persona").fill("新的验收人设");
  const disabledAfter = await test(page, "agent-edit-save").isDisabled();
  await test(page, "scene-fail").check();
  await test(page, "agent-edit-save").click();
  await test(page, "agent-edit-error").waitFor({ timeout: 8000 });
  const kept = await test(page, "agent-edit-persona").inputValue();
  await shot(page, "light-1440-agent-detail-failure");
  await test(page, "scene-fail").uncheck();
  await test(page, "agent-edit-save").click();
  await test(page, "agent-edit-saved").waitFor({ timeout: 8000 });
  const savedText = await test(page, "agent-edit-saved").innerText();
  await shot(page, "light-1440-agent-detail-saved");
  record(
    "agent_persona_dirty_and_failure_keeps_input",
    disabledBefore && !disabledAfter && kept === "新的验收人设" && /下一轮生效/.test(savedText),
    `无改动禁用=${disabledBefore}，改动后可保存=${!disabledAfter}，失败保留输入，成功提示「${savedText}」`,
  );
  await context.close();
});

async function waitForTestKind(page, kind, timeout = 6000) {
  await page.waitForFunction(
    (expected) =>
      document
        .querySelector('[data-testid="agent-edit-model-feedback"]')
        ?.getAttribute("data-kind") === expected,
    kind,
    { timeout },
  );
}

await check("agent_assistant_working_and_chat_models", async () => {
  const { context, page, errors } = await open({ scene: "agent-detail" });
  const workingModel = test(page, "agent-edit-model");
  await workingModel.waitFor();
  const chatModel = test(page, "agent-edit-chat-model");
  await chatModel.waitFor();
  const labels = await page
    .locator('label[for="agent-edit-model"], label[for="agent-edit-chat-model"]')
    .allInnerTexts();
  const workingBox = await workingModel.boundingBox();
  const chatBox = await chatModel.boundingBox();
  const chatPlaceholder = await chatModel.getAttribute("placeholder");
  const chatEffort = test(page, "agent-edit-chat-effort");
  const chatEffortEmpty = (await chatEffort.innerText()).trim();
  const chatEffortDisabled = await chatEffort.isDisabled();

  await workingModel.fill("magpie/auto/hy4-flash");
  await workingModel.press("Enter");
  await test(page, "agent-edit-effort").click();
  await test(page, "agent-edit-effort-popup").waitFor({ state: "visible" });
  await page.locator('[data-testid="agent-edit-effort-option"][data-value="high"]').click();
  await test(page, "agent-edit-effort-popup").waitFor({ state: "hidden" });
  await chatModel.fill("magpie/group/auto-gpt-6-sol");
  await chatModel.press("Enter");
  await chatEffort.click();
  await test(page, "agent-edit-chat-effort-popup").waitFor({ state: "visible" });
  await page.locator('[data-testid="agent-edit-chat-effort-option"][data-value="xhigh"]').click();
  await test(page, "agent-edit-chat-effort-popup").waitFor({ state: "hidden" });
  await test(page, "agent-edit-save").click();
  await test(page, "agent-edit-saved").waitFor({ timeout: 8000 });

  await test(page, "scene-profile-select").selectOption("2");
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="agent-edit-chat-model"]'),
  );
  const workerChatFields = await test(page, "agent-edit-chat-model").count();
  const workerWorkingLabel = await page.locator('label[for="agent-edit-model"]').innerText();

  await test(page, "scene-profile-select").selectOption("0");
  await test(page, "agent-edit-chat-model").waitFor();
  const workingAfter = await workingModel.inputValue();
  const chatAfter = await chatModel.inputValue();
  const workingEffortAfter = (await test(page, "agent-edit-effort").innerText()).trim();
  const chatEffortAfter = (await test(page, "agent-edit-chat-effort").innerText()).trim();
  await shot(page, "light-1440-agent-assistant-sides");

  record(
    "agent_assistant_working_and_chat_models",
    JSON.stringify(labels) === JSON.stringify(["工作侧模型", "对话侧模型"]) &&
      workingBox !== null &&
      chatBox !== null &&
      workingBox.y < chatBox.y &&
      chatPlaceholder === "与工作模型相同" &&
      chatEffortEmpty === "与工作模型相同" &&
      chatEffortDisabled &&
      workerChatFields === 0 &&
      workerWorkingLabel === "工作侧模型" &&
      workingAfter === "magpie/auto/hy4-flash" &&
      chatAfter === "magpie/group/auto-gpt-6-sol" &&
      workingEffortAfter === "high" &&
      chatEffortAfter === "xhigh" &&
      errors.length === 0,
    `小助理工作侧在前=${workingBox?.y < chatBox?.y}，对话侧 placeholder「${chatPlaceholder}」；普通 Agent 无对话侧字段；保存后两侧配置持久化`,
  );
  await context.close();
});

await check("agent_model_dropdown_fuzzy_keyboard_clear_restore", async () => {
  const { context, page, errors } = await open({ scene: "agent-detail" });
  await test(page, "scene-profile-select").selectOption("2");
  const input = test(page, "agent-edit-model");
  await input.waitFor();
  await input.scrollIntoViewIfNeeded();
  const initial = "magpie/auto/deepseek-v4.1-flash";
  const initialValue = await input.inputValue();
  const attrs = await input.evaluate((el) => ({
    role: el.getAttribute("role"),
    autocomplete: el.getAttribute("aria-autocomplete"),
    htmlAutocomplete: el.getAttribute("autocomplete"),
    spellcheck: el.getAttribute("spellcheck"),
  }));

  await input.click();
  const popup = test(page, "agent-edit-model-popup");
  await popup.waitFor({ state: "visible" });
  const optionValues = await test(page, "agent-edit-model-option").evaluateAll((els) =>
    els.map((el) => el.dataset.value ?? ""),
  );
  const listboxCount = await page.locator('[role="listbox"][aria-label="Pi 模型"]').count();
  const initiallySelected = await test(page, "agent-edit-model-option")
    .filter({ hasText: "✓" })
    .evaluateAll((els) => els.map((el) => el.dataset.value));

  await input.fill("gptsol");
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="agent-edit-model-option"]').length === 1,
  );
  const filtered = await test(page, "agent-edit-model-option").getAttribute("data-value");
  const marks = await test(page, "agent-edit-model-option").locator("mark").allInnerTexts();
  await input.fill("zzzz");
  await page.waitForFunction(() =>
    (document.querySelector('[data-testid="agent-edit-model-popup"]')?.textContent ?? "").includes(
      "没有匹配的模型",
    ),
  );
  const noMatch = await test(page, "agent-edit-model-popup").innerText();

  await input.press("Escape");
  await popup.waitFor({ state: "hidden" });
  await input.click();
  await popup.waitFor({ state: "visible" });
  const fullAfterReopen = await test(page, "agent-edit-model-option").count();

  await input.fill("magpie/group/auto-gpt-6-sol");
  await page
    .locator('[data-testid="agent-edit-model-option"][data-value="magpie/group/auto-gpt-6-sol"]')
    .click();
  await popup.waitFor({ state: "hidden" });
  const chosen = await input.inputValue();
  const autoSaved = await test(page, "agent-edit-saved").count();
  const saveEnabledAfterChoose = await test(page, "agent-edit-save").isEnabled();

  await input.click();
  await popup.waitFor({ state: "visible" });
  await input.fill("");
  await input.press("ArrowDown");
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid="agent-edit-model-option"][data-highlighted]')
        .length === 1,
  );
  const firstHighlight = await page
    .locator('[data-testid="agent-edit-model-option"][data-highlighted]')
    .getAttribute("data-value");
  await input.press("ArrowDown");
  const secondHighlight = await page
    .locator('[data-testid="agent-edit-model-option"][data-highlighted]')
    .getAttribute("data-value");
  await input.press("ArrowUp");
  const backHighlight = await page
    .locator('[data-testid="agent-edit-model-option"][data-highlighted]')
    .getAttribute("data-value");
  await input.press("Enter");
  await popup.waitFor({ state: "hidden" });
  const keyboardChosen = await input.inputValue();

  await input.click();
  await popup.waitFor({ state: "visible" });
  await input.fill("magpie/auto/hy4");
  await input.press("Escape");
  await popup.waitFor({ state: "hidden" });
  const escapeValue = await input.inputValue();

  await input.click();
  await popup.waitFor({ state: "visible" });
  await input.fill("magpie/auto/hy4-flash");
  await test(page, "agent-edit-name").click();
  await popup.waitFor({ state: "hidden" });
  const outsideValue = await input.inputValue();
  const effortAfterOutside = (await test(page, "agent-edit-effort").innerText()).trim();

  await input.click();
  await popup.waitFor({ state: "visible" });
  await input.fill("custom/my-model");
  await test(page, "agent-edit-name").click();
  await popup.waitFor({ state: "hidden" });
  const unknownDisabled = await test(page, "agent-edit-effort").isDisabled();
  const unknownHint = await test(page, "agent-edit-effort-hint").innerText();
  const restore = test(page, "agent-edit-model-restore");
  const restoreTitle = await restore.getAttribute("title");
  const restoreText = (await restore.innerText()).trim();
  await restore.click();
  const restored = await input.inputValue();
  const restoreGone = await test(page, "agent-edit-model-restore").count();

  const clear = test(page, "agent-edit-model-clear");
  const clearVisible = await clear.isVisible();
  await clear.click();
  const clearedValue = await input.inputValue();
  const clearGone = await test(page, "agent-edit-model-clear").count();
  const clearedEffortDisabled = await test(page, "agent-edit-effort").isDisabled();
  await shot(page, "light-1440-agent-picker");

  const fullIds = optionValues.every((value) => value.includes("/") && value.length > 3);
  record(
    "agent_model_dropdown_fuzzy_keyboard_clear_restore",
    initialValue === initial &&
      attrs.role === "combobox" &&
      attrs.autocomplete === "list" &&
      attrs.htmlAutocomplete === "off" &&
      attrs.spellcheck === "false" &&
      optionValues.length === 6 &&
      fullIds &&
      listboxCount === 1 &&
      initiallySelected.length === 1 &&
      initiallySelected[0] === initial &&
      filtered === "magpie/group/auto-gpt-6-sol" &&
      marks.length > 0 &&
      noMatch.includes("没有匹配的模型") &&
      fullAfterReopen === 6 &&
      chosen === "magpie/group/auto-gpt-6-sol" &&
      autoSaved === 0 &&
      saveEnabledAfterChoose &&
      firstHighlight === "magpie/auto/deepseek-v4.1-flash" &&
      secondHighlight === "magpie/auto/gpt-6-luna" &&
      backHighlight === "magpie/auto/deepseek-v4.1-flash" &&
      keyboardChosen === "magpie/auto/deepseek-v4.1-flash" &&
      escapeValue === "magpie/auto/hy4" &&
      outsideValue === "magpie/auto/hy4-flash" &&
      effortAfterOutside === "high" &&
      unknownDisabled &&
      unknownHint === "未找到此模型的思考强度。" &&
      restoreTitle === `恢复原值 ${initial}` &&
      restoreText === "恢复原值" &&
      restored === initial &&
      restoreGone === 0 &&
      clearVisible &&
      clearedValue === "" &&
      clearGone === 0 &&
      clearedEffortDisabled &&
      errors.length === 0,
    `选项 ${optionValues.length} 个（${marks.join("")} 高亮），无匹配提示、点击/键盘/Esc/失焦、清空与恢复均符合；errors=${errors.length}`,
  );
  await context.close();
});

await check("agent_effort_options_and_a1_reset", async () => {
  const { context, page, errors } = await open({ scene: "agent-detail" });
  await test(page, "scene-profile-select").selectOption("2");
  const effort = test(page, "agent-edit-effort");
  const model = test(page, "agent-edit-model");
  await effort.waitFor();
  await effort.scrollIntoViewIfNeeded();
  const initialEffort = (await effort.innerText()).trim();

  await effort.click();
  const popup = test(page, "agent-edit-effort-popup");
  await popup.waitFor({ state: "visible" });
  const labels = await test(page, "agent-edit-effort-option").evaluateAll((els) =>
    els.map((el) => el.dataset.value ?? ""),
  );
  const effortListboxes = await page.locator('[role="listbox"][aria-label="思考强度"]').count();
  const selected = await test(page, "agent-edit-effort-option").evaluateAll((els) =>
    els.filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.dataset.value),
  );
  await page.locator('[data-testid="agent-edit-effort-option"][data-value="max"]').click();
  await popup.waitFor({ state: "hidden" });
  const effortAfterMax = (await effort.innerText()).trim();

  await effort.focus();
  await page.keyboard.press("ArrowDown");
  await popup.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await popup.waitFor({ state: "hidden" });
  const effortAfterEscape = (await effort.innerText()).trim();

  await model.click();
  await test(page, "agent-edit-model-popup").waitFor({ state: "visible" });
  await model.fill("hy4");
  await page
    .locator('[data-testid="agent-edit-model-option"][data-value="magpie/auto/hy4-flash"]')
    .click();
  await test(page, "agent-edit-model-popup").waitFor({ state: "hidden" });
  const hy4Effort = (await effort.innerText()).trim();
  const resetHint = await test(page, "agent-edit-effort-hint").innerText();
  const hy4EffortEnabled = await effort.isEnabled();
  const saveAfterReset = await test(page, "agent-edit-save").isEnabled();

  await effort.click();
  await popup.waitFor({ state: "visible" });
  const hy4Options = await test(page, "agent-edit-effort-option").evaluateAll((els) =>
    els.map((el) => el.dataset.value ?? ""),
  );
  await page.locator('[data-testid="agent-edit-effort-option"][data-value="high"]').click();
  await popup.waitFor({ state: "hidden" });
  const hy4High = (await effort.innerText()).trim();
  const hintAfterChoice = await test(page, "agent-edit-effort-hint").count();

  await model.click();
  await test(page, "agent-edit-model-popup").waitFor({ state: "visible" });
  await model.fill("gpt-6-sol");
  await page
    .locator('[data-testid="agent-edit-model-option"][data-value="magpie/group/auto-gpt-6-sol"]')
    .click();
  await test(page, "agent-edit-model-popup").waitFor({ state: "hidden" });
  await effort.click();
  await popup.waitFor({ state: "visible" });
  const solOptions = await test(page, "agent-edit-effort-option").evaluateAll((els) =>
    els.map((el) => el.dataset.value ?? ""),
  );
  const solEffort = (await effort.innerText()).trim();
  await page.locator('[data-testid="agent-edit-effort-option"][data-value="xhigh"]').click();
  await popup.waitFor({ state: "hidden" });
  const solXhigh = (await effort.innerText()).trim();

  await effort.click();
  await popup.waitFor({ state: "visible" });
  await test(page, "agent-edit-name").click();
  await popup.waitFor({ state: "hidden" });
  const outsideClosed = (await effort.getAttribute("aria-expanded")) === "false";
  await shot(page, "light-1440-agent-effort");

  record(
    "agent_effort_options_and_a1_reset",
    initialEffort === "high" &&
      JSON.stringify(labels) === JSON.stringify(["", "low", "high", "max"]) &&
      effortListboxes === 1 &&
      JSON.stringify(selected) === JSON.stringify(["high"]) &&
      effortAfterMax === "max" &&
      effortAfterEscape === "max" &&
      hy4Effort === "使用默认" &&
      resetHint === "此模型不支持 max，已恢复默认。" &&
      hy4EffortEnabled &&
      saveAfterReset &&
      JSON.stringify(hy4Options) === JSON.stringify(["", "high"]) &&
      hy4High === "high" &&
      hintAfterChoice === 0 &&
      solEffort === "high" &&
      JSON.stringify(solOptions) ===
        JSON.stringify(["", "low", "medium", "high", "xhigh", "max"]) &&
      solXhigh === "xhigh" &&
      outsideClosed &&
      errors.length === 0,
    `deepseek 选项 ${labels.join(",")} → max；切 hy4 自动回默认并提示「${resetHint}」；sol 选项 ${solOptions.join(",")}；键盘与外部关闭正常`,
  );
  await context.close();
});

await check("agent_model_test_feedback_timing_and_pending", async () => {
  const { context, page, errors } = await open({ scene: "agent-detail" });
  await test(page, "scene-profile-select").selectOption("2");
  const model = test(page, "agent-edit-model");
  const feedback = test(page, "agent-edit-model-feedback");
  const testButton = test(page, "agent-edit-model-test");
  await model.waitFor();
  await model.scrollIntoViewIfNeeded();

  await test(page, "agent-edit-model-clear").click();
  const disabledOnEmpty = await testButton.isDisabled();

  await model.fill("magpie/auto/hy4-flash");
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="agent-edit-model-test"]')?.disabled,
  );
  await testButton.click();
  const immediate = await feedback.innerText();
  const disabledWhilePending = await testButton.isDisabled();
  await waitForTestKind(page, "running", 1500);
  const running = await feedback.innerText();
  await page.screenshot({ path: `${EVIDENCE}light-1440-agent-test-running.png` });
  await waitForTestKind(page, "success", 3000);
  const success = await feedback.innerText();
  await shot(page, "light-1440-agent-test-success");
  await waitForTestKind(page, "idle", 6500);
  const dismissed = await feedback.innerText();

  await model.fill("magpie/auto/nonexistent-model");
  await waitForTestKind(page, "idle", 1000);
  await testButton.click();
  await waitForTestKind(page, "failure", 3000);
  const failure = await feedback.innerText();
  await shot(page, "light-1440-agent-test-failure");
  await model.fill("magpie/auto/hy4-flash");
  await waitForTestKind(page, "idle", 1000);
  const clearedOnInput = (await feedback.innerText()).trim();

  await test(page, "scene-fail").check();
  await testButton.click();
  await waitForTestKind(page, "failure", 3000);
  const serverFailure = await feedback.innerText();
  await test(page, "scene-fail").uncheck();

  await test(page, "agent-edit-persona").fill("保存期间锁定全部控件");
  await test(page, "agent-edit-save").click();
  const pendingFlags = await page.evaluate(() => {
    const ids = [
      "agent-edit-model",
      "agent-edit-model-clear",
      "agent-edit-model-test",
      "agent-edit-model-restore",
      "agent-edit-effort",
      "agent-edit-save",
    ];
    return Object.fromEntries(
      ids.map((id) => [id, document.querySelector(`[data-testid="${id}"]`)?.disabled ?? null]),
    );
  });
  await test(page, "agent-edit-saved").waitFor({ timeout: 8000 });
  const allPendingDisabled = Object.values(pendingFlags).every((value) => value === true);

  record(
    "agent_model_test_feedback_timing_and_pending",
    disabledOnEmpty &&
      /正在启动测试…/.test(immediate) &&
      disabledWhilePending &&
      /正在测试模型…/.test(running) &&
      /模型可用/.test(success) &&
      dismissed.trim() === "" &&
      /模型测试失败，请重试/.test(failure) &&
      clearedOnInput === "" &&
      /模型测试失败，请重试/.test(serverFailure) &&
      allPendingDisabled &&
      errors.length === 0,
    `空值禁用；启动/运行/成功/自动消失(5s)/失败/修改即清空均通过；保存 pending 锁定=${JSON.stringify(pendingFlags)}`,
  );
  await context.close();
});

await check("agent_model_catalog_failure_and_retry", async () => {
  const { context, page, errors } = await open({ scene: "agent-detail" });
  await test(page, "scene-catalog-fail").check();
  const model = test(page, "agent-edit-model");
  await model.waitFor();
  await model.scrollIntoViewIfNeeded();
  await test(page, "scene-fail").check();
  await model.click();
  const popup = test(page, "agent-edit-model-popup");
  await popup.waitFor({ state: "visible" });
  const unavailableText = await popup.innerText();
  await test(page, "agent-edit-model-retry").click();
  await page.waitForFunction(() =>
    (document.querySelector('[data-testid="agent-edit-model-popup"]')?.textContent ?? "").includes(
      "正在加载模型列表…",
    ),
  );
  const loadingText = await popup.innerText();
  await page.waitForFunction(
    () =>
      (
        document.querySelector('[data-testid="agent-edit-model-popup"]')?.textContent ?? ""
      ).includes("模型列表加载失败"),
    undefined,
    { timeout: 2000 },
  );
  const failedRetryText = await popup.innerText();
  await test(page, "scene-fail").uncheck();
  await model.click();
  await popup.waitFor({ state: "visible" });
  await test(page, "agent-edit-model-retry").click();
  await page.waitForFunction(() =>
    (document.querySelector('[data-testid="agent-edit-model-popup"]')?.textContent ?? "").includes(
      "正在加载模型列表…",
    ),
  );
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="agent-edit-model-option"]').length === 6,
    undefined,
    { timeout: 3000 },
  );
  const readyCount = await test(page, "agent-edit-model-option").count();
  await shot(page, "light-1440-agent-catalog-retry-ready");

  record(
    "agent_model_catalog_failure_and_retry",
    /模型列表暂不可用，可直接输入/.test(unavailableText) &&
      /重试/.test(unavailableText) &&
      /正在加载模型列表…/.test(loadingText) &&
      /模型列表加载失败/.test(failedRetryText) &&
      readyCount === 6 &&
      errors.length === 0,
    `目录不可用 → 加载中 → 失败 → 重试 → ${readyCount} 个模型；errors=${errors.length}`,
  );
  await context.close();
});

await check("agent_model_catalog_unavailable_keeps_manual_entry", async () => {
  const { context, page, errors } = await open({ scene: "agent-detail" });
  await test(page, "scene-catalog-fail").check();
  const model = test(page, "agent-edit-model");
  await model.waitFor();
  await model.scrollIntoViewIfNeeded();
  await model.click();
  const popup = test(page, "agent-edit-model-popup");
  await popup.waitFor({ state: "visible" });
  const unavailableText = await popup.innerText();
  const retryCount = await test(page, "agent-edit-model-retry").count();
  await model.fill("magpie/auto/manual-model");
  const typed = await model.inputValue();
  const testDisabled = await test(page, "agent-edit-model-test").isDisabled();
  await shot(page, "light-1440-agent-catalog-unavailable-manual-model");

  record(
    "agent_model_catalog_unavailable_keeps_manual_entry",
    /模型列表暂不可用，可直接输入/.test(unavailableText) &&
      !/模型列表加载失败/.test(unavailableText) &&
      retryCount === 0 &&
      typed === "magpie/auto/manual-model" &&
      testDisabled &&
      errors.length === 0,
    `模型列表不可用时提示手动输入，无重试按钮，输入保留=${typed === "magpie/auto/manual-model"}，测试按钮禁用=${testDisabled}；errors=${errors.length}`,
  );
  await context.close();
});

await check("agent_picker_visual_matrix", async () => {
  const matrix = [
    ["light", 1440, 1000],
    ["dark", 1440, 1000],
    ["light", 390, 844],
    ["dark", 390, 844],
  ];
  const outcomes = [];
  for (const [colorScheme, width, height] of matrix) {
    const tag = `${colorScheme}-${width}`;
    const { context, page } = await open({
      scene: "agent-detail",
      width,
      height,
      colorScheme,
    });
    await test(page, "scene-profile-select").selectOption("2");
    const model = test(page, "agent-edit-model");
    await model.waitFor();
    await model.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(150);
    const overflowClosed = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    await shot(page, `${tag}-agent-picker-closed`);
    await model.click();
    const modelPopup = test(page, "agent-edit-model-popup");
    await modelPopup.waitFor({ state: "visible" });
    const modelPopupBox = await modelPopup.boundingBox();
    await shot(page, `${tag}-agent-model-open`);
    const overflowModel = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    await model.press("Escape");
    await modelPopup.waitFor({ state: "hidden" });

    const effort = test(page, "agent-edit-effort");
    await effort.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(120);
    await effort.click();
    const effortPopup = test(page, "agent-edit-effort-popup");
    await effortPopup.waitFor({ state: "visible" });
    const effortPopupBox = await effortPopup.boundingBox();
    await shot(page, `${tag}-agent-effort-open`);
    const overflowEffort = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    const dark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
    await effort.press("Escape");
    await effortPopup.waitFor({ state: "hidden" });
    const modelFits =
      modelPopupBox !== null &&
      modelPopupBox.x >= -1 &&
      modelPopupBox.x + modelPopupBox.width <= width + 1 &&
      modelPopupBox.y >= -1 &&
      modelPopupBox.y + modelPopupBox.height <= height + 1;
    const effortFits =
      effortPopupBox !== null &&
      effortPopupBox.x >= -1 &&
      effortPopupBox.x + effortPopupBox.width <= width + 1 &&
      effortPopupBox.y >= -1 &&
      effortPopupBox.y + effortPopupBox.height <= height + 1;
    outcomes.push({
      tag,
      ok:
        overflowClosed <= 1 &&
        overflowModel <= 1 &&
        overflowEffort <= 1 &&
        modelFits &&
        effortFits &&
        dark === (colorScheme === "dark"),
    });
    await context.close();
  }
  record(
    "agent_picker_visual_matrix",
    outcomes.every((item) => item.ok),
    outcomes.map((item) => `${item.tag}:${item.ok ? "ok" : "fail"}`).join("，"),
  );
});

await check("members_add_and_remove", async () => {
  const { context, page, errors } = await open({ scene: "members" });
  await test(page, "member-list").waitFor();
  const before = await page.locator('[data-testid="member-item"]').count();
  await test(page, "add-member-trigger").click();
  await test(page, "add-member-submit").click();
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-testid="member-item"]').length === n + 1,
    before,
    { timeout: 8000 },
  );
  const feedback = await test(page, "members-feedback").innerText();
  await shot(page, "light-1440-members");
  await page.locator('[data-testid="member-remove"]').first().click();
  await test(page, "confirm-member-mutation").waitFor();
  await shot(page, "light-1440-members-remove-dialog");
  await test(page, "confirm-member-mutation").click();
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-testid="member-item"]').length === n,
    before,
    { timeout: 8000 },
  );
  record(
    "members_add_and_remove",
    /已添加/.test(feedback) && errors.length === 0,
    `成员 ${before} → ${before + 1} → ${before}，提示「${feedback}」`,
  );
  await context.close();
});

await check("members_failure_keeps_member", async () => {
  const { context, page } = await open({ scene: "members", width: 390, height: 844 });
  await test(page, "member-list").waitFor();
  await shot(page, "light-390-members");
  const before = await page.locator('[data-testid="member-item"]').count();
  await test(page, "scene-fail").check();
  await page.locator('[data-testid="member-remove"]').first().click();
  await test(page, "confirm-member-mutation").click();
  await test(page, "members-error").first().waitFor({ timeout: 8000 });
  const after = await page.locator('[data-testid="member-item"]').count();
  await shot(page, "light-390-members-remove-error");
  record(
    "members_failure_keeps_member",
    before === after,
    `移除失败后成员仍为 ${after} 条，错误按 code + requestId 呈现`,
  );
  await context.close();
});

await check("members_without_profiles_still_removable", async () => {
  const { context, page } = await open({ scene: "members" });
  await test(page, "member-list").waitFor();
  await test(page, "scene-profiles-missing").check();
  // 没有可添加的 profile 时不显示添加入口，而不是显示一个禁用按钮。
  const triggerCount = await page.locator('[data-testid="add-member-trigger"]').count();
  await page.locator('[data-testid="member-remove"]').first().click();
  await test(page, "confirm-member-mutation").waitFor();
  const dialogText = await page.locator('[data-slot="dialog-content"]').innerText();
  await shot(page, "light-1440-members-without-profiles");
  await test(page, "cancel-member-mutation").click();
  record(
    "members_without_profiles_still_removable",
    /agp_/.test(dialogText) && triggerCount === 0,
    `profile 查询失败时移除仍有确认对象（回退显示 profile ID），添加入口隐藏`,
  );
  await context.close();
});

await check("members_remove_error_renders_once", async () => {
  const { context, page } = await open({ scene: "members" });
  await test(page, "member-list").waitFor();
  await test(page, "scene-fail").check();
  await page.locator('[data-testid="member-remove"]').first().click();
  await test(page, "confirm-member-mutation").click();
  await test(page, "members-error").first().waitFor({ timeout: 8000 });
  const count = await page.locator('[data-testid="members-error"]').count();
  record(
    "members_remove_error_renders_once",
    count === 1,
    `移除失败时 members-error 节点数=${count}（只在确认框内）`,
  );
  await test(page, "cancel-member-mutation").click();
  await context.close();
});

await check("settings_facts_and_sections", async () => {
  const { context, page, errors } = await open({ scene: "settings" });
  await test(page, "project-settings-id").waitFor();
  const id = await test(page, "project-settings-id").innerText();
  const createdAt = await test(page, "project-settings-created-at").innerText();
  const requestId = await test(page, "project-settings-request-id").innerText();
  const iso = await page
    .locator('[data-testid="project-settings-created-at"] time')
    .getAttribute("dateTime");
  await shot(page, "light-1440-settings");
  await test(page, "settings-info-hub").click();
  await test(page, "info-hub-project-agents").waitFor();
  await test(page, "info-hub-leases-notice").waitFor();
  await shot(page, "light-1440-settings-info-hub");
  record(
    "settings_facts_and_sections",
    id.startsWith("prj_") &&
      iso?.endsWith("Z") === true &&
      requestId.startsWith("req_") &&
      errors.length === 0,
    `ID=${id}，创建时间文本「${createdAt}」保留 ISO ${iso}，requestId=${requestId}`,
  );
  await context.close();
});

await check("settings_save_disabled_until_dirty", async () => {
  const { context, page } = await open({ scene: "settings" });
  await test(page, "project-edit-name").waitFor();
  const beforeDisabled = await test(page, "project-edit-save").isDisabled();
  await test(page, "project-edit-name").fill("Sprout 重构 2");
  const afterDisabled = await test(page, "project-edit-save").isDisabled();
  await test(page, "project-edit-save").click();
  await test(page, "project-edit-saved").waitFor({ timeout: 8000 });
  record(
    "settings_save_disabled_until_dirty",
    beforeDisabled && !afterDisabled,
    `无改动禁用=${beforeDisabled}，改动后可保存=${!afterDisabled}`,
  );
  await context.close();
});

await check("settings_dark_wide", async () => {
  const { context, page } = await open({
    scene: "settings",
    width: 1440,
    height: 900,
    colorScheme: "dark",
  });
  await test(page, "project-settings-id").waitFor();
  const dark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  await shot(page, "dark-1440-settings");
  record("settings_dark_wide", dark, `暗色类=${dark}`);
  await context.close();
});

await check("agents_dark_mobile", async () => {
  const { context, page } = await open({
    scene: "agents",
    width: 390,
    height: 844,
    colorScheme: "dark",
  });
  await test(page, "agent-list").waitFor();
  const dark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  await shot(page, "dark-390-agents");
  record("agents_dark_mobile", dark && overflow <= 1, `暗色=${dark}，横向溢出=${overflow}px`);
  await context.close();
});

await check("login_dark_mobile", async () => {
  const { context, page } = await open({
    scene: "login",
    width: 390,
    height: 844,
    colorScheme: "dark",
  });
  await test(page, "auth-title").waitFor();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  await shot(page, "dark-390-login");
  record("login_dark_mobile", overflow <= 1, `横向溢出=${overflow}px`);
  await context.close();
});

await browser.close();
const failed = results.filter((item) => !item.passed);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
