# 内置浏览器：决策记录

状态：已实现并完成本地真实浏览器走查；远端机器与真实容器的浏览器链路仍留作环境验收。本文记录已确认的方向与执行者选择，界面呈现见 [Web UI 决策](web-ui-decisions.md)，入口和验证命令见[功能地图](feature-map/browser.md)。

## 用户要什么

让 sprout 自带一个由 environment 自己托管的 headless 浏览器。Agent 可以直接打开页面、操作页面并使用 Playwright 和页面级 CDP，不再依赖用户桌面上的 Chrome 或远程调试端口。用户能在 Chat 一侧看到实时画面、接管控制、处理弹窗与文件选择，并在不需要时把浏览器面板最大化。

## Human 确认的方向

- **浏览器属于 environment，而不是中央服务器或用户桌面。** 每个 environment 自己运行 BrowserHost；远程机器和 container 的浏览器留在各自环境里。
- **BrowserHost 是可单独安装的组件。** worker 只带协议客户端、安装器、supervisor 和清理逻辑，不带 Playwright、CDP 业务代码和 Chromium。
- **worker 初始化时询问是否安装 BrowserHost。** 检测不到时，交互终端询问；自动化部署可用显式参数跳过询问。`sprout-worker browser install`、`status`、`setup` 保留为手动命令。
- **工具面按 T3 的 headless 集合移植。** `preview_*` 一对一改成 `browser_*`；Playwright 与页面级 CDP 留在实现层，不额外暴露裸 CDP 工具。
- **交互完整移植，但布局放在 Chat 一侧。** 使用 Chat 的侧栏页签承载浏览器，参考工作区文件浏览器；Human 选定方案 B，即左侧保留 Chat 列表，浏览器占中间区域；最大化时隐藏中间 Chat 详情，只留 Chat 列表与浏览器；窄屏退化为单页。
- **只做 headless。** 不移植 T3 的 Electron webview、桌面宿主、桌面预通道和桌面 cookie 导入。

## 执行者选择（可改）

1. **一个 environment 一个 BrowserHost 进程。** host 持有固定版本 `chrome-headless-shell`、`playwright-core`、浏览器 context、tab、profile、Playwright 页面和页面级 CDP 会话。host 不监听公开调试端口，通过父进程 stdout/stdin 的认证 JSONL 协议与父进程通信。
2. **BrowserBroker 放在 server 内存里。** 它按 `environmentId` 和 agent session 路由请求，裁定所有权、队列、generation 和 `serverEpoch`。tab 不落数据库；server 重启后旧 tab 引用失效，需要重新打开。
3. **同 tab 的 agent 动作串行。** 人类接管时 generation 递增，旧 agent 动作返回失效错误。快照和查看不夺控制权。并行子 agent 默认各自开新 tab，不复用其他 agent 的 tab；agent 与 server 分别有 8 与 32 个 tab 上限。
4. **画面与输入用 SSE 加 POST。** `/api/browser/events` 推送会话、帧、状态和浏览器事件，POST 发送命令与输入。SSE 沿用 Chat 权限检查，没有 `project_environment` 行时回落到该 Project 的本地 environment。没有复用 `/api/events` 变更流。
5. **工具走既有 remote tool 流程。** `browser_*` 的 Project、Chat 和 run 身份由 grant 注入，参数不能伪造。browser capability 关闭时不注册工具，网关也拒绝浏览器请求。截图的 image block 与文本元数据分开；保存截图到文件时不重复返回 image block。
6. **只启动 sprout 管理的浏览器。** 不使用系统 Chrome，不读取桌面 profile。URL 仅允许 web 协议；拒绝非 web 协议，不按地址类型拦截浏览器出网。本机和 remote_machine 保留 Chromium sandbox，拒绝 root 直接运行；container 由容器边界隔离，仅在容器内显式关闭嵌套 sandbox。
7. **BrowserHost 安装物与 Chromium 分开。** BrowserHost 是带版本和 SHA-256 的 `host.zip`，内含 `main.js` 与 `playwright-core`；Chromium 用固定版本 manifest 按平台和架构下载。host 首次启动可自动安装固定的 headless shell；安装超时默认 120 秒，避免下载过程中被父进程提前杀掉。
8. **container 不修改用户镜像。** 浏览器运行时固定在 `/opt/sprout-browser`，来自固定 digest 镜像或预先准备好的 Docker 命名卷；启动前校验 metadata、协议版本、版本、平台、架构、文件权限和只读/非 root 容器约束。容器默认网络为 `egress`（可显式设为 `none`），`environment-port` 目标映射为容器内 `http://localhost:<port>`。运行时下载被禁止，`keep` 策略保容器时也清理临时浏览器根。
9. **worker 安装失败不撤销 worker 注册。** 只把 browser capability 报成不可用并给出原因。安装器校验 manifest、checksum 和版本目录；`setup` 只修复 runtime 目录与用户权限下的配置，不调用 sudo，不安装系统包。缺库、root 沙箱和 userns 限制分别返回可操作的诊断。
10. **面板的轮询不覆盖用户输入。** 对话框 prompt 只在 dialog 身份变化时初始化，viewport 选择只在服务端设置身份变化时同步；录制按钮使用实际输出格式，不写死 WebM。切换到「自适应」视口立即发送 fill resize，因为该模式没有单独的「应用」按钮。
11. **真实浏览器 gate 使用生产构建和独立数据。** `scripts/verify/builtin-browser.sh` 构建生产服务与 BrowserHost，启动独立 SQLite 和 runtime 根，使用 Playwright Chromium 作为显式 executable，驱动真实 UI 打开标签页、导航、点击、输入、上传、原生 prompt、元素选择、外观、录制、viewport 和最大化布局。
12. **不做的**：桌面 webview、用户桌面浏览器、持久化 tab 数据库、裸 CDP 工具、浏览器系统包自动安装、浏览器扩展与 cookies 导入。

