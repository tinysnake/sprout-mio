import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const base = process.env.SPROUT_P8B_TIMEOUT_URL ?? "http://127.0.0.1:3099/__dev/ui/";
const evidence = resolve(process.env.SPROUT_P8B_TIMEOUT_EVIDENCE ?? ".verify/p8b-ui/evidence");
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

async function enableTimeoutScene(page) {
  const controls = page.getByTestId("machine-scene-controls");
  await controls.locator("summary").click();
  await page.getByTestId("machine-demo-timeout-scene").check();
  await controls.locator("summary").click();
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

function leaseRow(page, machineName) {
  return page.locator('[data-testid^="lease-row-"]').filter({ hasText: machineName });
}

async function overflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

async function contentColumnOverflow(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="machine-lease-page"]');
    const row = document.querySelector('[data-testid^="lease-row-"]');
    const rowRight = row.getBoundingClientRect().right;
    const widest = [...row.querySelectorAll("*")].reduce((max, node) => {
      const rect = node.getBoundingClientRect();
      return rect.width === 0 ? max : Math.max(max, rect.right);
    }, rowRight);
    return {
      scroll: scroller.scrollWidth - scroller.clientWidth,
      ink: Math.round(widest - rowRight),
    };
  });
}

async function leaseStatusLayout(page) {
  return page.evaluate(() => {
    const row = document.querySelector('[data-testid^="lease-row-"]');
    const state = row.querySelector('[data-testid="lease-state"]');
    const label = state.querySelector("span[aria-hidden]")?.nextElementSibling ?? state;
    const range = document.createRange();
    range.selectNodeContents(label);
    const rowRect = row.getBoundingClientRect();
    const stateRect = state.getBoundingClientRect();
    return {
      text: state.innerText.trim(),
      labelLines: range.getClientRects().length,
      stateScroll: state.scrollWidth - state.clientWidth,
      stateOverflow: Math.round(stateRect.right - rowRect.right),
      leftGutter: Math.round(rowRect.left),
      rightGutter: Math.round(window.innerWidth - rowRect.right),
    };
  });
}

const REMOVED_COPY =
  /挂靠时限|升级时限|提醒尚未发出|提醒已发送|自动尝试已暂停|不是同一个倒计时|拿不到 Machine|该 Group 内任意分身可领取|处理沿用既有的租约动作/;

