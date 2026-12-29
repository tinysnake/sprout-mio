# 内置 Browser

## Sub-features

- Agent 通过 `browser_status`、`browser_open`、`browser_navigate`、`browser_snapshot`、`browser_act`、`browser_evaluate` 等工具操作 environment 里的 headless 浏览器，覆盖导航、输入点击、上传、原生对话框、viewport、外观、元素选择、录制和关闭。
- Agent 的工具调用沿用 run grant 与 browser capability；项目关闭 browser capability 时工具不注册、网关拒绝请求。
- 用户在 Chat 的右栏「浏览器」页签查看实时画面，接管控制后做与 Agent 相同的操作，交还控制后 Agent 可继续动作。
- 桌面端最大化浏览器时隐藏中间 Chat 详情并保留左侧 Chat 列表；还原后回到「会话详情」。窄屏为单页布局。
- 独立 BrowserHost 版本、固定 Chromium 与 worker 侧安装器：`sprout-worker init --install-browser`、`sprout-worker browser status/install/setup`。
- 本地、remote_machine 与 container 三种 environment 的浏览器路由；没有 BrowserHost 的环境报告 browser capability 不可用，但 shell、文件与进程能力不受影响。

## How to get to it (user POV)

- 打开任意 Project 的 Chat，右栏切到「浏览器」，对应深链为 `/projects/<projectId>/chats/<chatId>?info=1&pane=browser`。
- 尚未有标签页时点「打开新标签页」。浏览器默认不交给用户控制；点「接管控制」后可编辑地址栏、点击画面、输入、上传、处理弹窗、选元素、录制和切 viewport。
- 顶栏可点最大化图标隐藏中间 Chat 详情，再点一次还原。
- Agent 侧从 run 的 browser 工具面进入；工具名和输入契约在 `src/contracts/browser-tools.ts`，前程是 run 持有带 browser capability 的 remote tool grant。
- 环境缺少 BrowserHost 时，在 worker 机器运行 `sprout-worker browser status` 查看诊断，`sprout-worker browser install` 安装，`sprout-worker browser setup` 修复 runtime 目录权限与固定浏览器配置。交互式 `sprout-worker init` 检测不到 BrowserHost 时会询问是否安装；非交互部署使用 `--install-browser`。

## Driving it with Playwright and verify scripts

- 入口脚本：`scripts/verify/builtin-browser.sh`。它执行 `node scripts/verify/prepare.mjs server`，断言 `dist/browser-host/main.js` 存在，启动独立生产服务、独立 SQLite 数据库、PI 数据目录和 environment 根目录，再用 `scripts/browser/browser-panel-flow.mjs` 驱动真实页面。
- 依赖：`playwright` 的 Chromium 可执行文件。`scripts/browser/browser-panel-flow.mjs` 通过 `auth-flow.mjs` 在空白实例上初始化管理员，创建 Agent、成员和 DM，打开生产页面的浏览器页签。
- gate 设置 `SPROUT_BROWSER_HOST_EXECUTABLE` 为 Playwright Chromium 路径，并设置 `SPROUT_BROWSER_SANDBOX=0` 以便在容器/CI 中启用 Chromium。fixture 在 `127.0.0.1` 随机端口提供固定定位的输入框、按钮、文件输入和 prompt 按钮。
- 可观察断言：空白标签页不夺控制；接管后地址导航到 fixture；画面内输入 `hello`、点击 Apply 得到 `CLICK:hello`；文件选择器上传后得到 `OUT:file:flow-upload.txt`；prompt 输入 `Ada` 在轮询后保留并得到 `OUT:prompt:Ada`；选元素得到 `h1`；深色外观保持；录制停止后提示保存 `.mp4`；预设 viewport 生效且切回自适应会 resize；最大化隐藏 Chat detail 并保留 Chat list，还原后显示会话详情。证据在 `.verify/builtin-browser/run.*/evidence/`。
- 已准备生产服务时可直接运行 driver：`BASE_URL=<隔离实例地址> SPROUT_UI_EVIDENCE_DIR=<证据目录> SPROUT_BROWSER_HOST_EXECUTABLE=<chromium> node scripts/browser/browser-panel-flow.mjs`。生产实例没有 `/dev-login`，driver 会走管理员初始化/登录表单。
- 单元与领域测试入口：`pnpm exec vp test run tests/browser-contracts.test.ts tests/browser-url.test.ts tests/browser-host-core.test.ts tests/browser-host.integration.test.ts tests/browser-broker.test.ts tests/browser-tools.test.ts tests/browser-tools-gateway.test.ts tests/worker-browser-install.test.ts tests/worker-browser-supervisor.test.ts tests/worker-browser-routing.test.ts tests/worker-browser-bundle.test.ts tests/container-browser.test.ts`。其中 `browser-host.integration.test.ts` 启动真实 BrowserHost 与真实 headless Chromium；`browser-tools-gateway.test.ts` 用确定的测试 host 验证 remote tool 授权和工具边界；`container-browser.test.ts` 用 fake-docker 验证容器供给、metadata、权限与清理。
- 验证命令都是可选的组合入口，不是每次改动都要全跑。改 UI 走 `builtin-browser.sh`；改协议或 host 走 contracts/host/broker/tools；改 worker 安装走 worker tests；改容器走容器测试并额外记录未在真实 Docker 上执行的情况。

## Gotchas

- 生产构建产物包含 `dist/browser-host/main.js` 与 `dist/browser-host/host.zip`；`prepare.mjs server` 把 `dist/browser-host/main.js` 列为 server 输出。直接运行 driver 或单独跑 host 集成测试前，如果缺失产物先运行 `pnpm browser-host:build` 或 `node scripts/verify/prepare.mjs server`。
- gate 用显式 Chromium 跳过首次自动安装；首次自动安装固定 `chrome-headless-shell` 依赖外部下载，默认超时 120 秒，不在 gate 断言中。网络受限或被截断时先看 host log 与 `sprout-worker browser status`。
- root 用户或容器中必须显式设置 `SPROUT_BROWSER_SANDBOX=0`；普通本机用户应保留 Chromium sandbox。缺系统库或 AppArmor 限制时状态不是 ready，不要把它误判成下载失败。
- 真实远端机器和真实 Docker 容器未在当前验证机执行（本机没有 Docker 和可用远端主机）。相关边界由容器测试的 fake-docker 路径、remote host 客户端测试和本地真实 host 走查覆盖，报告必须写明这个缺口。
- `?info=1&pane=browser` 在桌面端依赖侧栏持久化；窄屏没有持久右栏，需从页面内入口进入。刷新后标签页从 server 内存重建，旧 `btb_` 引用在 server 重启后失效。
- 页面输入、点击与文件上传依赖画面坐标映射和接管控制。对话框关闭前不要发送键盘输入；录制文件在 environment runtime 目录，环境释放时清理。
- 上传、录制、下载受 host 上限约束；浏览器不提供裸 CDP 端口或任意协议访问。不要为测试方便打开系统 Chrome 或读取桌面 profile。
