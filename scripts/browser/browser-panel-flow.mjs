// Real browser: production UI → environment-owned BrowserHost → Chromium fixture.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { ensureAdminSession, resolveAuthCredentials } from "./auth-flow.mjs";
import { waitForChats } from "./ui-navigation.mjs";

const BASE = process.env.BASE_URL;
const EVIDENCE = process.env.SPROUT_UI_EVIDENCE_DIR;
assert(BASE && EVIDENCE, "isolated harness environment required");
mkdirSync(EVIDENCE, { recursive: true });

const results = [];
const record = (name, passed, detail) => {
  results.push(passed);
  console.log(`${passed ? "PASS" : "FAIL"} ${name} :: ${detail}`);
};

const fixtureHtml = `<!doctype html>
<html><head><title>Sprout Browser Fixture</title>
<style>
  html, body { margin: 0; background: #fff; color: #111; font: 16px system-ui, sans-serif; }
  h1 { position: absolute; left: 100px; top: 40px; margin: 0; font-size: 24px; }
  #name { position: absolute; left: 100px; top: 120px; width: 200px; height: 36px; font: inherit; }
  #apply { position: absolute; left: 100px; top: 170px; width: 120px; height: 36px; font: inherit; }
  #file { position: absolute; left: 100px; top: 220px; width: 260px; height: 32px; font: inherit; }
  #ask { position: absolute; left: 100px; top: 270px; width: 120px; height: 36px; font: inherit; }
</style></head><body>
<h1 id="heading">Sprout Browser Fixture</h1>
<input id="name" oninput="document.title = 'IN:' + this.value">
<button id="apply" onclick="document.title = 'CLICK:' + document.querySelector('#name').value">Apply</button>
<input id="file" type="file" onchange="document.title = 'OUT:file:' + (this.files[0]?.name ?? '')">
<button id="ask" onclick="const value = prompt('Name?', ''); document.title = 'OUT:prompt:' + (value ?? '')">Ask</button>
</body></html>`;

const fixture = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(fixtureHtml);
});
await new Promise((done) => fixture.listen(0, "127.0.0.1", done));
const fixturePort = fixture.address().port;
const fixtureUrl = `http://127.0.0.1:${fixturePort}/`;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(20_000);
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));

const waitForTitle = (title, timeout = 20_000) =>
  page.waitForFunction(
    (expected) => {
      const image = document.querySelector('[data-testid="browser-frame-area"] img');
      return (
        image instanceof HTMLImageElement &&
        image.alt === expected &&
        image.complete &&
        image.naturalWidth > 0
      );
    },
    title,
    { timeout },
  );

const frameSize = () =>
  page.$eval('[data-testid="browser-frame-area"] img', (image) => ({
    naturalWidth: image.naturalWidth,
    naturalHeight: image.naturalHeight,
  }));

const remoteClick = async (x, y) => {
  const metrics = await page.$eval('[data-testid="browser-frame-area"] img', (image) => {
    const rect = image.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
    };
  });
  assert(metrics.width > 0 && metrics.height > 0, "browser frame has zero size");
  await page.mouse.click(
    metrics.left + (x / metrics.naturalWidth) * metrics.width,
    metrics.top + (y / metrics.naturalHeight) * metrics.height,
  );
};

const test = async (name, fn) => {
  try {
    const detail = await fn();
    record(name, true, detail ?? "");
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
  }
};

let projectPath = "";
let chatPath = "";

