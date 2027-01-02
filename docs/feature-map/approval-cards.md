# 审批收件箱（Inbox）

## Sub-features

- Agent 在 DM/Crew/普通 thread 发阻塞、非阻塞、只读报告条目；委派子对话拒绝写条目；Agent 仅取消自身条目。
- 阻塞首答即时解除等待、超时、取消、定向打断、编辑修正与持久结果投递（重启/重试幂等）。
- Human 仪表盘、胶囊、历史、详情、来源 Chat 窗口与未读同步；隔离 HTML 题干、选项及原生表单。

## How to get to it (user POV)

- Project 导航点击 Inbox（`/projects/$projectId/inbox`，位于 Chats 上方），按阻塞、非阻塞分组浏览。桌面列表和详情并排，手机进入单独详情；「历史」查看已归档条目。从首页恢复最近 Project 或从项目列表进入项目时，Inbox 有未读会直接落到这里，否则进入 Chats。
- 点击条目查看并提交答案，或从页面底部阻塞胶囊打开最新待答条目。已答条目在归档前可修正，阻塞条目未答时可取消。
- 从详情「定位到 Chat」查看来源消息，也可从 Chat 中的审批消息返回条目。
- Agent 使用 `sprout_approval_*` 工具，服务端通过 `approval_mutate` 网关执行。

## 验证方式

- `pnpm typecheck`
- `pnpm exec vitest run tests/approval-card-domain.test.ts tests/approval-tools.test.ts tests/approval-gateway.test.ts tests/approval-format.test.ts`
- `bash scripts/verify/x-remote-tools.sh`：真实 Pi SDK 与协议模型验证。
- `pnpm build` 后 `bash scripts/verify/approval-ui.sh`：独立 SQLite 下的真实生产浏览器验收，覆盖桌面、手机及 HTML 隔离。
- 契约与方法见 [Approval Cards 后端契约](../p3/approval-cards.md)。

## Gotchas

- 域测试使用临时 SQLite 与真实迁移；网关测试启动真实 runtime/SQLite/grant 但 Pi process 为传输 stub，不调用真实模型。
- UI 列表露出不记已读；只有 Chat 可见滚动区域包含条目、点击仪表盘条目任意区域或从阻塞胶囊展开时调用 `markApprovalCardReadFn`。
- 自定义 HTML 在 iframe 中自适应内容高度，禁止脚本、外部资源及表单提交；答案控件与提交由 Sprout 持有。
