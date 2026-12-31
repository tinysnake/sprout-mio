# 内置 Browser 与 CDP

目标是让 sprout 提供 environment 托管的 headless 浏览器。agent 通过 `browser_*` 工具操作页面和 CDP，用户可在 Chat 一侧查看并接管，不依赖用户桌面浏览器。

参考实现为 T3 Code 的 headless 分支，源码位于 `/home/snake/workspace/github-repos/t3code`。只移植 server 端 headless 子系统，不移植 Electron webview、桌面宿主、桌面预通道和桌面 cookie 导入。

## 已确认决定

- 浏览器属于 environment。每个 environment 自己运行 BrowserHost，不把远程环境的浏览器拉回中央服务器。
- BrowserHost 是独立版本的可选组件。worker 只带协议客户端、安装器、supervisor 和清理逻辑，不带 Playwright、CDP 业务代码和 Chromium。
- `sprout-worker init` 检测不到 BrowserHost 时询问用户是否安装。非交互场景保留显式参数，不阻塞自动部署。保留 `sprout-worker browser install` 和状态查询命令。
- 工具面与 T3 相同，统一把 `preview_*` 改成 `browser_*`。Playwright 与 CDP 按 T3 的实现层移植，不额外暴露裸 CDP 工具。
- 交互完整移植。Browser tab 放在聊天窗一侧，交互与布局参考 sprout-mio 的 workspace 文件浏览器，不放在右侧栏。页面实现前先产出 2 到 3 个 HTML 方案，由 Human 选定。
- container 和 remote_machine 不假定自带浏览器。没有 BrowserHost 的环境照常提供 shell、文件和进程能力，只报告 browser capability 不可用。

## 结构

### BrowserHost

BrowserHost 是运行在 environment 内的独立进程。它持有固定版本的 `chrome-headless-shell`、`playwright-core`、浏览器 context、tab、profile、Playwright 页面操作和 CDP 会话。它不监听公开调试端口，只接受经过认证的宿主控制通道。

每个 environment 维护一个 BrowserHost。server 侧的 BrowserBroker 按 `environmentId` 和 agent session 路由请求。BrowserHost 只负责该 environment 的浏览器进程和页面；agent 所有权、队列和 generation 在 server 侧裁决，再下发到 host。

BrowserHost 的安装介质和 Chromium 分开。BrowserHost 代码包由 sprout 构建并发布，server 提供带版本、平台、协议版本和 SHA-256 的清单。Chromium 使用固定版本，按操作系统和架构安装。目标环境缺少系统库时报告明确诊断，不静默安装系统包。

### Tab 与控制权

server 内存中维护 tab 会话，不把 tab 持久化为数据库业务对象。一个 tab 至少包含：

- `tabId`
- `environmentId` 与所属 Chat、agent session
- URL、标题、加载状态和 viewport
- owner，取值为 agent session 或 human
- 单 tab 动作队列
- generation 和应用实例的 `serverEpoch`
- profile 与 isolationKey

同 tab 的 agent 动作串行。snapshot 和查看不夺取控制权。人类接管时 generation 递增，旧动作失效。server 或 BrowserHost 重启后替换 `serverEpoch`，旧引用不能绑定到新进程。并行子 agent 默认各自开新 tab，不复用其他 agent 的 tab。

### 工具面

工具名使用 `browser_` 前缀，与 T3 的 `preview_*` 一一对应。

`browser_status`、`browser_open`、`browser_dialog`、`browser_navigate`、`browser_resize`、`browser_set_appearance`、`browser_snapshot`、`browser_act`、`browser_evaluate`、`browser_wait_for`、`browser_recording_start`、`browser_recording_stop`、`browser_list`、`browser_close`。

agent 请求沿用 sprout remote tool 流程，身份和 Project 由 run grant 注入，工具参数不携带可伪造的 Project 或 Chat 身份。授权里带 browser capability。项目设置可以关闭 browser capability，关闭时工具不注册，网关也拒绝请求。

### 安全边界

- 只启动 sprout 管理的浏览器二进制，不使用系统 Chrome，不读取桌面 profile。
- 本机和 remote_machine 保持 Chromium sandbox，拒绝 root 运行；container 单独验证容器边界内的启动策略。
- 拒绝非 web 协议。允许 loopback 访问环境内开发服务，也允许内网与链路本地地址，不按地址类型拦截浏览器出网。
- URL、工具参数、安装清单、checksum 和沙箱参数在边界校验。
- 截图、可访问性树、控制台和网络诊断都有大小上限。密码字段掩码，`data:` URI 载荷不进入快照。
- BrowserHost 进程、context、profile 和录制文件归 environment 生命周期管理；环境释放和 runtime 停止时不得留下进程或临时文件。