await check("超时未处理的挂靠只显示状态事实，绝不显示成空闲（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableTimeoutScene(page);
    await openLease(page, "工作室 Mac mini");

    const row = leaseRow(page, "工作室 Mac mini");
    await row.waitFor();
    const state = (await row.getByTestId("lease-state").innerText()).trim();
    assert.equal(state, "挂靠中 · 超时未处理");
    assert.notEqual(state, "空闲");

    const fact = row.locator("[data-timeout-phase]");
    assert.equal(await fact.count(), 1);
    assert.equal(await fact.getAttribute("data-timeout-phase"), "awaiting");
    const factText = await fact.innerText();
    assert.match(factText, /发布协作 Crew/);
    assert.match(factText, /由 .+ 发起/);
    const rowText = await row.innerText();
    assert.doesNotMatch(rowText, REMOVED_COPY);
    assert.doesNotMatch(rowText, /空闲/);
    assert.doesNotMatch(rowText, /分钟|小时/);

    const overflowed = await contentColumnOverflow(page);
    assert.ok(overflowed.scroll <= 1, `租约页横向滚动 ${overflowed.scroll}px`);
    assert.ok(overflowed.ink <= 1, `超时事实溢出内容列 ${overflowed.ink}px`);

    for (const forbidden of ["领取挂靠", "认领挂靠", "新增挂靠", "撤销挂靠"]) {
      assert.equal(await page.getByRole("button", { name: forbidden }).count(), 0);
    }

    await shootAt(page, "machine-lease-detail", "lease-timeout-facts-light-1440");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("已升级的挂靠只在状态位标注升级（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableTimeoutScene(page);
    await openLease(page, "刚唤醒的 Mac Studio");

    const row = leaseRow(page, "刚唤醒的 Mac Studio");
    assert.equal(
      (await row.getByTestId("lease-state").innerText()).trim(),
      "挂靠中 · 已升级给人类",
    );
    const fact = row.locator("[data-timeout-phase]");
    assert.equal(await fact.getAttribute("data-timeout-phase"), "escalated");
    const factText = await fact.innerText();
    assert.match(factText, /发布协作 Crew/);
    assert.match(factText, /由 .+ 发起/);
    const rowText = await row.innerText();
    assert.doesNotMatch(rowText, REMOVED_COPY);
    assert.equal(await row.locator("button").count(), 0);

    const section = await page.getByTestId("machine-lease-detail").innerText();
    for (const forbidden of ["挂靠租约", "领取挂靠", "认领挂靠", "新增挂靠", "撤销挂靠"]) {
      assert.equal(await page.getByRole("button", { name: forbidden }).count(), 0);
      assert.doesNotMatch(section, new RegExp(forbidden));
    }

    await shootAt(page, "machine-lease-detail", "lease-timeout-escalated-light-1440");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("未到时限的挂靠不带超时标记（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableTimeoutScene(page);
    await openLease(page, "已断线的旧款 MacBook Pro");

    const pending = leaseRow(page, "已断线的旧款 MacBook Pro");
    assert.equal((await pending.getByTestId("lease-state").innerText()).trim(), "挂靠中");
    assert.equal(
      await pending.locator("[data-timeout-phase]").getAttribute("data-timeout-phase"),
      "none",
    );
    const pendingText = await pending.innerText();
    assert.match(pendingText, /发布公告 Crew（Crew） · 指定 Agent 文档 Agent/);
    assert.doesNotMatch(pendingText, REMOVED_COPY);
    assert.doesNotMatch(pendingText, /超时|等待|空闲/);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("没有活跃挂靠的租约不呈现挂靠行与超时事实（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableEscrowScene(page);
    await openLease(page, "刚唤醒的 Mac Studio");

    const held = leaseRow(page, "刚唤醒的 Mac Studio");
    await held.waitFor();
    assert.equal((await held.getByTestId("lease-state").innerText()).trim(), "持有中");
    assert.equal(await held.locator("[data-timeout-phase]").count(), 0);
    assert.equal(await held.locator('[data-testid^="lease-escrow-"]').count(), 0);
    assert.doesNotMatch(await held.innerText(), /超时/);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("挂靠超时提醒在 Chat 里是一条消息，不像按钮（light 1440px）", async () => {
  const { context, page, errors } = await open({
    width: 1440,
    height: 1000,
    colorScheme: "light",
    scene: "chat-messages",
  });
  try {
    const notice = page.locator('[data-testid="message-item"]').filter({ hasText: "【挂靠超时】" });
    await notice.waitFor();
    assert.equal((await notice.getByTestId("message-sender").innerText()).trim(), "挂靠超时提醒");
    const text = await notice.innerText();
    assert.match(text, /已经超过 30 分钟/);
    assert.match(text, /不触发唤醒/);
    assert.doesNotMatch(text, /自动接续/);
    assert.equal(await notice.locator("a").count(), 0);
    assert.equal(await notice.locator("button").count(), 0);
    assert.equal(await notice.getByTestId("message-notice").count(), 0);
    assert.equal(await notice.getByTestId("message-run-links").count(), 0);
    assert.equal(await notice.locator('[data-testid="message-history-badge"]').count(), 0);

    await notice.scrollIntoViewIfNeeded();
    await shoot(page, "chat-timeout-message-light-1440");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

await check("窄屏下租约行不溢出、状态标签不拆词（light 390px）", async () => {
  const { context, page, errors } = await open({
    width: 390,
    height: 900,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableTimeoutScene(page);
    await openLease(page, "工作室 Mac mini");
    await page.getByTestId("lease-state").first().waitFor();
    const over = await overflow(page);
    assert.ok(over <= 1, `横向溢出 ${over}px`);
    const overflowed = await contentColumnOverflow(page);
    assert.ok(overflowed.scroll <= 1, `租约页横向滚动 ${overflowed.scroll}px`);
    assert.ok(overflowed.ink <= 1, `租约行溢出内容列 ${overflowed.ink}px`);
    const layout = await leaseStatusLayout(page);
    assert.match(layout.text, /超时未处理/, `状态位是「${layout.text}」`);
    assert.equal(layout.labelLines, 1, `状态标签被折成 ${layout.labelLines} 行`);
    assert.ok(layout.stateScroll <= 1, `状态位横向溢出 ${layout.stateScroll}px`);
    assert.ok(layout.stateOverflow <= 1, `状态位超出内容列 ${layout.stateOverflow}px`);
    assert.ok(
      Math.abs(layout.leftGutter - layout.rightGutter) <= 2,
      `左右留白不对称（左 ${layout.leftGutter}px，右 ${layout.rightGutter}px）`,
    );
    await shootAt(page, "machine-lease-detail", "lease-timeout-facts-light-390");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }

  const escalated = await open({
    width: 390,
    height: 900,
    colorScheme: "light",
    scene: "machines",
  });
  try {
    await enableTimeoutScene(escalated.page);
    await openLease(escalated.page, "刚唤醒的 Mac Studio");
    await escalated.page.getByTestId("lease-state").first().waitFor();
    const layout = await leaseStatusLayout(escalated.page);
    assert.match(layout.text, /已升级给人类/, `状态位是「${layout.text}」`);
    assert.equal(layout.labelLines, 1, `状态标签被折成 ${layout.labelLines} 行`);
    assert.ok(layout.stateScroll <= 1, `状态位横向溢出 ${layout.stateScroll}px`);
    const overflowed = await contentColumnOverflow(escalated.page);
    assert.ok(overflowed.scroll <= 1, `租约页横向滚动 ${overflowed.scroll}px`);
    assert.ok(overflowed.ink <= 1, `租约行溢出内容列 ${overflowed.ink}px`);
    await shootAt(escalated.page, "machine-lease-detail", "lease-timeout-escalated-light-390");
    assert.deepEqual(escalated.errors, []);
  } finally {
    await escalated.context.close();
  }
});

await check("深色主题下超时事实与提醒都可读（dark 1200px）", async () => {
  const machine = await open({
    width: 1200,
    height: 1000,
    colorScheme: "dark",
    scene: "machines",
  });
  try {
    await enableTimeoutScene(machine.page);
    await openLease(machine.page, "工作室 Mac mini");
    const darkLayout = await leaseStatusLayout(machine.page);
    assert.match(darkLayout.text, /超时未处理/, `深色图的状态位是「${darkLayout.text}」`);
    await shootAt(machine.page, "machine-lease-detail", "lease-timeout-facts-dark-1200");
    assert.deepEqual(machine.errors, []);
  } finally {
    await machine.context.close();
  }

  const chat = await open({
    width: 1200,
    height: 1000,
    colorScheme: "dark",
    scene: "chat-messages",
  });
  try {
    const notice = chat.page
      .locator('[data-testid="message-item"]')
      .filter({ hasText: "【挂靠超时】" });
    await notice.scrollIntoViewIfNeeded();
    await shoot(chat.page, "chat-timeout-message-dark-1200");
    assert.deepEqual(chat.errors, []);
  } finally {
    await chat.context.close();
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
