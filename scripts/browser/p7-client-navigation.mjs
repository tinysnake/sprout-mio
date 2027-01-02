import { runProduction, pass, assert } from "./p7-client-harness.mjs";
await runProduction(async ({ page, context, base, seeded: s, login, directory }) => {
  const waitTitle = (expected) =>
    page.waitForFunction((value) => document.title === value, expected, { timeout: 5000 });
  const icons = page.locator('link[rel="icon"]');
  assert.equal(await icons.count(), 2);
  assert.equal(await icons.nth(0).getAttribute("href"), "/icons/icon-192.png");
  assert.equal(await icons.nth(1).getAttribute("href"), "/icons/icon-512.png");
  for (const href of ["/icons/icon-192.png", "/icons/icon-512.png"]) {
    const response = await page.request.get(base + href);
    assert.equal(response.status(), 200, href);
    assert.match(response.headers()["content-type"] ?? "", /image\/png/, href);
  }
  await waitTitle("Management");
  pass("favicon_and_management_title");
  const targets = [
    [`/projects/${s.projectId}/settings`, "P7 深链 Project", `Project settings-${s.projectName}`],
    [`/agents/${s.agentId}`, "P7 Agent", "P7 Agent"],
    [`/machines/${s.machineId}`, "P7 Machine", "P7 Machine"],
    [`/projects/${s.projectId}/tasks/${s.taskId}`, "P7 Task", `P7 Task-${s.projectName}`],
    [`/projects/${s.projectId}/chats/${s.dmId}?info=1`, "P7 Agent", `P7 Agent-${s.projectName}`],
    [`/projects/${s.projectId}/chats/${s.groupId}?info=1`, "P7 Group", `P7 Group-${s.projectName}`],
    [
      `/projects/${s.projectId}/chats/${s.channelId}?info=1`,
      "P7 Group",
      `P7 Group-${s.projectName}`,
    ],
  ];
  for (const [path, text, title] of targets) {
    const expectedPath = path.endsWith("/settings") ? `${path}?tab=general` : path;
    await page.goto(base + path, { waitUntil: "domcontentloaded" });
    await page.getByText(text, { exact: false }).first().waitFor();
    await waitTitle(title);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, expectedPath);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByText(text, { exact: false }).first().waitFor();
    await waitTitle(title);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, expectedPath);
    await page.goto(base + "/management", { waitUntil: "domcontentloaded" });
    await page.getByTestId("management-page").waitFor();
    await waitTitle("Management");
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.getByText(text, { exact: false }).first().waitFor();
    await waitTitle(title);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, expectedPath);
    await page.goForward({ waitUntil: "domcontentloaded" });
    await page.getByTestId("management-page").waitFor();
    await waitTitle("Management");
    pass("detail_direct_refresh_back_forward", { path, title });
  }
  await page.goto(base + `/projects/${s.projectId}`, { waitUntil: "domcontentloaded" });
  await page.waitForURL((url) => url.pathname === `/projects/${s.projectId}/chats`);
  await page.getByTestId("chat-list-content").waitFor();
  await waitTitle(`Chats-${s.projectName}`);
  pass("project_root_redirects_to_chats", { projectId: s.projectId });
  const contextTargets = [
    [
      `/machines/${s.machineId}?projectId=${s.projectId}`,
      "machine-detail-name",
      `P7 Machine-${s.projectName}`,
    ],
    [
      `/machines/${s.machineId}/lease?projectId=${s.projectId}`,
      "machine-lease-page",
      `P7 Machine-${s.projectName}`,
    ],
    [
      `/agents/${s.agentId}?fromProjectId=${s.projectId}&fromChatId=${s.dmId}`,
      "agent-detail-back-to-chat",
      `P7 Agent-${s.projectName}`,
    ],
  ];
  for (const [path, testId, title] of contextTargets) {
    await page.goto(base + path, { waitUntil: "domcontentloaded" });
    await page.getByTestId(testId).waitFor();
    await waitTitle(title);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, path);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId(testId).waitFor();
    await waitTitle(title);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, path);
    await page.goto(base + "/management", { waitUntil: "domcontentloaded" });
    await page.getByTestId("management-page").waitFor();
    await waitTitle("Management");
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.getByTestId(testId).waitFor();
    await waitTitle(title);
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, path);
    await page.goForward({ waitUntil: "domcontentloaded" });
    await page.getByTestId("management-page").waitFor();
    await waitTitle("Management");
    pass("context_deep_link_refresh_back_forward", { path, title });
  }
  for (const width of [1440, 980, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(base + "/management", { waitUntil: "domcontentloaded" });
    const management = page.getByTestId(width <= 900 ? "mobile-management" : "nav-management");
    await management.waitFor({ state: "visible" });
    assert.equal(await management.getAttribute("href"), "/management");
    await management.click();
    await page.getByRole("heading", { name: "服务与数据", exact: true }).waitFor();
    await page.getByRole("heading", { name: "账号与外观", exact: true }).waitFor();
    const nav =
      width <= 900
        ? page.getByTestId("mobile-primary-nav")
        : page.locator('nav[aria-label="一级导航"]');
    assert.equal(await nav.getByRole("link", { name: "Agents", exact: true }).count(), 1);
    assert.equal(await nav.getByRole("link", { name: "Machines", exact: true }).count(), 1);
    assert.equal(await nav.getByRole("button", { name: "Projects", exact: true }).count(), 1);
    assert.equal((await page.locator("body").innerText()).includes("未实现"), false);
    await management.focus();
    assert.equal(await management.evaluate((node) => node === document.activeElement), true);
    for (const theme of ["dark", "light"]) {
      const option = page.getByTestId("management-page").getByTestId(`theme-option-${theme}`);
      if ((await option.getAttribute("data-checked")) !== "true") await option.click();
      assert.equal(await option.getAttribute("data-checked"), "true");
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await page.screenshot({ path: `${directory}/management-${width}-${theme}.png` });
    }
    pass("four_navigation_theme_keyboard_no_overflow", { width });
    for (const [name, path] of [
      ["Agents", "/agents"],
      ["Machines", "/machines"],
    ]) {
      await nav.getByRole("link", { name, exact: true }).click();
      await page.waitForURL(base + path);
      await waitTitle(name);
      await page.getByTestId(width <= 900 ? "mobile-management" : "nav-management").click();
      await page.getByTestId("management-page").waitFor();
    }
    const projects = nav.getByRole("button", { name: "Projects", exact: true });
    await projects.click();
    if (width > 900 && (await projects.getAttribute("aria-expanded")) === "false")
      await projects.click();
    await page
      .getByTestId("project-submenu")
      .getByRole("link", { name: "Chats", exact: true })
      .click();
    await page.waitForURL((url) => /\/projects\/[^/]+\/chats$/.test(url.pathname));
    pass("four_primary_entries_are_operable", { width });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  let documents = 0;
  const countDocument = (request) => {
    if (request.resourceType() === "document") documents += 1;
  };
  page.on("request", countDocument);
  const marker = () => page.evaluate(() => window.__sproutNavigationMarker ?? null);
  await page.goto(base + `/projects/${s.projectId}/chats`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("chat-list-content").waitFor();
  for (const [name, pattern] of [
    ["Tasks", /\/tasks$/],
    ["Members", /\/members$/],
    ["Chats", /\/chats$/],
  ]) {
    await page.evaluate(() => {
      window.__sproutNavigationMarker = "kept";
    });
    documents = 0;
    await page.getByTestId("project-submenu").getByRole("link", { name, exact: true }).click();
    await page.waitForURL((url) => pattern.test(url.pathname));
    await waitTitle(`${name}-${s.projectName}`);
    assert.equal(documents, 0, `${name} 站内跳转触发整页重新加载`);
    assert.equal(await marker(), "kept", `${name} 站内跳转丢失页面状态`);
    pass("in_app_navigation_stays_client_side", { name });
  }
  await page
    .getByTestId("project-submenu")
    .getByRole("link", { name: "Tasks", exact: true })
    .click();
  await page.waitForURL((url) => url.pathname.endsWith("/tasks"));
  const card = page.locator('[data-testid^="task-card-"]').first();
  if ((await card.count()) > 0) {
    await page.evaluate(() => {
      window.__sproutNavigationMarker = "kept";
    });
    documents = 0;
    await card.click();
    await page.waitForURL((url) => /\/tasks\/tsk_/.test(url.pathname));
    await waitTitle(`P7 Task-${s.projectName}`);
    assert.equal(documents, 0, "Task 卡片跳转触发整页重新加载");
    assert.equal(await marker(), "kept");
    documents = 0;
    await page.getByTestId("task-detail-back").click();
    await page.waitForURL((url) => url.pathname.endsWith("/tasks"));
    await waitTitle(`Tasks-${s.projectName}`);
    assert.equal(documents, 0, "返回 Tasks 触发整页重新加载");
    assert.equal(await marker(), "kept");
    pass("task_card_and_back_stay_client_side");
  }
  page.off("request", countDocument);
  const target = targets[4][0];
  await context.clearCookies();
  await page.goto(base + target, { waitUntil: "domcontentloaded" });
  await page.locator('input[name="email"]').waitFor();
  await waitTitle("登录");
  assert.equal(new URL(page.url()).pathname, "/login");
  assert.equal(new URL(page.url()).searchParams.get("next"), target);
  await login();
  await page.getByTestId("message-send").waitFor();
  await waitTitle(`P7 Agent-${s.projectName}`);
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, target);
  pass("login_restores_deep_target_and_query", { target });
  await context.clearCookies();
  await page.goto(base + "/login?next=https%3A%2F%2Fevil.example", {
    waitUntil: "domcontentloaded",
  });
  await waitTitle("登录");
  await login();
  await page.waitForURL(
    (url) =>
      url.pathname === "/projects" ||
      url.pathname === `/projects/${s.projectId}/chats` ||
      url.pathname === `/projects/${s.projectId}/inbox`,
    { timeout: 30000 },
  );
  assert.equal(new URL(page.url()).origin, base);
  pass("external_next_rejected");
  const invalid = [
    "/agents/agp_00000000",
    "/machines/mch_00000000",
    `/projects/${s.projectId}/tasks/tsk_00000000`,
    `/projects/${s.projectId}/chats/cnv_00000000`,
    "/projects/prj_00000000/settings",
    `/machines/mch_00000000/lease?projectId=${s.projectId}`,
    "/this-page-does-not-exist",
  ];
  for (const path of invalid) {
    await page.goto(base + path, { waitUntil: "domcontentloaded" });
    await page
      .getByText(/不存在|已删除|格式|无权|找不到|无效/)
      .first()
      .waitFor();
    if (path === "/this-page-does-not-exist") await waitTitle("页面不存在");
    pass("invalid_or_deleted_target_explained", { path });
  }
});
