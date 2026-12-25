# Project Lead 与协作

> [Stage 4 小助理担任项目负责人](../plans/assistant-project-lead.md) 已明确移除换任入口和核对系统事件接收方的验收路径。独立回复流合入后实施，以下保留实施前的契约与验证依据。

项目首位普通 Agent 自动成为 Project Lead，已有项目回填；Human 可在 Project 设置换任。普通 Agent 之间的协作和系统事件协作都在 Chat 右栏「子会话」的「协作」区，双方入口打开同一条 Chat。产品契约见 [开发计划](../plans/project-lead-collab.md)，交付记录见 [PL 交付说明](../plans/project-lead-collab-pl-delivery.md)。

## Sub-features

- 设置页看到当前 Project Lead；无合格成员时显示「等待首位 Agent」；换任弹窗说明入口和未接手投递将迁移，保存后记录连续。
- 成员页移除现任 Lead 被阻塞，说明原因并提供前往项目设置的入口；其他成员保留既有移除/强制移除流程。
- 普通协作（`collabKind: agent`）在双方 Chat 右栏都出现；两端进入同一 `chatId`；共享消息连续，运行与投递状态可按需展开。每次新建协作可生成独立的 Chat。
- 系统事件协作（`collabKind: system`）每 Project 一条，入口跟随当前 Lead；事件按 ID 持续更新，详情按需展开，故障重试与恢复不丢历史。
- Chat 左栏仅列 DM 与 Crew。普通协作与系统事件协作从右栏进入，详情用箭头返回来源 Chat 的右栏「协作」页签或 Inbox。
- 系统事件需要 Human 决策时可生成真实审批卡并从 Inbox 打开；授权事件链接保留来源，回答后仍可回到系统事件。
- 小助手在 Project DM 提案 `project_lead`，目标解析为当前 Lead 的新普通协作（不是系统事件协作）；Human 确认后才发送并唤醒 Lead；换任、无 Lead、权限变化与重复确认被校验。
- 投递状态清楚区分记录（仅写入）、未投递/唤醒失败、目标失效与运行失败；界面只投影已持久化事实，不伪造运行、审批或恢复。

## How to get to it (user POV)

1. `/projects/<projectId>/settings`：查看 Lead、「等待首位 Agent」或通过弹窗换任。
2. `/projects/<projectId>/members`：移除成员；现任 Lead 走阻塞说明与设置入口。
3. `/projects/<projectId>/chats/<chatId>`：右栏「子会话」→「协作」。普通协作的 Lead 侧与对方 DM 侧入口打开同一 Chat；系统事件在 Lead 右栏「协作」中。
4. `/projects/<projectId>/inbox`：系统事件产生的审批卡；详情可跳转到来源系统事件 Chat。
5. 原生助理：Project DM 提案目标为 `project_lead`，确认后产生普通协作消息。

## Driving it with browser

真实页面验收使用生产构建和隔离数据库，不触碰日常实例：

```sh
bash scripts/verify/project-lead-collab-ui.sh
```

脚本准备隔离的 `.verify/project-lead-collab-ui/run.*` 数据目录，设置 `SPROUT_PI_ENABLED=false`，用 fixture/descriptor 驱动真实 domain 与 HTTP 入口，启动生产 `.output/server/index.mjs`，再用 Chromium 走桌面和 390px 窄屏。验证范围：

- 新建 Project 无候选成员时显示「等待首位 Agent」，加入首位普通 Agent 后自动任命；
- 换任到第二个普通 Agent，未接手系统投递迁移到新 Lead，系统事件协作入口换人但历史保留；
- 系统事件故障等待重试 → 恢复，详情展开可见最近错误、投递状态与恢复依据；
- 系统事件生成 blocking 审批卡，Inbox 可回复并保留来源事件链接；
- 普通协作的 Lead 入口与对方 DM 入口打开同一 Chat ID，投递状态夹具覆盖预览；
- 桌面与 390px 窄屏 Chat 列表隐藏协作，右栏可打开同一协作详情，纯箭头可返回来源右栏并恢复「协作」页签；
- 移除现任 Lead 的阻塞说明、设置链接及无强制移除按钮。

证据（截图、`results.json`、`project-lead.sqlite`、`server.log`）写入脚本输出的 `.verify/project-lead-collab-ui/run.*/evidence`。没有 Chromium 时脚本以 77 退出并说明缺口；CI/无头环境需提前安装浏览器。

## Gotchas

- 浏览器脚本的投递状态夹具会直接写入隔离 SQLite 的 `collab_delivery` / `agent_run` 字段来覆盖 queued、invalid、failed 等投影；这些是界面投影验证，不代替投递 domain 测试。重试和恢复逻辑由 `tests/project-lead-collab.test.ts` 等单元/集成测试覆盖。
- 脚本不启用真实 Pi/模型；系统事件与审批卡走真实 domain 和 HTTP，模型运行本身为 fixture。
- 每次运行创建独立 `.verify` 目录；只清理本次启动的服务进程。不要与同一 checkout 的其他生产构建验证并行。
- 系统事件需要 Human 决策的完整跨入口路径还依赖 `tests/project-lead-collab.test.ts` 与 `tests/assistant-core.test.ts` 的 domain 验证；浏览器只覆盖真实页面投影与审批回链。