### Container BrowserHost 布局与能力约定

容器内 BrowserHost 固定在 `/opt/sprout-browser` 提供，不改写用户镜像，也不在运行时下载。两种供给方式共用同一布局：

- 固定 digest 镜像在 `/opt/sprout-browser` 直接包含 BrowserHost、固定版本 Chromium 和 Node 运行时。
- 预装载命名 Docker volume 以只读方式挂载到 `/opt/sprout-browser`。项目容器设置 `container.browserVolume` 只接受本地 Docker 命名卷（`sprout.browser=true`、`sprout.browser.protocol=1` label，`local` driver），拒绝宿主路径、bind mount 和任意额外挂载。
- `/opt/sprout-browser/metadata.json` 声明 `schemaVersion: 1`、`protocolVersion`、`platform: "linux"`、`arch`（`x64`/`arm64`）、与 server 一致的 `hostVersion`、固定版本 `browserVersion`，以及 `paths` 下安全相对路径 `node`、`entry`、`executable`。三个路径必须位于根内，且对容器 uid 可读/可执行；根目录还需提供 `node_modules/playwright-core`（与 BrowserHost 包内的运行时依赖一致）。
- capability 探测在启动 BrowserHost 前校验容器状态、镜像、可选 volume、容器架构、metadata、协议版本、平台、版本和文件权限；任一项不满足返回 `unavailable` 与原因，不启动 BrowserHost，也不回退到宿主机。
- BrowserHost 通过 `docker exec -i` 在容器内以容器 uid 启动，runtime/profile 根固定在容器临时目录 `/tmp/sprout-browser/<environmentId>`，使用容器内显式 executable 路径和 `--no-install`。容器已配置只读根、非 root、`--cap-drop ALL` 与 `no-new-privileges`，无法依赖嵌套 Chromium sandbox，因此容器内以 `--sandbox-disable` 启动，由容器边界承担隔离；容器默认网络为 `egress`（可显式设为 `none`），容器内 `environment-port` 目标解析为 `http://localhost:<port>`。`/tmp` 使用 `256m` tmpfs，容纳 BrowserHost profile、下载和最长 50 MiB 的录制文件。
- 容器释放、Broker 关闭和 server 关闭都停止 `docker exec`、终止容器内 BrowserHost/Chromium 进程并删除临时 runtime 根；`keep` 策略保留容器时同样清理。

## 交付单元

每个单元单独提交，并在进入下一单元前完成自己的验证。

### PR 1 browser contracts

建立 `src/contracts/browser*.ts` 和纯函数 URL 策略。把 T3 的 `previewAutomation.ts`、`preview.ts`、`browserProfile.ts` 和 shared URL 逻辑移植成 Zod 契约并改名为 Browser。保留 T3 的限制、操作、错误分类、control reason、viewport 预设和录制限制。加入 environment、Chat、agent session、generation 和 `serverEpoch` 字段。定义 BrowserHost capability、安装清单和宿主协议的基础消息。

验证契约解析、URL 规范化、协议拒绝、loopback 和私网分类、viewport 和 evaluate 限制、错误分类。此单元不启动浏览器。

### PR 2 BrowserHost core

构建独立的 `browser-host` 产物，包含 T3 的 `PreviewBrowser`、`PreviewBrowserHost`、`ServerBrowserContexts`、`ServerBrowserPage` 和 `ServerBrowser` 的 headless 部分。实现固定版本 Chromium、sandbox 诊断、共享浏览器进程、持久化和临时 context、导航、快照、动作、evaluate、waitFor、对话框、上传下载、录制和页面级 CDP 会话。

本机 provider 通过 supervisor 启动该进程并接入 runtime。改用 sprout 的 `Clock`、日志、runtime 根目录和 `AppResult` 错误映射。Playwright 转为运行时依赖，固定浏览器版本。

验证使用真实 `chrome-headless-shell` 和真实测试页面。覆盖启动和退出、上下文隔离、沙箱和缺库诊断、snapshot 掩码、严格定位器、动作、evaluate、CDP、上传下载、录制和残留进程检查。

