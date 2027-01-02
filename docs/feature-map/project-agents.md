# Project 与 Agent

用户登录后创建 Project，保存项目配置，维护 Agent Profile 并把 Agent 加入项目。领域规则见 [Project Profiles](../project-profiles-decisions.md)、[Agent Profiles](../agent-profiles-decisions.md)及 [P2 Project / Agent 契约](../p2/project-agents.md)。

## Sub-features

- `identity-session` 注册、登录与会话隔离。
- `project-create` 创建后进入项目，并能从项目选择器再次打开。
- `home-entry` 打开首页 `/` 时恢复浏览器本地记录的最近 Project（`sprout:last-project`），进入项目时检查 Inbox 未读：有未读落到 Inbox，否则落到 Chats；记录的 Project 已不可见时回到 `/projects`。
- `project-config` 保存 Git remote、默认分支、工作目录、环境类型和容器镜像；刷新后保持。使用 worktree 前必须配置 Git remote 或工作目录。
- `agent-profile` 新建与编辑人设，保持同一 Profile 标识；详情页可从 Pi 模型目录选择或输入完整 `provider/id`、清空/恢复模型，按模型支持项选择思考强度，并可测试模型可用性。普通 Agent 只配置工作侧模型与思考强度；小助理按工作侧在前、对话侧在后的顺序分别配置，对话侧模型留空时沿用工作侧配置（placeholder 为「与工作模型相同」）。
- `project-members` 共享账号唯一小助理，成员页显示“小助理 · 项目负责人”，没有移除入口。普通 Agent 可添加和移除，刷新后关系保持一致。
- `project-member-removal` 常规移除被四类责任阻塞（活动运行、Machine 租约、Chat 负责人、DM 已分配 Task）；一次确认的强制移除自动中止运行、收回能确认撤销的租约、转接负责人、把 Task 退回 `proposed`。
- `agent-providers` `/agents` 页面的「模型供应商」区块把已连接的内置 Provider 与自定义 Provider 放在同一列表并按连接状态置顶，支持名称/ID fuzzy 搜索；“添加 Provider”下拉菜单只列未连接的内置 Provider，并始终保留自定义 Provider 创建项，菜单内置 fuzzy 搜索输入框；已连接的内置 Provider 仍显示认证状态、掩码凭据、登录/退出与本地验证；自定义 Provider 在当前账号 provider 目录中添加、编辑或删除（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Gemini；API key 只写入账号 `users/<userId>/provider/auth.json`，模型配置写入同一目录的 `models.json`）。自定义 provider 可从模型列表接口自动获取模型及 reasoning/思考档位元数据，搜索、全选/取消全选、调整参数（含思考档位）后批量保存；登录对话框承载 API key 提示、OAuth 链接/设备码/进度、手工码回退与取消；账号级配置在所有 Project 共享，不读取或修改宿主配置，旧 Project profile `auth.json`/`models.json` 被忽略。Project 设置不再有「Pi 模型」标签页。
- `ownership-boundary` 其他用户不能读取或修改本人的项目和 Profile。

## How to get to it (user POV)

- 从 `/login` 注册或登录，打开 `/` 时恢复最近选择的 Project 并按 Inbox 未读进入 Inbox 或 Chats；没有可恢复记录时经 `/projects` 分发。打开项目选择器，使用创建项目入口。
- 从项目进入设置 `/projects/$projectId/settings` 或成员页 `/projects/$projectId/members`。
- 从全局 Agents 导航进入 `/agents`，新建 Profile 后打开 `/agents/$agentProfileId`；同一页面下方的「模型供应商」区块管理当前账号 Provider。
- 从项目成员页选择已有 Profile，添加后可继续[发起 DM](chat-runs.md)。

## Driving it with Playwright and verify scripts

前置条件是专用验收实例、可注册的测试用户和唯一的项目及 Agent 名称。身份越权检查需要第二位测试用户。下列领域脚本自行建立验收数据库与用户。

| 操作               | 稳定定位                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 可观察结果                                                                                                                                                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 创建项目并重新打开 | `project-selector`、`new-project-trigger`、`project-name-input`、`project-submit`                                                                                                                                                                                                                                                                                                                                                                                                                  | 当前 URL 指向新项目 Chats，项目选择器可再次打开同一项目                                                                                                                                                                                                                                                                           |
| 修改配置后刷新     | `tab-settings`、`config-git-remote`、`config-default-branch`、`config-work-directory`、`config-environment-kind`、`config-container-image`、`config-save`                                                                                                                                                                                                                                                                                                                                          | 字段保持保存值，URL 仍指向同一项目设置；worktree 未配置仓库来源时保存按钮不可用                                                                                                                                                                                                                                                   |
| 创建并编辑 Profile | `nav-agents`、`new-agent-trigger`、`agent-name-input`、`agent-persona-input`、`agent-submit`；详情用 `agent-edit-persona`、`agent-edit-model`、`agent-edit-model-popup`、`agent-edit-model-option`、`agent-edit-model-clear`、`agent-edit-model-restore`、`agent-edit-model-test`、`agent-edit-model-feedback`、`agent-edit-effort`、`agent-edit-effort-popup`、`agent-edit-effort-option`、`agent-edit-effort-hint`（以上定位工作侧；小助理的对话侧对应 `agent-edit-chat-*`）和 `agent-edit-save` | 列表出现新 Agent；编辑并刷新后人设/模型/思考强度更新，清空模型回默认；普通 Agent 只显示工作侧字段，小助理按工作侧在前显示工作侧与对话侧两组（对话模型为空时 placeholder 为「与工作模型相同」）；模型下拉支持模糊匹配与键盘选择，思考强度随模型支持项变化，测试模型显示启动/运行/结果并自动消失；`agent-detail-id` 与详情 URL 不变 |
| 添加并移除成员     | `add-member-trigger`、`add-member-select`、`add-member-submit`，成员行按名称定位                                                                                                                                                                                                                                                                                                                                                                                                                   | 添加后成员存在；移除并刷新后该成员消失                                                                                                                                                                                                                                                                                            |
| 换用户访问同一资源 | 使用第二用户会话访问原 URL，并检查对应 API                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 页面和服务端都拒绝越权，响应不泄露原用户数据                                                                                                                                                                                                                                                                                      |