## 上限

| 对象 | 上限 | 超限表现 |
| --- | --- | --- |
| URL 长度 | 2048 字符 | 拒绝输入 |
| 标题长度 | 512 字符 | 截断 |
| 浏览器 profile 数 | 24 个用户 profile 加两个内置 profile | 拒绝新增 |
| viewport | 240–3840，总面积不超过 3840×2160 | 校验失败 |
| evaluate 返回值 | 64 KB | 截断或返回错误 |
| 可见文本 | 20,000 字符 | 截断 |
| 截图宽度 | 1280 | 缩放后再返回 |
| 快照/动作超时 | 快照 10 秒；动作默认 15 秒，最大 60 秒 | 返回超时错误 |
| tab 数 | 每 agent 8 个，每 server 32 个 | 拒绝新开 |
| 下载记录 | 20 条，单文件 1 GiB | 超限不保留 |
| 诊断与动作时间线 | 200 条 / 50 条 | 保留最近记录 |
| 录制 | 30 fps，最长文件 50 MiB | 停止或拒绝 |
| 截图/录制/上传字节 | 受工具超时与 host 限制约束 | 返回明确错误 |

## 后果与限制

- 本次本地走查证明了真实生产 UI、真实 BrowserHost、真实 Chromium 和真实本地 HTTP 服务。当前机器没有 Docker 和可用的远端主机，真实 container/remote_machine 环境未跑；container 选择、权限校验、清理与 fake-docker 链路由 `tests/container-browser.test.ts` 覆盖。
- gate 用显式 Chromium executable 跳过下载，且为了容器内运行设置 `SPROUT_BROWSER_SANDBOX=0`。首次自动安装固定 headless shell 的完整下载未作为 gate 断言；需要单独在非 root 机器上验证网络下载和超时。
- 浏览器 tab 不是数据库对象，server 重启后界面会重新建立会话。页面下载、媒体录制和 profile 保存在 environment runtime 目录，环境释放时清理。
- 浏览器只支持 Playwright 与页面级 CDP 提供的操作，不提供裸 CDP 连接；需要原始 CDP 协议的调试场景不在当前工具面内。
- 本地化和远端机器没有自动安装系统依赖。缺少 Chrome 系统库或 AppArmor 限制时，状态显示 `setup.need`，由环境管理员按诊断处理。
- 容器浏览器需要预先提供固定 digest 镜像或 `sprout.browser=true` 的本地命名卷；普通镜像不会自动获得浏览器能力。
