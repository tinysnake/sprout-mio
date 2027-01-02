// 迁移后的真实导航契约：`/` 与 `/projects` 分发到 Project Chats，Project 事实在 Settings，
// 成员页是 `/projects/<id>/members`，登出与身份在 account-menu 弹层里。
export const PROJECT_CHATS = /^\/projects\/(prj_[0-9a-f]{8,16})\/chats$/;

export function chatInspectorPath(chatPath) {
  return `${chatPath}?info=1`;
}

export async function navigate(page, path) {
  await page.goto(new URL(path, new URL(page.url()).origin).toString(), {
    waitUntil: "domcontentloaded",
  });
}

export function projectBase(page) {
  const id = new URL(page.url()).pathname.split("/")[2] ?? "";
  if (!/^prj_[0-9a-f]{8,16}$/.test(id)) throw new Error(`不是 Project URL：${page.url()}`);
  return { id, path: `/projects/${id}`, chatsPath: `/projects/${id}/chats` };
}

// 输入区是 contenteditable 的富文本编辑器，没有 value 可读，草稿只能从 DOM 文本取。
export async function readDraft(page, testId = "message-input") {
  const editor = page.getByTestId(testId);
  await editor.waitFor();
  return (await editor.textContent()) ?? "";
}

export async function waitForChats(page) {
  // 单 Project 会在 /projects 直接分发到项目入口（经 Inbox 未读判定后落到 Inbox 或 Chats）；多 Project 时停在列表。
  await page.waitForFunction(
    () =>
      /^\/projects\/prj_[0-9a-f]{8,16}\/chats$/.test(location.pathname) ||
      document.querySelector('[data-testid="project-list"]') !== null,
    null,
    { timeout: 20000 },
  );
  if (new URL(page.url()).pathname === "/projects") {
    const seeded = page.locator('[data-testid="project-item"]').filter({
      has: page.locator('[data-testid="project-item-name"]', { hasText: /^我的项目$/ }),
    });
    const target =
      (await seeded.count()) > 0
        ? seeded.first()
        : page.locator('[data-testid="project-item"]').first();
    await target.locator("a").click();
    await page.waitForURL((url) => PROJECT_CHATS.test(url.pathname), { timeout: 20000 });
  }
  await page.waitForSelector('[data-testid="chat-list-content"]', { timeout: 20000 });
  return projectBase(page);
}

export async function currentProjectName(page) {
  return (await page.textContent('[data-testid="project-selector"]'))?.trim() ?? "";
}

export async function openCreateDialog(page) {
  await page.click('[data-testid="project-selector"]');
  await page.click('[data-testid="new-project-trigger"]');
  await page.waitForSelector('[data-testid="project-name-input"]', { timeout: 20000 });
}

export async function createProject(page, { name, description }) {
  await openCreateDialog(page);
  await page.fill('[data-testid="project-name-input"]', name);
  if (description !== undefined) {
    await page.fill('[data-testid="project-description-input"]', description);
  }
  const previousProjectId = new URL(page.url()).pathname.split("/")[2];
  await page.click('[data-testid="project-submit"]');
  await page.waitForURL(
    (url) => {
      const match = PROJECT_CHATS.exec(url.pathname);
      return match !== null && match[1] !== previousProjectId;
    },
    { timeout: 20000 },
  );
  const project = await waitForChats(page);
  // 创建成功后选择器必须收起，否则弹层会盖住新 Project 的页面。
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-testid="new-project-trigger"]', {
    state: "detached",
    timeout: 20000,
  });
  return project;
}

export async function readProjectFacts(page) {
  await page.waitForSelector('[data-testid="project-settings-id"]', { timeout: 20000 });
  return page.evaluate(() => {
    const text = (testId) =>
      document.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim();
    const value = (testId) => document.querySelector(`[data-testid="${testId}"]`)?.value;
    return {
      id: text("project-settings-id"),
      createdAt: document
        .querySelector('[data-testid="project-settings-created-at"] time')
        ?.getAttribute("datetime"),
      requestId: text("project-settings-request-id"),
      name: value("project-edit-name"),
      description: value("project-edit-description"),
    };
  });
}

export async function openAccountMenu(page) {
  await page.click('[data-testid="account-menu"]');
  await page.waitForSelector('[data-testid="session-email"]', { timeout: 20000 });
}

export async function sessionEmail(page) {
  await openAccountMenu(page);
  const email = (await page.textContent('[data-testid="session-email"]'))?.trim() ?? "";
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-testid="session-email"]', {
    state: "detached",
    timeout: 20000,
  });
  return email;
}

export async function signOut(page) {
  await openAccountMenu(page);
  await page.click('[data-testid="sign-out"]');
  await page.waitForURL((url) => url.pathname === "/login", { timeout: 20000 });
}

/**
 * 客户端导航期间右栏会短暂保留上一条对话（revalidate 还没回来时 React 仍渲染旧数据），
 * 这时直接读右栏文本可能拿到**上一条对话**的值。右栏用 `data-chat-id` 声明自己属于
 * 哪条对话，等它落到目标 Chat 再读，几个值就一定同源。传 chat 路径或裸 chat id 都可以。
 */
export async function waitForRailChat(page, chatPathOrId) {
  const chatId = String(chatPathOrId).split("/").pop();
  if (!chatId) throw new Error(`右栏期望的 Chat id 缺失：${JSON.stringify(chatPathOrId)}`);
  await page.waitForSelector(`[data-testid="chat-details"][data-chat-id="${chatId}"]`, {
    timeout: 20000,
  });
  return chatId;
}

// Project Info Hub 在 Settings 的折叠区，先通过真实点击展开再读事实。
export async function openProjectInfoHub(page) {
  const panel = page.locator('[data-testid="info-hub-project-agents"]');
  if (await panel.isVisible()) return;
  await page.getByTestId("project-info-hub-toggle").click();
  await panel.waitFor({ state: "visible", timeout: 20000 });
}
