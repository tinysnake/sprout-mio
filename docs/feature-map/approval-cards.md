# 审批卡片（后端）

## Sub-features

- Agent 在 DM/Crew/普通 thread 发阻塞、非阻塞、只读报告卡片；委派子对话拒绝写卡；Agent 仅取消自身卡。
- 阻塞首答即时解除等待、超时、取消、定向打断、编辑修正与持久结果投递（重启/重试幂等）。
- Human 仪表盘/胶囊/历史/详情/来源 Chat 窗口与未读同步；HTML 题干由 UI 阶段接入。

## How to get to it (user POV)

生产入口尚未实现（等待 Human 选定 UI 方案）。当前只有受控 server functions、remote gateway `approval_mutate`、Pi extension 工具 `sprout_approval_*` 与 Chat 时间线 `message.approvalCard` 摘要。

## 验证方式

- `pnpm typecheck`
- `pnpm exec vitest run tests/approval-card-domain.test.ts tests/approval-tools.test.ts tests/approval-gateway.test.ts`
- 契约与方法见 [Approval Cards 后端契约](../p3/approval-cards.md)。

## Gotchas

- 域测试使用临时 SQLite 与真实迁移；网关测试启动真实 runtime/SQLite/grant 但 Pi process 为传输 stub，不调用真实模型。
- UI 列表露出不记已读；只有 Chat 可见滚动区域包含条目、点击仪表盘卡片任意区域或从阻塞胶囊展开时调用 `markApprovalCardReadFn`。
- 自定义 HTML 必须按现有 iframe 隔离基线渲染，答案控件与提交由 Sprout 持有；当前阶段未写生产 UI。
