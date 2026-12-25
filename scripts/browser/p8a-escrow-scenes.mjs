import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const base = process.env.SPROUT_P8A_ESCROW_URL ?? "http://127.0.0.1:3099/__dev/ui/";
const evidence = resolve(process.env.SPROUT_P8A_ESCROW_EVIDENCE ?? ".verify/p8a-ui/evidence");
mkdirSync(evidence, { recursive: true });

const browser = await chromium.launch();
const results = [];
const applicationRequests = [];

function record(name, passed, detail = "") {
  results.push({ name, passed, detail });
  console.log(`${passed ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
}

async function check(name, run) {
  try {
    await run();
    record(name, true);
  } catch (error) {
    record(name, false, String(error?.message ?? error));
    throw error;
  }
}

async function open({ width, height, colorScheme, scene }) {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme,
    deviceScaleFactor: 1,
  });
  await context.addInitScript((theme) => {
    // init script 也进子 frame；消息里的 HTML 沙箱没有 allow-same-origin，读写存储会抛 SecurityError。
    try {
      localStorage.setItem("sprout:theme", theme);
    } catch {}
  }, colorScheme);
  const page = await context.newPage();
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/") || path.startsWith("/_server")) applicationRequests.push(path);
  });
  const url = new URL(base);
  url.searchParams.set("scene", scene);
  await page.goto(url.toString(), { waitUntil: "domcontentloaded" });
  await page
    .locator("summary")
    .filter({ hasText: /^开发演示$/ })
    .waitFor({ state: "visible" });
  return { context, page, errors };
}

const shoot = (page, name) =>
  page.screenshot({ path: join(evidence, `${name}.png`), fullPage: true, animations: "disabled" });

async function shootAt(page, testId, name) {
  await page.getByTestId(testId).scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await shoot(page, name);
}

async function enableEscrowScene(page) {
  const controls = page.getByTestId("machine-scene-controls");
  await controls.locator("summary").click();
  await page.getByTestId("machine-demo-escrow-scene").check();
  await controls.locator("summary").click();
}

async function openLease(page, machineName) {
  await page.getByTestId("machine-item").filter({ hasText: machineName }).click();
  await page.getByTestId("machine-lease-link").first().click();
  await page.getByTestId("machine-lease-detail").waitFor();
  await page.getByTestId("machine-lease-page").waitFor();
}

async function overflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

async function assertOnlyLeaseFacts(page, name) {
  const facts = page.getByTestId("chat-machine-facts").first();
  await facts.waitFor();
  const leases = page.getByTestId("chat-leases").first();
  await leases.waitFor();
  const text = await facts.innerText();
  assert.match(text, /挂靠中/);
  assert.match(text, /发布公告 Crew/);
  assert.match(text, /指定 Agent 文档 Agent/);
  assert.match(text, /由 重构搭档 发起/);
  assert.doesNotMatch(text, /(挂靠|租约|授权)代次/);
  assert.doesNotMatch(text, /代次 ?\d/);
  assert.doesNotMatch(text, /每条操作都指定 Machine|此面板只读|宿主工具（如 sprout_status/);
  assert.equal(await page.getByTestId("chat-leases-dense-note").count(), 0);
  assert.equal(await page.getByTestId("chat-execution-targets").count(), 0);
  assert.equal(await page.getByTestId("chat-executions").count(), 0);
  assert.equal(await page.locator('[data-testid^="chat-lease-escrow"]').count(), 0);
  await shootAt(page, "chat-machine-facts", name);
}

await check("挂靠中的租约在 Machine 租约页只呈现一行事实（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableEscrowScene(page);
    await openLease(page, "工作室 Mac mini");

    const row = page.locator('[data-testid^="lease-row-"]').filter({ hasText: "工作室 Mac mini" });
    await row.waitFor();
    assert.equal((await row.getByTestId("lease-state").innerText()).trim(), "挂靠中");

    const fact = row.locator('[data-testid^="lease-escrow-"]');
    assert.equal(await fact.count(), 1);
    assert.equal(await fact.getAttribute("data-escrow-state"), "escrowed");
    const factText = await fact.innerText();
    assert.match(factText, /Crew/);
    assert.match(factText, /指定 Agent 文档 Agent/);
    assert.match(factText, /由 重构搭档 发起/);
    assert.doesNotMatch(await row.innerText(), /发起远端操作/);

    const section = await page.getByTestId("machine-lease-detail").innerText();
    assert.doesNotMatch(section, /代次/);
    assert.doesNotMatch(section, /挂靠租约|撤销挂靠|挂靠代次|挂靠收据/);
    assert.equal(await page.locator('[data-testid^="dev-lease-escrow"]').count(), 0);
    assert.equal(await page.getByRole("button", { name: "挂靠租约" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "撤销挂靠" }).count(), 0);

    await shootAt(page, "machine-lease-detail", "lease-escrow-fact-light-1440");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("Chat inspector 只呈现既有租约状态（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "chat",
  });
  try {
    assert.equal(await page.getByTestId("toggle-inspector").getAttribute("aria-expanded"), "true");
    await assertOnlyLeaseFacts(page, "chat-inspector-leases-light-1440");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("演示 Info Hub 快照同样只剩租约状态（dark 1200px）", async () => {
  const { context, page, errors } = await open({
    width: 1200,
    height: 1000,
    colorScheme: "dark",
    scene: "chat-inspector",
  });
  try {
    await assertOnlyLeaseFacts(page, "info-hub-lease-facts-dark-1200");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("窄屏下租约事实没有横向溢出（light 390px）", async () => {
  const { context, page, errors } = await open({
    width: 390,
    height: 900,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableEscrowScene(page);
    await openLease(page, "工作室 Mac mini");
    const fact = page.locator('[data-testid^="lease-escrow-"]').first();
    await fact.waitFor();
    assert.ok((await overflow(page)) <= 1, `横向溢出 ${await overflow(page)}px`);
    await shootAt(page, "machine-lease-detail", "lease-escrow-fact-light-390");

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("演示场景不向业务接口发请求", async () => {
  assert.deepEqual(applicationRequests, []);
});

await browser.close();

const failed = results.filter((result) => !result.passed);
console.log(`\nresults: ${results.length} checks, ${failed.length} failed`);
console.log(`evidence: ${evidence}`);
process.exit(failed.length === 0 ? 0 : 1);
