# MCP

有两条独立配置路径。Project 设置里可以导入 Pi、Claude Code 或 Codex JSON，把 MCP server 写入当前 Project 的 Pi profile，供工作侧 session 在宿主直接连接；配置与界面来源见 [project-mcp-config.ts](../../src/lib/project-mcp-config.ts)、[project-mcp.ts](../../src/domain/project-mcp.ts)及 [project-mcp-panel.tsx](../../src/components/project/project-mcp-panel.tsx)。

Machine 运维者显式登记 MCP server，Agent 在 Pi 工具面发现并调用远程工具。worker CLI 是配置入口，实际调用经过 extension、服务端 relay 和 Machine worker。配置与生命周期来源见 [worker CLI](../../src/worker/main.ts)、[worker MCP](../../src/worker/mcp.ts)及 [extension 接入](../../src/extension/mcp-extension.ts)。

## Sub-features

- `mcp-registration` 从显式配置加载登记，按登记的传输与进程身份连接。
- `mcp-transports` stdio 与 HTTP 的启动、连接、断开及服务生命周期。
- `mcp-catalog` 发现工具与目录更新，工具名和目标 server 一致。
- `mcp-model-surface` 工具实际进入模型可调用列表。
- `mcp-content` 调用结果中的文本、图片和结构化内容保持语义。
- `mcp-isolation` server、session 和授权边界不串用，错误保留可追踪原因。
- `project-mcp-import` 接受 `mcpServers` / `mcp_servers` 包装对象或单个 server 对象；单个对象在卡片标题处填写名称。非法 JSON、非法名称与 `-`/`_` 命名空间冲突不保存。
- `project-mcp-cards` 待保存与已配置 server 都按卡片展示传输、命令/参数/环境变量/工作目录或 URL/请求头/OAuth；API token、secret、header、认证参数与敏感 query 值以掩码呈现，不发送到页面。
- `project-mcp-lifecycle` 卡片开关即时启用或停用，删除需要二次确认；配置按 Project 持久化，并在新的工作侧 Pi session 加载，聊天侧不加载。

## How to get to it (user POV)

- 打开 Project settings 的 MCP tab（`/projects/$projectId/settings?tab=mcp`），粘贴 Pi / Claude Code 的 `{"mcpServers":{}}`、Codex 的 `{"mcp_servers":{}}` 或单个 server JSON。JSON 有效后出现待保存卡片；点击保存后进入「已配置」，可在卡片上启停或二次确认删除。
- 先完成 [Machine 接入](machines-leases.md)，准备该 Machine 的显式 MCP registration 文件。
- 在 Machine 上以 `sprout-worker run --state-dir <directory> --mcp-config <explicit-registration-file>` 启动 worker。参数对应已安装的 worker CLI；仓库构建入口见 [package.json](../../package.json)。
- 在具备对应执行上下文的 Agent session 中查看工具发现结果，让 Agent 调用指定 MCP 工具，检查返回内容与远端副作用。
- 工具不可见时，通过 extension 的 `sprout_status` 诊断工具面错误，再核对当前 session 的 tools allowlist。

## Driving it with integration scripts

前置条件是已登记 Machine、可用 worker / extension 构建产物，以及配置对应的 stdio 命令或 HTTP server。模型工具面验证需要实际 Pi session；仅直接调用 relay 无法证明模型看得见工具。

| 改动或要证明的行为               | 验证入口                                                                         | 证据边界                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Project MCP 导入、掩码与生命周期 | `pnpm exec vp test run tests/project-mcp.test.ts`                                | 解析包装/单对象、敏感值掩码、启停、删除、冲突与持久化                                                    |
| Project MCP 装配到工作侧 session | `pnpm exec vp test run tests/project-extension-runner.test.ts`                   | 工作侧加载 MCP extension，聊天侧不加载；不执行真实 MCP 握手                                              |
| Project MCP 页面卡片与确认流     | Project MCP tab 的 `project-mcp-*` test id；真实 Chromium 检查 `.verify/mcp-ui/` | 预览/保存/启停/删除确认、敏感值不渲染、窄屏堆叠；属于单次浏览器证据，不是固定 gate                       |
| MCP 数据与协议契约               | [v-mcp-contracts.sh](../../scripts/verify/v-mcp-contracts.sh)                    | 领域契约、合法及非法输入                                                                                 |
| 原生 extension 与远程 relay      | `bash scripts/verify/x2-mcp-extension.sh`                                        | 真实 extension 接入与响应，证据在 `.verify/x2-mcp-extension-*`                                           |
| 模型工具面及内容类型             | `bash scripts/verify/x3-mcp-extension-surface.sh`                                | 验证工具实际进入模型面，检查图片、文本和 structured content；证据在 `.verify/x3-mcp-extension-surface-*` |
| stdio worker                     | `pnpm exec vp test run tests/mcp-worker.test.ts tests/mcp-worker-domain.test.ts` | 领域定向测试与本机 MCP fixture 的实际 worker 行为                                                        |
| HTTP worker                      | `bash scripts/verify/y2-mcp-http-worker.sh`                                      | 实际 HTTP 传输、worker 与服务生命周期；该脚本包含 worker build                                           |
| 端到端 relay 集成                | `bash scripts/verify/z2-mcp-integration.sh`                                      | extension / server / worker 链路；独立临时目录和端口，关闭 Pi 模型运行                                   |
| MCP 交付候选的独立验收           | [z3-mcp-acceptance.sh](../../scripts/verify/z3-mcp-acceptance.sh)                | 较广的源码、契约和运行证据校验，按交付节点选择                                                           |

每次执行记录实际 registration、传输类型、工具名、调用参数、返回内容、目标副作用和退出结果。配置及证据中的私密字段按现有脚本处理。具体运行及断言来源见 [mcp-extension-live.ts](../../tests/fixtures/mcp-extension-live.ts) 与 [mcp-extension-surface.ts](../../tests/fixtures/mcp-extension-surface.ts)。

## Gotchas

- Project MCP 的配置保存在 Project profile 的 `mcp.json`，由宿主 Pi extension 加载；与 worker CLI 的显式 registration 是两套独立路径。Project MCP 只在新的工作侧 session 生效，聊天侧不加载。
- 页面上的已配置卡片只包含掩码后的 DTO；磁盘配置与 `args` 中的敏感参数不在页面回显。保存同名 server 会覆盖，单对象名称与已有 server 的 `-`/`_` 命名空间冲突会被拒绝。
- worker 只读取显式配置，不能假定它会扫描宿主的 MCP 配置。配置入口是 worker CLI，当前地图不提供虚构的 Machine 页面配置按钮。
- 注册表里存在工具不等于模型可以调用。tools allowlist 可能保留 registry 却不把工具声明给模型，必须核对实际工具面。
- relay session 关闭与 MCP service 停止是不同生命周期。owner-managed HTTP 服务的连接和 worker 管理服务的退出行为分别验证。
- `z2-mcp-integration.sh` 设置 `SPROUT_PI_ENABLED=false`。链路集成通过不能报告真实模型工具调用通过。
- 图片可显示与 structured content 保留需要各自的断言，不能只检查文本摘要。
