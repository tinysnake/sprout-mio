# Human review

真实 Sprout 应用的评审按[宿主环境](project-conventions.md#宿主环境)进行：助手用环境自带的 browser / preview 工具打开正在运行的真实页面，由 Human 在同一页面里体验并给出文字与截图反馈，助手修改并验证后再回到同一页面复查。评审不再依赖仓库内的独立预览服务或第三方评审 CLI。

章节收尾时的最终评审同样走这条路径：集成完成后由 Human 看真实页面再给结论，顺序与方案选择的分工见[页面设计与实现的分工](project-conventions.md#页面设计与实现的分工)。

## 启动

应用需要已经启动（`pnpm dev`，默认 `http://localhost:3000`）。助手用宿主自带的 browser / preview 工具打开真实应用入口：

- 入口按用户描述或 `src/routes` 选择，接受 `/path` 或本机 / 内网 HTTP URL。
- 未指定入口且应用提供[开发登录](#开发登录)时用 `/dev-login`，否则从 `/login` 开始。
- 应用 origin 依次取 `APP_ORIGIN` 与仓库 `.env.local` / `.env` 的 `APP_ORIGIN`，最后使用 `http://localhost:3000`。
- 带参数的路由需选择已有数据；未登录时重定向到登录页属于正常应用行为。

通过局域网 / VPN 体验时，入口使用浏览设备也能访问的应用 hostname，例如 `http://192.168.1.10:3000/login`。用 `localhost` 打开后再把地址改成局域网地址会让远端设备的页面指向其自身 localhost。

## 开发登录

远程评审时手输长账号密码很麻烦。dev server 提供 `/dev-login`：用固定开发账号建会话，把会话 cookie 写在 303 响应里，浏览器一次往返就带着登录态落地，不需要知道或输入账号密码。

- 只在 dev server 生效。构建期 `import.meta.env.DEV` 为真才开放，生产构建（`pnpm build` / `pnpm start` 的产物）与验收库的 `/dev-login` 一律 404。
- 默认开启，可用 `DEV_LOGIN_ENABLED=false` 关掉（例如把 dev server 暴露在不信任的网络里）。
- 账号由 `DEV_LOGIN_EMAIL`（默认 `dev@sprout.test`）、`DEV_LOGIN_NAME`（默认「开发评审」）、`DEV_LOGIN_PASSWORD`（默认 `sprout-dev-login`）决定。空库首次访问会走管理员初始化并播种默认 Project 与 Agent；实例已初始化时只把配置邮箱对应的已有账号密码对齐到配置值，不会创建第二个账号。想换身份就换一个独立测试库，不要复用人类自己注册的邮箱。
- 目标页面用 `?to=` 指定，只接受站内绝对路径（`/projects`、`/projects/prj_…/chats`），其他一律回到 `/`。
- 登录页在 dev server 上多出一个「用开发账号直接进入」的入口，点击等同打开 `/dev-login?to=/`；生产构建不渲染它。
- 会话是正常的 better-auth session，登出、`getSession`、限流与身份判定都走原有路径，没有旁路鉴权。

```bash
# 直接打开
open http://192.168.1.10:3000/dev-login?to=/projects
# 评审默认入口
open http://192.168.1.10:3000/dev-login
```

## 反馈与回写

1. 助手打开并交付真实页面入口，说明当前页面、URL、代码版本与视口尺寸。
2. Human 在页面中体验，用文字与截图给出反馈；需要定位时可用 DOM Capture 复制 ID / DOM path，或直接描述页面位置。
3. 助手读取反馈，结合页面状态与源码复现问题，在仓库组件中修正，并按项目规则验证。
4. 修好后回到同一页面复查，回复改动、验证结果与待确认项。修复自检通过与 Human 明确确认分别记录。

## 验证与证据

技术验证按[验证约定](verification.md)执行。页面评审记录保留截图、实际视口尺寸、代码版本与反馈处理结果，不依赖临时工具里的对话。