PR 2 对 PR 3 / PR 5 的交接：产物是 `dist/browser-host/main.js` 与包含 `main.js` 和 `node_modules/playwright-core` 的 `dist/browser-host/host.zip`（`pnpm browser-host:build`），只通过父进程 stdio JSONL 通信，消息为 `hello` / `setup` / `response` 请求协议与 `request` / `shutdown` 客户端协议；本地 supervisor 客户端位于 `src/server/browser-host-supervisor.ts`。启动参数和 env 包括 `--environment-id` / `SPROUT_ENVIRONMENT_ID`、`--runtime-root` / `SPROUT_BROWSER_HOST_RUNTIME_ROOT`、`--executable` / `SPROUT_BROWSER_HOST_EXECUTABLE`（测试与安装器显式路径）、`--sandbox-disable` / `SPROUT_BROWSER_SANDBOX=0`、`--no-install` / `SPROUT_BROWSER_HOST_NO_INSTALL=1`、`--host-version`、`--server-epoch`。默认 runtime 根为 `<SPROUT_ENVIRONMENT_ROOT>/<environmentId>/browser`。PR 5 实现设置诊断中的 `sprout-worker browser setup` 命令（不得用 sudo 或安装系统包；只能使用 sprout runtime 目录内安装的固定版本 chrome-headless-shell 与宿主用户权限可完成的配置）；root 用户启动时除非显式 `SPROUT_BROWSER_SANDBOX=0` 否则拒绝沙箱启动，缺库与 AppArmor userns 限制返回对应 `setup.need`。

### PR 3 Browser session service

实现 server 侧 BrowserBroker、tab 管理、所有权队列、generation 和 `serverEpoch`，以及画面帧和事件通道。移植 T3 `PreviewManager`、`SessionControl`、`PreviewAgentActivity`、`PreviewAutomationBroker` 的服务部分，适配为 environment 路由。画面和输入传输先做 SSE 加 POST 与 WebSocket 的最小原型，再按结果接入，不复用 `/api/events` 变更流。

验证并发 agent 隔离、同 tab 串行、人类接管后旧动作被拒、重启后旧 tab 失效、空闲回收、断连清理和真实画面帧到达客户端。

### PR 4 Agent tools and capability

增加 `browser_*` 工具契约、remote call 类型、server handler、extension 注册和 run grant capability。截图以 Pi image content block 返回。项目级开关关闭时不注册工具并在网关拒绝。按 T3 的字段和文案移植工具描述与错误提示，只改名为 `browser_`。

验证真实 sprout agent run 操作本地开发服务，完成打开、snapshot、点击、读取变化和关闭。验证关闭 capability 后的拒绝，以及并行子 agent 的 tab 隔离。

### PR 5 Worker BrowserHost 安装与监督

worker 增加 BrowserHost capability 探测、安装清单下载、checksum 校验、版本目录、进程监督、健康上报和清理。增加 `sprout-worker browser install`、`sprout-worker browser status` 和手动修复命令。`sprout-worker init` 在检测不到 BrowserHost 且处于交互式终端时询问是否安装，增加显式非交互参数。安装失败不撤销 worker 注册，只报告 browser unavailable 和原因。

远程机器通过 worker 在 environment 内启动 BrowserHost，控制通道复用认证的 worker 连接或独立认证通道。Chrome 包不进入 worker 主产物。验证 worker 产物体积不包含浏览器内核和 Chromium，真实 Linux/macOS 远程机器可安装、启动、操作、升级和卸载，确认失败后无残留进程和网络端口。

### PR 6 Container BrowserHost

container provider 增加 browser capability 检测。支持带 BrowserHost 和 Chromium 的固定 digest 镜像或预装载命名卷，不修改任意已有镜像，容器默认网络为 `egress`（可显式设为 `none`）。验证容器内开发服务可访问，容器释放后进程、volume 内临时 profile 和端口无残留。验证 environment 内浏览器不能读取宿主机不应暴露的内容。

### PR 7 Chat 一侧 Browser 面板

先提供 2 到 3 个 HTML 方案给 Human 选择。按选定方案移植 T3 web 面板完整交互，放在 Chat 一侧，参考 `src/components` 中 workspace 文件浏览器的布局方式和交互。包括地址栏、加载状态、帧显示、viewport 和外观、对话框、上传下载、Take control、录制和元素选择。先实现只读查看，再接交互控制，两个步骤各自验证。

验证真实页面打开、帧刷新、输入点击、接管归还、对话框、文件选择、录制和刷新恢复。页面变更由 Human 评审后再合并。

### PR 8 收尾与全链路证据

补齐 feature map、验证脚本和决策记录。跑真实 agent、真实 BrowserHost、真实 Chromium、真实本地服务和至少一个真实远程或容器环境。检查完整 `pnpm verify`、残留进程、文档和默认配置。

## 依赖

PR 1 阻塞 PR 2 到 PR 8。PR 2 阻塞 PR 3、PR 5 和 PR 6。PR 3 阻塞 PR 4 和 PR 7。PR 4 阻塞 PR 7 的交互验证。PR 5 与 PR 4 可并行，PR 6 依赖 PR 5 的安装器和 host 协议，PR 7 依赖 PR 3、PR 4。