try {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  if ((await page.getByTestId("dev-login").count()) > 0) {
    await page.getByTestId("dev-login").click();
    await page.waitForURL((url) => url.pathname !== "/login", { timeout: 20_000 });
  } else {
    const auth = resolveAuthCredentials({
      email: `browser-flow-${Date.now()}@example.test`,
      password: `Flow-${Date.now()}-aA1!`,
      name: "Browser Flow Admin",
    });
    await ensureAdminSession(page, { ...auth, base: BASE });
  }
  const project = await waitForChats(page);
  projectPath = project.path;

  const agentName = `浏览器走查 ${Date.now()}`;
  await page.click('[data-testid="nav-agents"]');
  await page.waitForURL((url) => url.pathname === "/agents", { timeout: 20_000 });
  await page.click('[data-testid="new-agent-trigger"]');
  await page.fill('[data-testid="agent-name-input"]', agentName);
  await page.fill('[data-testid="agent-persona-input"]', "浏览器走查");
  await page.click('[data-testid="agent-submit"]');
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="agent-item-name"]')].some(
        (node) => node.textContent === name,
      ),
    agentName,
    { timeout: 20_000 },
  );
  await page.click(`[data-testid="agent-item-name"] >> text=${agentName}`);
  await page.waitForSelector('[data-testid="agent-detail-id"]', { timeout: 20_000 });
  const agentId = ((await page.textContent('[data-testid="agent-detail-id"]')) ?? "").trim();
  assert(agentId.startsWith("agp_"), `unexpected agent id ${agentId}`);

  await page.goto(`${BASE}${projectPath}/members`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="add-member-trigger"]', { timeout: 20_000 });
  await page.click('[data-testid="add-member-trigger"]');
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="add-member-select"] option')].some(
        (option) => option.textContent === name,
      ),
    agentName,
    { timeout: 20_000 },
  );
  await page.selectOption('[data-testid="add-member-select"]', { label: agentName });
  await page.click('[data-testid="add-member-submit"]');
  await page.waitForFunction(
    (name) =>
      [...document.querySelectorAll('[data-testid="member-item-name"]')].some(
        (node) => node.textContent === name,
      ),
    agentName,
    { timeout: 20_000 },
  );

  await page.goto(`${BASE}${projectPath}/chats`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`[data-testid="dm-start"][data-agent-profile-id="${agentId}"]`, {
    timeout: 20_000,
  });
  await page.click(`[data-testid="dm-start"][data-agent-profile-id="${agentId}"]`);
  await page.waitForURL((url) => /\/chats\/cnv_[0-9a-z]{8,32}$/.test(url.pathname), {
    timeout: 20_000,
  });
  chatPath = new URL(page.url()).pathname;

  await page.goto(`${BASE}${chatPath}?info=1&pane=browser`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="browser-panel"]', { timeout: 20_000 });

  await test("browser_open_blank_tab", async () => {
    await page.getByTestId("browser-open-tab").click();
    await page.waitForSelector('[data-testid="browser-address"]', { timeout: 20_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="browser-controller-badge"]')
          ?.textContent?.includes("未接管") === true,
    );
    return "blank tab opens without taking control";
  });

  await test("open_takeover_and_navigate", async () => {
    await page.getByTestId("browser-take-control").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="browser-controller-badge"]')
          ?.textContent?.includes("你正在控制") === true,
    );
    await page.fill('[data-testid="browser-address"]', fixtureUrl);
    await page.press('[data-testid="browser-address"]', "Enter");
    await waitForTitle("Sprout Browser Fixture");
    return fixtureUrl;
  });

  await test("remote_click_and_type", async () => {
    const frameArea = page.getByTestId("browser-frame-area");
    const box = await frameArea.boundingBox();
    assert(box, "browser frame area has no box");
    await page.mouse.click(box.x + box.width - 4, box.y + 4);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
      "browser-frame-area",
    );
    await remoteClick(200, 138);
    for (const key of "hello") {
      await page.keyboard.press(key);
      await page.waitForTimeout(140);
    }
    await waitForTitle("IN:hello", 10_000);
    await remoteClick(160, 188);
    await waitForTitle("CLICK:hello", 10_000);
    return "input changed through type actions and Apply clicked";
  });

  await test("remote_upload_file", async () => {
    const upload = resolve(EVIDENCE, "flow-upload.txt");
    writeFileSync(upload, "browser flow upload\n");
    await remoteClick(230, 236);
    await page.waitForSelector('[data-testid="browser-file-chooser"]', { timeout: 10_000 });
    await page.setInputFiles('[data-testid="browser-file-input"]', upload);
    await waitForTitle("OUT:file:flow-upload.txt", 15_000);
    return "file chooser intercepted and upload submitted";
  });

  await test("prompt_dialog_survives_poll", async () => {
    await remoteClick(160, 288);
    await page.waitForSelector('[data-testid="browser-dialog"]', { timeout: 10_000 });
    const input = page.locator('[data-testid="browser-dialog"] input[aria-label="弹窗输入"]');
    await input.fill("Ada");
    await page.waitForTimeout(1300);
    assert.equal(await input.inputValue(), "Ada");
    await page.getByTestId("browser-dialog").getByRole("button", { name: "确定" }).click();
    await waitForTitle("OUT:prompt:Ada", 15_000);
    return "prompt value persists across status polls";
  });

  await test("pick_element", async () => {
    await page.getByTestId("browser-pick-element").click();
    await remoteClick(200, 55);
    await page.getByText("已选中页面元素").waitFor({ timeout: 10_000 });
    const picked = await page
      .locator('[data-testid="browser-panel"] .font-mono')
      .first()
      .textContent();
    assert(picked?.includes("h1"), `picked ${picked}`);
    return picked ?? "";
  });

  await test("appearance_persists", async () => {
    await page.selectOption('[data-testid="browser-appearance"]', "dark");
    await page.waitForTimeout(1300);
    assert.equal(await page.inputValue('[data-testid="browser-appearance"]'), "dark");
    return "dark appearance stays selected";
  });

  await test("recording_saves_file", async () => {
    const toggle = page.getByTestId("browser-recording-toggle");
    await toggle.click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="browser-recording-toggle"]')
          ?.textContent?.includes("录制中") === true,
    );
    await page.waitForTimeout(1600);
    await toggle.click();
    await page.getByText("录制已保存：").waitFor({ timeout: 60_000 });
    const notice = await page.getByText("录制已保存：").textContent();
    assert(notice?.includes(".mp4"), `unexpected recording notice ${notice}`);
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="browser-recording-toggle"]')
          ?.textContent?.includes("录制中") === false,
    );
    return notice ?? "";
  });

  await test("viewport_preset_and_fill", async () => {
    const initial = await frameSize();
    await page.selectOption('[data-testid="browser-viewport-mode"]', "preset");
    await page.waitForSelector('[aria-label="设备"]', { timeout: 10_000 });
    await page.selectOption('[aria-label="设备"]', "iphone-14-pro-max");
    await page.waitForTimeout(1200);
    assert.equal(await page.inputValue('[data-testid="browser-viewport-mode"]'), "preset");
    await page.getByRole("button", { name: "应用", exact: true }).click();
    await page.waitForFunction(
      ([width, height]) => {
        const image = document.querySelector('[data-testid="browser-frame-area"] img');
        return (
          image instanceof HTMLImageElement &&
          image.naturalWidth > 0 &&
          (image.naturalWidth !== width || image.naturalHeight !== height)
        );
      },
      [initial.naturalWidth, initial.naturalHeight],
      { timeout: 15_000 },
    );
    const preset = await frameSize();
    assert(preset.naturalWidth < preset.naturalHeight, `preset ${JSON.stringify(preset)}`);
    await page.selectOption('[data-testid="browser-viewport-mode"]', "fill");
    await page.waitForFunction(
      ([presetWidth, presetHeight]) => {
        const image = document.querySelector('[data-testid="browser-frame-area"] img');
        return (
          image instanceof HTMLImageElement &&
          image.naturalWidth > 0 &&
          (image.naturalWidth !== presetWidth || image.naturalHeight !== presetHeight)
        );
      },
      [preset.naturalWidth, preset.naturalHeight],
      { timeout: 15_000 },
    );
    const fill = await frameSize();
    return `preset ${preset.naturalWidth}x${preset.naturalHeight}, fill ${fill.naturalWidth}x${fill.naturalHeight}`;
  });

  await test("maximize_hides_chat_detail", async () => {
    await page.getByTestId("browser-maximize-toggle").click();
    await page.waitForSelector('[data-inspector-maximized="true"]', { timeout: 10_000 });
    const max = await page.evaluate(() => {
      const detail = document.querySelector('[data-testid="chat-detail-panel"]');
      const list = document.querySelector('[data-testid="chat-list-panel"]');
      const inspector = document.querySelector('[data-testid="chat-inspector"]');
      return {
        maximized: document.querySelector('[data-inspector-maximized="true"]') !== null,
        detailVisible: detail instanceof HTMLElement && getComputedStyle(detail).display !== "none",
        listVisible: list instanceof HTMLElement && getComputedStyle(list).display !== "none",
        inspectorLabel: inspector?.getAttribute("aria-label"),
      };
    });
    assert.deepEqual(
      { maximized: max.maximized, detailVisible: max.detailVisible, listVisible: max.listVisible },
      { maximized: true, detailVisible: false, listVisible: true },
    );
    assert.equal(max.inspectorLabel, "浏览器");
    await page.screenshot({ path: resolve(EVIDENCE, "browser-maximized.png") });
    await page.getByTestId("browser-maximize-toggle").click();
    await page.waitForFunction(
      () =>
        document.querySelector('[data-inspector-maximized="true"]') === null &&
        document.querySelector('[data-testid="chat-detail-panel"]') instanceof HTMLElement &&
        getComputedStyle(document.querySelector('[data-testid="chat-detail-panel"]')).display !==
          "none",
    );
    assert.equal(
      await page.getAttribute('[data-testid="chat-inspector"]', "aria-label"),
      "会话详情",
    );
    return "browser fills columns while Chat list stays visible";
  });

  await page.screenshot({ path: resolve(EVIDENCE, "browser-panel.png") });
  assert.equal(pageErrors.length, 0, `page errors: ${pageErrors.join(" | ")}`);
} finally {
  await browser.close();
  await new Promise((done) => fixture.close(done));
}

if (results.some((passed) => !passed)) {
  process.exitCode = 1;
}
