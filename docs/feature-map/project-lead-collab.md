# 项目小助理与协作

> [Stage 4 契约与验收](../plans/assistant-project-lead.md) 覆盖项目负责人、协作工作侧与系统事件。

每个账号自动配备唯一的小助理，同一账号的所有 Project 共享它。小助理担任项目负责人并接收系统事件。普通协作与系统事件协作从 Chat 右栏的「子会话」进入，双方打开同一条 Chat。

## Sub-features

- 每个新项目的成员页都有一位小助理，设置页没有换任入口。
- 小助理没有移除或强制移除入口。普通成员仍沿用原有责任检查和移除流程。
- 普通协作（`collabKind: agent`）在双方 Chat 右栏都出现；两端进入同一 `chatId`；共享消息连续，运行与投递状态可按需展开。每次新建协作可生成独立的 Chat。
- 系统事件协作（`collabKind: system`）每 Project 一条，入口跟随当前 Lead；事件按 ID 持续更新，详情按需展开，故障重试与恢复不丢历史。
- Chat 左栏仅列 DM 与 Crew。普通协作与系统事件协作从右栏进入，详情用箭头返回来源 Chat 的右栏「协作」页签或 Inbox。
- 系统事件需要 Human 决策时可生成真实审批卡并从 Inbox 打开；授权事件链接保留来源，回答后仍可回到系统事件。
- `project_lead` 解析为当前项目小助理。仅当前项目成员有权访问该项目的协作。
- 投递状态清楚区分记录（仅写入）、未投递/唤醒失败、目标失效与运行失败；界面只投影已持久化事实，不伪造运行、审批或恢复。

## How to get to it (user POV)

1. `/projects/<projectId>/settings`：核对页面没有负责人选择器。
2. `/projects/<projectId>/members`：核对小助理的负责人标识和普通成员的操作。
3. `/projects/<projectId>/chats/<chatId>`：右栏「子会话」→「协作」。普通协作的 Lead 侧与对方 DM 侧入口打开同一 Chat；系统事件在 Lead 右栏「协作」中。
4. `/projects/<projectId>/inbox`：系统事件产生的审批卡；详情可跳转到来源系统事件 Chat。
5. 小助理 DM：交办工作后继续对话，在原回复下查看工作记录。

## Driving it with browser

真实页面验收使用生产构建和隔离数据库，不触碰日常实例：

```sh
bash scripts/verify/project-lead-collab-ui.sh
```

脚本准备隔离的 `.verify/project-lead-collab-ui/run.*` 数据目录，设置 `SPROUT_PI_ENABLED=false`，用 fixture/descriptor 驱动真实 domain 与 HTTP 入口，启动生产 `.output/server/index.mjs`，再用 Chromium 走桌面和 390px 窄屏。验证范围：

- 新建项目后核实唯一小助理已经就位，系统事件能立即投递；
- 加入和移除普通成员时，系统事件仍由原小助理接收；
- 系统事件故障等待重试 → 恢复，详情展开可见最近错误、投递状态与恢复依据；
- 系统事件生成 blocking 审批卡，Inbox 可回复并保留来源事件链接；
- 普通协作的 Lead 入口与对方 DM 入口打开同一 Chat ID，投递状态夹具覆盖预览；
- 桌面与 390px 窄屏 Chat 列表隐藏协作，右栏可打开同一协作详情，纯箭头可返回来源右栏并恢复「协作」页签；
- 成员页小助理没有移除入口，设置页没有换任入口。

证据（截图、`results.json`、`project-lead.sqlite`、`server.log`）写入脚本输出的 `.verify/project-lead-collab-ui/run.*/evidence`。没有 Chromium 时脚本以 77 退出并说明缺口；CI/无头环境需提前安装浏览器。

## Gotchas

- 浏览器脚本的投递状态夹具会直接写入隔离 SQLite 的 `collab_delivery` / `agent_run` 字段来覆盖 queued、invalid、failed 等投影；这些是界面投影验证，不代替投递 domain 测试。重试和恢复逻辑由 `tests/project-lead-collab.test.ts` 等单元/集成测试覆盖。
- 脚本不启用真实 Pi/模型；系统事件与审批卡走真实 domain 和 HTTP，模型运行本身为 fixture。
- 每次运行创建独立 `.verify` 目录；只清理本次启动的服务进程。不要与同一 checkout 的其他生产构建验证并行。
- 系统事件需要 Human 决策的完整跨入口路径还依赖 `tests/project-lead-collab.test.ts` 与 `tests/assistant-core.test.ts` 的 domain 验证；浏览器只覆盖真实页面投影与审批回链。
