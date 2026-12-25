import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";

const base = process.env.BASE_URL ?? "http://localhost:3154";
const directory = resolve(process.env.UI_LAYOUT_DIRECTORY ?? ".verify/ui-layout");
const evidence = resolve(process.env.SPROUT_UI_EVIDENCE_DIR ?? ".verify/r-ui-layout/evidence");
mkdirSync(directory, { recursive: true });
mkdirSync(evidence, { recursive: true });
const results = [];
const errors = [];
const navigationFailures = [];
const requireStart = createRequire(import.meta.resolve("@tanstack/react-start"));
const { fromCrossJSON, toJSONAsync } = requireStart("seroval");
function files(path) {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(path, entry.name)) : [join(path, entry.name)],
  );
}
const serverCode = files(resolve(".output/server"))
  .filter((file) => file.endsWith(".mjs"))
  .map((file) => readFileSync(file, "utf8"))
  .join("\n");
function functionPath(name) {
  const match = serverCode.match(new RegExp(`id:\\s*"([a-f0-9]+)",\\s*name:\\s*"${name}"`));
  assert(match, `built server function ${name}`);
  return `/_serverFn/${match[1]}`;
}
async function call(context, name, data) {
  const method = data === undefined ? "GET" : "POST";
  const response = await context.request.fetch(base + functionPath(name), {
    method,
    headers: {
      Origin: base,
      "content-type": "application/json",
      "x-tsr-serverfn": "true",
      accept: "application/json",
    },
    ...(data === undefined ? {} : { data: JSON.stringify(await toJSONAsync({ data })) }),
  });
  assert.equal(response.status(), 200);
  const payload = fromCrossJSON(JSON.parse(await response.text()), { refs: new Map() }).result;
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(payload.requestId, response.headers()["x-sprout-request-id"]);
  return payload.data;
}
async function check(name, action) {
  try {
    const detail = await action();
    results.push({ name, passed: true, detail });
    console.log(`PASS ${name} ${JSON.stringify(detail ?? {})}`);
  } catch (error) {
    results.push({ name, passed: false, error: error.stack ?? String(error) });
    console.log(`FAIL ${name} ${error.stack ?? error}`);
  }
  writeFileSync(join(directory, "browser.json"), JSON.stringify(results, null, 2) + "\n");
}
const browser = await chromium.launch();
let traceContext;
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  traceContext = context;
  await context.tracing.start({ snapshots: true, screenshots: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("requestfailed", (request) => {
    navigationFailures.push({ url: request.url(), failure: request.failure() });
  });
  page.on("response", (response) => {
    if (response.status() >= 400)
      navigationFailures.push({ url: response.url(), status: response.status() });
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await check("mobile_login_targets_and_heading_font", async () => {
    const anonymous = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const login = await anonymous.newPage();
      login.on("pageerror", (error) => errors.push(String(error)));
      login.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await login.goto(base + "/login", { waitUntil: "networkidle" });
      for (const id of ["login-tab", "register-tab", "auth-submit"]) {
        const box = await login.getByTestId(id).boundingBox();
        assert(box && box.width >= 43 && box.height >= 43, id + " has a 44px mobile touch target");
      }
      const font = await login.locator("h1").evaluate(async (heading) => {
        await document.fonts.ready;
        return getComputedStyle(heading).fontFamily;
      });
      assert(font.includes("Geist Variable"), "heading uses the installed Geist Variable family");
      await login.screenshot({ path: join(evidence, "login-mobile-390.png") });
      return { font };
    } finally {
      await anonymous.close();
    }
  });
  const signup = await context.request.post(`${base}/api/auth/sign-up/email`, {
    headers: { Origin: base },
    data: {
      name: "UI 迁移验收",
      email: `ui-layout-${randomBytes(8).toString("hex")}@example.test`,
      password: randomBytes(24).toString("base64url"),
    },
  });
  assert.equal(signup.status(), 200, await signup.text());
  const [projects, profiles] = await Promise.all([
    call(context, "listProjectsFn"),
    call(context, "listAgentProfilesFn"),
  ]);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "我的项目");
  const agent = profiles.find((profile) => profile.name === "Lulu");
  assert(agent);
  const projectId = projects[0].id;
  const direct = await call(context, "createDirectChatFn", { projectId, agentProfileId: agent.id });
  const machine = await call(context, "createMachineFn", { name: "布局验收 Mac" });
  const machineId = machine.detail.machine.id;
  const task = await call(context, "createTaskFn", {
    projectId,
    title: "统一管理页布局",
    description: "检查所有管理页的标题、返回入口与内容宽度。",
    constraints: "不改聊天工作区",
    completionRequirements: "页面标题与内容左边缘对齐",
  });
  const taskId = task.detail.task.id;
  const chatPath = `/projects/${projectId}/chats/${direct.chat.id}`;
  const listPath = `/projects/${projectId}/chats`;
  await call(context, "sendMessageFn", {
    chatId: direct.chat.id,
    body: "UI 迁移验收：这条真实消息应在刷新后保留。",
  });
  const test = (id) => page.getByTestId(id);
  const goto = (path) => page.goto(base + path, { waitUntil: "networkidle" });
  const geometry = () =>
    page.evaluate(() => {
      const box = (id) => {
        const element = document.querySelector(`[data-testid="${id}"]`);
        if (!element || !element.getClientRects().length) return null;
        const rect = element.getBoundingClientRect();
        if (!rect.width || !rect.height || getComputedStyle(element).visibility === "hidden")
          return null;
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      };
      return {
        viewport: innerWidth,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        sidebar: box("app-sidebar"),
        list: box("chat-list-panel"),
        detail: box("chat-detail-panel"),
        inspector: box("chat-inspector"),
      };
    });
  await check("canonical_page_shell_alignment", async () => {
    const pages = [
      { path: "/agents", title: "Agents", parent: null },
      { path: "/machines", title: "Machines", parent: null },
      { path: "/management", title: "Management", parent: null },
      { path: `/projects/${projectId}/members`, title: "Members", parent: "返回 Chats" },
      { path: `/projects/${projectId}/settings`, title: "Project settings", parent: "返回 Chats" },
      { path: `/projects/${projectId}/tasks`, title: "Tasks", parent: "返回 Chats" },
      {
        path: `/projects/${projectId}/tasks/${taskId}`,
        title: "统一管理页布局",
        parent: "返回 Tasks",
      },
      { path: `/agents/${agent.id}`, title: "Lulu", parent: "返回 Agents" },
      { path: `/machines/${machineId}`, title: "布局验收 Mac", parent: "返回 Machines" },
      {
        path: `/machines/${machineId}/lease?projectId=${projectId}`,
        title: "布局验收 Mac",
        parent: "返回上一页",
      },
    ];
    const measuredWidths = [];
    for (const width of [1440, 1200, 900]) {
      await page.setViewportSize({ width, height: 900 });
      let left = null;
      let top = null;
      for (const spec of pages) {
        await goto(spec.path);
        const measured = await page.evaluate(() => {
          const visible = (element) =>
            element &&
            element.getClientRects().length > 0 &&
            getComputedStyle(element).visibility !== "hidden" &&
            getComputedStyle(element).display !== "none";
          const main = document.querySelector("main") ?? document.body;
          const h1 = [...main.querySelectorAll("h1")].find(visible);
          if (!h1) return null;
          const box = h1.getBoundingClientRect();
          const header = h1.closest("header")?.getBoundingClientRect() ?? box;
          const back = [...main.querySelectorAll("a,button")].find(
            (element) =>
              visible(element) &&
              (element.textContent?.trim() ?? "").startsWith("返回") &&
              element.getBoundingClientRect().bottom <= box.top,
          );
          const memberList = document.querySelector('[data-testid="member-list"]');
          return {
            text: h1.textContent?.replace(/\s+/g, " ").trim(),
            x: Math.round(box.x),
            y: Math.round(box.y),
            fontSize: getComputedStyle(h1).fontSize,
            headerRight: Math.round(header.right),
            listRight: memberList ? Math.round(memberList.getBoundingClientRect().right) : null,
            back: back?.textContent?.replace(/\s+/g, " ").trim() ?? null,
            overflow: document.documentElement.scrollWidth > innerWidth + 1,
          };
        });
        assert(measured, `${spec.path} has no visible page heading at ${width}`);
        assert.equal(measured.text, spec.title, `${spec.path} page heading`);
        assert.equal(measured.fontSize, "24px", `${spec.path} page heading size`);
        assert.equal(measured.overflow, false, `${spec.path} horizontal overflow at ${width}`);
        if (left === null) {
          left = measured.x;
          top = measured.y;
        }
        assert.equal(measured.x, left, `${spec.path} left edge at ${width}`);
        if (spec.parent === null) {
          assert.equal(
            measured.back,
            null,
            `${spec.path} is a top-level page without a back entry`,
          );
          assert.equal(measured.y, top, `${spec.path} top-level heading baseline at ${width}`);
        } else {
          assert.equal(measured.back, spec.parent, `${spec.path} back entry`);
          assert.equal(measured.y, top + 60, `${spec.path} drill-in heading baseline at ${width}`);
        }
        if (spec.path.endsWith("/members")) {
          assert.equal(
            measured.listRight,
            measured.headerRight,
            "member list fills the page column",
          );
        }
      }
      measuredWidths.push({ width, left, top, drillInTop: top + 60 });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    return measuredWidths;
  });
  await check("settings_tabs_do_not_stack_rules", async () => {
    const measured = [];
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 });
      for (const tab of ["general", "extensions", "webhooks", "cron", "feishu"]) {
        await goto(`/projects/${projectId}/settings?tab=${tab}`);
        measured.push(
          await page.evaluate(() => {
            const describe = (element) => {
              const testId = element.getAttribute("data-testid");
              return `${element.tagName.toLowerCase()}${testId ? `[${testId}]` : ""}`;
            };
            const strip = document.querySelector('nav[aria-label="Project 设置分类"]');
            if (!strip) return { stripBottom: null, stripLines: 0, nearby: ["tab strip missing"] };
            const main = document.querySelector("main") ?? document.body;
            const stripBottom = Math.round(strip.getBoundingClientRect().bottom);
            const rules = [];
            for (const element of main.querySelectorAll("*")) {
              if (!element.getClientRects().length) continue;
              const style = getComputedStyle(element);
              const rect = element.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) continue;
              const top = parseFloat(style.borderTopWidth);
              const bottom = parseFloat(style.borderBottomWidth);
              if (top > 0 && style.borderTopStyle !== "none")
                rules.push({ y: Math.round(rect.top), owner: describe(element) });
              if (bottom > 0 && style.borderBottomStyle !== "none")
                rules.push({ y: Math.round(rect.bottom - bottom), owner: describe(element) });
            }
            const isStrip = (rule) => Math.abs(rule.y - (stripBottom - 1)) <= 2;
            return {
              stripBottom,
              stripLines: rules.filter(isStrip).length,
              nearby: rules.filter(
                (rule) => !isStrip(rule) && rule.y >= stripBottom - 2 && rule.y <= stripBottom + 40,
              ),
            };
          }),
        );
        const last = measured.at(-1);
        last.width = width;
        last.tab = tab;
      }
    }
    try {
      for (const item of measured) {
        assert.equal(item.stripLines, 1, `tab strip draws one rule (${item.tab} @ ${item.width})`);
        assert.deepEqual(
          item.nearby,
          [],
          `no second rule within 40px below the tab strip (${item.tab} @ ${item.width})`,
        );
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    return measured;
  });
  await check("feishu_settings_configure_in_page", async () => {
    const settingsPath = `/projects/${projectId}/settings?tab=feishu`;
    await goto(settingsPath);
    await test("feishu-config-app-id").waitFor();
    const unconfigured = await page.locator("main").innerText();
    assert.match(await test("feishu-config-status").innerText(), /未配置/);
    assert.equal(await test("feishu-config-enabled").isChecked(), false);
    assert.ok(
      unconfigured.includes("先在上面填写 App ID"),
      "binding section points at the form above",
    );
    assert.ok(!unconfigured.includes("FEISHU_APP_ID"), "page no longer asks for server env vars");

    await test("feishu-config-app-id").fill("cli_0123456789abcdef");
    await test("feishu-config-app-secret").fill("verify-secret-0123456789");
    await test("feishu-config-save").click();
    await test("feishu-config-saved").waitFor();
    assert.match(await test("feishu-config-status").innerText(), /已停用/);

    await goto(settingsPath);
    await test("feishu-config-app-id").waitFor();
    assert.equal(await test("feishu-config-app-id").inputValue(), "cli_0123456789abcdef");
    assert.equal(await test("feishu-config-app-secret").inputValue(), "");
    assert.equal(await test("feishu-config-enabled").isChecked(), false);
    const persisted = await page.locator("main").innerText();
    assert.ok(persisted.includes("留空表示保持不变。"), "secret hint reports a stored secret");
    return { path: new URL(page.url()).pathname, revisionKept: true };
  });
  await check("single_project_dispatch_and_root_target", async () => {
    await goto("/projects");
    await page.waitForURL((url) => url.pathname === listPath);
    assert.match(await test("project-selector").textContent(), /我的项目/);
    await goto(`/projects/${projectId}`);
    await page.waitForURL((url) => url.pathname === listPath);
    return { path: new URL(page.url()).pathname, projectId };
  });
  await check("removed_member_route_has_visible_not_found", async () => {
    try {
      await goto(`/projects/${projectId}/agents`);
      await page.getByRole("heading", { name: "页面不存在", exact: true }).waitFor();
      assert.equal(await test("member-list").count(), 0);
    } finally {
      await goto(listPath);
    }
  });
  await check("projects_toggle_preserves_url_and_current_page", async () => {
    const before = page.url();
    const toggle = test("nav-projects");
    const expanded = await toggle.getAttribute("aria-expanded");
    await toggle.click();
    assert.notEqual(await toggle.getAttribute("aria-expanded"), expanded);
    assert.equal(page.url(), before);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), expanded);
    return { url: before };
  });
  await check("project_selector_has_no_list_navigation", async () => {
    await test("project-selector").click();
    assert.equal(await page.getByText("查看全部 Projects", { exact: true }).count(), 0);
    assert.equal(await page.locator('a[href="/projects"]').count(), 0);
    await test("new-project-trigger").waitFor();
    await page.keyboard.press("Escape");
  });
  await check("project_creation_draft_survives_mobile_breakpoint", async () => {
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await test("project-selector").click();
      await test("new-project-trigger").click();
      await test("project-name-input").fill("跨断点保留的 Project 草稿");
      await page.setViewportSize({ width: 390, height: 844 });
      await test("project-name-input").waitFor({ state: "visible" });
      assert.equal(await test("project-name-input").inputValue(), "跨断点保留的 Project 草稿");
      await page.keyboard.press("Escape");
      await test("project-name-input").waitFor({ state: "detached" });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-testid") === "mobile-projects",
      );
    } finally {
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1440, height: 900 });
      await goto(listPath);
    }
  });
  const layouts = [
    [390, "light"],
    [390, "dark"],
    [900, "light"],
    [901, "light"],
    [1199, "light"],
    [1200, "light"],
    [1440, "light"],
    [1440, "dark"],
  ];
  for (const [width, theme] of layouts) {
    await check(`layout_${theme}_${width}`, async () => {
      await page.setViewportSize({ width, height: width <= 900 ? 844 : 900 });
      await page.evaluate((value) => localStorage.setItem("sprout:theme", value), theme);
      await goto(`${chatPath}?info=1`);
      try {
        await test("chat-inspector").waitFor();
      } catch (error) {
        console.log(
          "Layout readiness failure",
          JSON.stringify({
            width,
            theme,
            url: page.url(),
            title: await page.title(),
            document: await page.evaluate(() => ({
              readyState: document.readyState,
              html: document.documentElement.outerHTML,
              resources: performance.getEntriesByType("resource").map((entry) => entry.toJSON()),
              serviceWorker: navigator.serviceWorker.controller?.scriptURL ?? null,
            })),
            body: await page.locator("body").innerText(),
            errors,
            navigationFailures,
          }),
        );
        throw error;
      }
      const boxes = await geometry();
      assert.equal(boxes.overflow, false, "whole page horizontal overflow");
      assert(boxes.inspector, "opened inspector is reachable");
      await page.screenshot({ path: join(evidence, `layout-${theme}-${width}.png`) });
      if (width > 900) {
        assert(boxes.list, "desktop list remains visible with inspector");
        assert(boxes.detail, "desktop detail remains visible with inspector");
        assert.equal(Math.round(boxes.sidebar?.width ?? 0), width < 1200 ? 64 : 200);
        assert(boxes.list.width >= 159, "narrow list still usable");
        assert(boxes.inspector.width >= 239, "inspector minimum width");
        if (width === 901) assert(boxes.list.width <= 181, "901px list contracts toward 160–180px");
      } else {
        assert.equal(boxes.sidebar, null);
        assert(
          Math.abs(boxes.inspector.width - width) < 1,
          "mobile inspector fills available width",
        );
        assert.equal(boxes.list, null, "mobile info view does not compete with list");
        await test("back-to-chat").click();
        await test("message-input").waitFor();
        const backTarget = await test("back-to-chats").boundingBox();
        assert(
          backTarget && backTarget.width >= 43 && backTarget.height >= 43,
          "mobile back target is at least 44px",
        );
        await test("back-to-chats").click();
        await page.waitForURL((url) => url.pathname === listPath);
        await test("chat-list-panel").waitFor({ state: "visible" });
        const returned = await geometry();
        assert(returned.list, "mobile return reveals list");
        assert(Math.abs(returned.list.width - width) < 1, "mobile list fills available width");
        const searchTarget = await test("chat-search").boundingBox();
        assert(searchTarget && searchTarget.height >= 43, "mobile search target is at least 44px");
        const newChatTarget = await test("new-chat").boundingBox();
        assert(
          newChatTarget && newChatTarget.width >= 43 && newChatTarget.height >= 43,
          "mobile new Chat target is at least 44px",
        );
        // 底栏五项等宽：此前用 justify-around 时各项宽度不同，视觉间隔不齐。
        const nav = await page.evaluate(() => {
          const items = [...document.querySelector('[data-testid="mobile-primary-nav"]').children];
          const rects = items.map((item) => {
            const box = item.getBoundingClientRect();
            const icon = item.querySelector("svg");
            return {
              width: Math.round(box.width),
              iconTop: icon ? Math.round(icon.getBoundingClientRect().top) : null,
            };
          });
          return rects;
        });
        assert.equal(nav.length, 5, "mobile nav keeps five entries");
        assert.equal(
          new Set(nav.map((item) => item.width)).size,
          1,
          `mobile nav columns share one width: ${nav.map((item) => item.width).join("/")}`,
        );
        const iconTops = nav.map((item) => item.iconTop).filter((top) => top !== null);
        assert(
          new Set(iconTops).size === 1,
          `mobile nav icons share one baseline: ${iconTops.join("/")}`,
        );
        await page.screenshot({ path: join(evidence, `list-${theme}-${width}.png`) });
      }
      return boxes;
    });
  }
  // 输入区换成真富文本编辑器后，草稿的读写走真实按键与 DOM：没有 textarea 的 fill/inputValue 了。
  const SELECT_ALL = process.platform === "darwin" ? "Meta+a" : "Control+a";
  async function typeDraft(lines) {
    const input = test("message-input");
    await input.click();
    await page.keyboard.press(SELECT_ALL);
    await page.keyboard.press("Backspace");
    for (const [index, line] of lines.entries()) {
      if (index > 0) await page.keyboard.press("Enter");
      if (line.length > 0) await page.keyboard.type(line);
    }
    return input;
  }
  async function draftText() {
    return (await test("message-input").textContent()) ?? "";
  }
  await check("inspector_keyboard_resize_and_draft_survive", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goto(`${chatPath}?info=1`);
    await typeDraft(["调整栏宽后仍保留的草稿"]);
    const handle = test("inspector-resize-handle");
    await handle.focus();
    const before = await handle.getAttribute("aria-valuenow");
    await page.keyboard.press("ArrowLeft");
    const after = await handle.getAttribute("aria-valuenow");
    assert.notEqual(after, before);
    assert.equal(await draftText(), "调整栏宽后仍保留的草稿");
    return { before, after };
  });
  await check("inspector_pointer_resize_releases_and_preserves_draft", async () => {
    const handle = test("inspector-resize-handle");
    await handle.focus();
    await page.keyboard.press("Home");
    const before = Number(await handle.getAttribute("aria-valuenow"));
    const box = await handle.boundingBox();
    assert(box);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 48, y, { steps: 6 });
    await page.mouse.up();
    const after = Number(await handle.getAttribute("aria-valuenow"));
    assert(Math.abs(after - before - 48) <= 2, `pointer resize ${before} -> ${after}`);
    await page.mouse.move(x - 96, y);
    assert.equal(
      Number(await handle.getAttribute("aria-valuenow")),
      after,
      "released drag has no remaining movement listener",
    );
    assert.equal(await draftText(), "调整栏宽后仍保留的草稿");
    return { before, after };
  });
  await check("composer_renders_markdown_and_deletes_whole_token", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goto(`${chatPath}?info=1`);
    await typeDraft([]);
    await page.keyboard.type("# 标题");
    await page.keyboard.press("Shift+Enter");
    // 点名要走候选选择器插成芯片：手打 `@名字` 只是正文，不会自己变成标签。
    await page.keyboard.type("看 @");
    await page.waitForSelector('[data-testid="mention-picker"]', { timeout: 15000 });
    // 按名字点，不按序号：候选表按名字排序，而慢机器上成员列表到达前可能只有部分选项，
    // 序号会点到别人身上。
    const option = page.locator('[data-testid^="mention-option-"]', { hasText: "Lulu" }).first();
    await option.waitFor({ timeout: 15000 });
    await option.click();
    const shape = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="message-input"]');
      const chip = root?.querySelector('[data-testid="composer-chip"]');
      return {
        heading: root?.querySelector("h1")?.textContent ?? null,
        chip: chip?.textContent ?? null,
        chipKind: chip?.getAttribute("data-chip-kind") ?? null,
        chipIcon: chip?.querySelector("svg") != null,
        chipEmoji: chip ? /[\u{1F300}-\u{1FAFF}]/u.test(chip.textContent ?? "") : null,
        text: root?.textContent ?? "",
      };
    });
    assert.equal(shape.heading, "标题", `输入 # 就变成标题 ${JSON.stringify(shape)}`);
    assert.equal(shape.chipKind, "mention", `点名渲染成点名芯片 ${JSON.stringify(shape)}`);
    assert(
      typeof shape.chip === "string" && shape.chip.includes("Lulu"),
      `芯片显示成员名 ${JSON.stringify(shape)}`,
    );
    assert(shape.chipIcon === true, `芯片用图标集里的图标 ${JSON.stringify(shape)}`);
    assert(shape.chipEmoji === false, `芯片里不再有 emoji ${JSON.stringify(shape)}`);
    assert(
      shape.text.includes("看") && shape.text.includes("Lulu"),
      `芯片两侧的正文仍在 ${JSON.stringify(shape)}`,
    );
    const chip = page.locator('[data-testid="message-input"] [data-testid="composer-chip"]');
    const box = await chip.boundingBox();
    assert(box, "芯片有可见盒子");
    // 光标紧贴芯片右侧时按一次 Backspace：整套 token 一起走，而不是只吃掉最后一个字符。
    // 芯片后面跟着一个空格，光标落在空格之后：最多两次 Backspace 就要把整颗标签删干净，
    // 绝不能留下半截 `@Amen` 之类的残字（那正是「按一次只吃掉一个字符」的老毛病）。
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    const after = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="message-input"]');
      return {
        chips: root?.querySelectorAll('[data-testid="composer-chip"]').length ?? -1,
        text: root?.textContent ?? "",
      };
    });
    assert.equal(after.chips, 0, `Backspace 删掉整个标签 ${JSON.stringify(after)}`);
    assert(
      after.text.includes("看") && !after.text.includes("Amen"),
      `不留半截标签，也不动左边的正文 ${JSON.stringify(after)}`,
    );
    await typeDraft([""]);
    return { shape, after };
  });
  await check("zero_project_onboarding_creates_and_enters_chats", async () => {
    const zeroContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const signup = await zeroContext.request.post(`${base}/api/auth/sign-up/email`, {
        headers: { Origin: base },
        data: {
          name: "零 Project 验收",
          email: `ui-zero-${randomBytes(8).toString("hex")}@example.test`,
          password: randomBytes(24).toString("base64url"),
        },
      });
      assert.equal(signup.status(), 200, await signup.text());
      const owned = await call(zeroContext, "listProjectsFn");
      assert.equal(owned.length, 1);
      assert(
        process.env.DATABASE_URL,
        "zero-Project fixture requires the isolated runner database",
      );
      const database = new DatabaseSync(process.env.DATABASE_URL);
      try {
        database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
        // Project 出生即带初始 Crew：删 Project 之前先删它的 Crew 行，
        // 否则 chat.project_id 的外键会挡住 teardown。
        assert.deepEqual(
          database
            .prepare("SELECT kind FROM chat WHERE project_id = ?")
            .all(owned[0].id)
            .map((row) => row.kind),
          ["crew"],
        );
        database.prepare("DELETE FROM agent_instance WHERE project_id = ?").run(owned[0].id);
        for (const table of ["chat_member", "crew_control"])
          database
            .prepare(
              `DELETE FROM ${table} WHERE chat_id IN (SELECT id FROM chat WHERE project_id = ?)`,
            )
            .run(owned[0].id);
        database.prepare("DELETE FROM chat WHERE project_id = ?").run(owned[0].id);
        database.prepare("DELETE FROM project_profile WHERE project_id = ?").run(owned[0].id);
        database.prepare("DELETE FROM diagnostic_event WHERE project_id = ?").run(owned[0].id);
        // 项目小助理成员行受不可移除触发器保护：先删 project 再删成员行，
        // project_member 对 project 的外键在事务提交前延后校验。
        database.exec("PRAGMA defer_foreign_keys = ON");
        database.prepare("DELETE FROM project WHERE id = ?").run(owned[0].id);
        database.prepare("DELETE FROM project_member WHERE project_id = ?").run(owned[0].id);
        assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
        database.exec("COMMIT");
      } finally {
        database.close();
      }
      const zeroPage = await zeroContext.newPage();
      zeroPage.on("pageerror", (error) => errors.push(String(error)));
      zeroPage.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await zeroPage.goto(`${base}/projects`, { waitUntil: "networkidle" });
      await zeroPage.getByTestId("project-empty").waitFor();
      await zeroPage.getByTestId("first-project-trigger").click();
      await zeroPage.getByTestId("project-name-input").fill("零 Project 入口恢复");
      await zeroPage.getByTestId("project-submit").click();
      await zeroPage.waitForURL((url) =>
        /^\/projects\/prj_[0-9a-f]{8,16}\/chats$/.test(url.pathname),
      );
      await zeroPage.getByTestId("chats-title").waitFor();
      assert.match(
        await zeroPage.getByTestId("project-selector").textContent(),
        /零 Project 入口恢复/,
      );
      const fresh = await call(zeroContext, "listProjectsFn");
      assert.equal(fresh.length, 1);
      assert.equal(fresh[0].name, "零 Project 入口恢复");
      // 新 Project 自带 Crew，空列表状态靠删掉 Crew 行构造；本检查守的是空列表布局本身。
      const freshDatabase = new DatabaseSync(process.env.DATABASE_URL);
      try {
        freshDatabase.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
        for (const table of ["chat_member", "crew_control"])
          freshDatabase
            .prepare(
              `DELETE FROM ${table} WHERE chat_id IN (SELECT id FROM chat WHERE project_id = ? AND kind = 'crew')`,
            )
            .run(fresh[0].id);
        freshDatabase
          .prepare("DELETE FROM chat WHERE project_id = ? AND kind = 'crew'")
          .run(fresh[0].id);
        assert.deepEqual(freshDatabase.prepare("PRAGMA foreign_key_check").all(), []);
        freshDatabase.exec("COMMIT");
      } finally {
        freshDatabase.close();
      }
      await zeroPage.reload({ waitUntil: "networkidle" });
      await zeroPage.setViewportSize({ width: 390, height: 844 });
      await zeroPage
        .locator('[data-testid="chat-workspace"][data-layout="split"]')
        .waitFor({ state: "visible" });
      await zeroPage.getByTestId("chats-empty").waitFor({ state: "visible" });
      const emptyList = await zeroPage.getByTestId("chat-list-panel").boundingBox();
      assert(
        emptyList && Math.abs(emptyList.width - 390) < 1,
        "mobile empty list fills available width",
      );
      return { path: new URL(zeroPage.url()).pathname, emptyListWidth: emptyList.width };
    } finally {
      await zeroContext.close();
    }
  });
  await check("production_does_not_expose_development_gallery", async () => {
    const response = await context.request.get(`${base}/__dev/ui/`);
    const html = await response.text();
    assert(!html.includes("/src/dev/"));
    assert(!html.includes("gallery-dialog"));
    const clientFiles = files(resolve(".output/public")).filter((file) =>
      /\.(?:js|html)$/.test(file),
    );
    const leaks = clientFiles.filter((file) =>
      /gallery-dialog|ManagementScenes|ChatScenes/.test(readFileSync(file, "utf8")),
    );
    assert.deepEqual(leaks, []);
    return { status: response.status(), clientFiles: clientFiles.length };
  });
  await check("zero_console_and_page_errors", () => {
    assert.deepEqual(errors, []);
    return { errors };
  });
} finally {
  await traceContext?.tracing.stop(
    results.some((result) => !result.passed)
      ? { path: join(process.env.SPROUT_VERIFY_RUN_DIR ?? directory, "r-ui-layout.trace.zip") }
      : {},
  );
  await browser.close();
}
const failed = results.filter((result) => !result.passed);
for (const { name, error } of failed) console.error(`FAIL ${name}: ${error.split("\n")[0]}`);
console.log(`UI layout checks=${results.length} failed=${failed.length}`);
process.exitCode = failed.length ? 1 : 0;