按改动选择入口。

- `bash scripts/verify/h-project-agents.sh` 覆盖 Project / Agent 的领域 API 与真实 Chromium 路径。默认端口 3142，可用 `SPROUT_VERIFY_PROJECT_AGENTS_PORT` 调整。
- `pnpm exec vp test run tests/pi-provider.test.ts` 覆盖账号级 Pi provider 登录交互桥、OAuth 回调校验、取消/脱敏、API key 登录/退出、账号 `auth.json` 双账号隔离、宿主配置不变、旧 Project profile `auth.json`/`models.json` 忽略、自定义多协议 provider 配置往返、模型目录发现与本地假模型服务的列表获取/分页/鉴权/思考档位元数据，以及未被 SDK 内置占用的自定义 Provider ID 和 Project 运行合并 Project settings 与账号 provider 文件（本地 fake/SDK fixture，不调用付费模型）。页面入口为 `/agents` 下方的 `agent-providers-section`，主要定位为 `agent-providers-providers`、`agent-providers-provider-list`、`agent-providers-provider-search`、`agent-providers-provider-search-empty`、`agent-providers-empty`、`agent-providers-isolation-note`、`pi-provider-card-<id>`、`pi-provider-login-<id>-<authType>`、`pi-provider-logout-<id>`、`pi-login-dialog`、`agent-providers-add-provider`、`agent-providers-add-provider-menu`、`agent-providers-add-provider-search`、`pi-provider-add-<id>`、`pi-provider-add-<id>-<authType>`、`agent-providers-add-custom`、`pi-custom-provider-card-<id>`、`pi-custom-provider-api-select`、`pi-custom-provider-fetch-models`、`pi-custom-model-search`、`pi-custom-model-toggle-visible`、`pi-custom-model-summary`、`pi-custom-model-adjust`；Project 设置的 `tab-models` 入口已移除，H 脚本页面流程同时断言供应商区块存在、旧模型标签页消失且 Agent 模型编辑在无 Project 上下文时可保存。
- `bash scripts/verify/p8c-removal-integration.sh` 覆盖强制移除的接线约束与组合场景（活动 run、挂靠中的租约、DM Task、owner 职责同时存在，另加一笔指向被移除分身的 pending handoff）。
- `bash scripts/verify/g-identity-data.sh` 用于身份、用户数据与隔离变化。认证基础变化再查 [c-data-auth.sh](../../scripts/verify/c-data-auth.sh) 和 [c-auth-rate-limit.sh](../../scripts/verify/c-auth-rate-limit.sh)。
- 已有专用实例时，可用 `BASE_URL=http://localhost:3142 node scripts/browser/h-project-agents-flow.mjs` 驱动同一 UI 路径。先确认实例、账号与数据隔离；driver 不负责 production build 或服务端越权断言。

操作来源是 [h-project-agents-flow.mjs](../../scripts/browser/h-project-agents-flow.mjs)。领域脚本证据在 `.verify/h-project-agents/evidence.json` 及同目录日志，默认截图在 `.verify/h-project-agents/evidence/p2-h-*.png`。保存操作前后、刷新后的值和跨用户拒绝结果。

## Gotchas

- 注册会播种默认 Agent。不能把成员列表当作空列表，也不能按第一行选择本次新建的 Agent。
- 人设修改对下一轮运行生效。Profile 保存成功不能证明正在运行的 Agent 已切换人设，运行行为另走 [Chat 与 Run](chat-runs.md)。
- `SPROUT_SKIP_BROWSER=1` 会跳过 H 脚本的浏览器路径。使用该模式时不能报告页面已验证。
- 强制移除不会处置 pending handoff：交接的目标若是被移除的分身，确认门重查目标（仍是本 Project 成员、Chat 未归档、仍是 Chat 有效成员）后拒绝落地，租约保留为 `fencing` + pending 占用并记 warn 诊断，绝不显示为空闲；这笔占用交 Human 在租约页释放。
- H 脚本会 build 并重建自己的验收数据库。固定目录与共享构建产物的限制见[地图首页](README.md#运行成本与隔离)。
