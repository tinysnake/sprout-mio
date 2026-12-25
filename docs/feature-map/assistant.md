# 原生个人助理

> [Stage 4 小助理担任项目负责人](../plans/assistant-project-lead.md) 已明确交办后继续对话、展开工作记录和接收结果的验收路径。独立回复流合入后实施，以下保留实施前的契约与验证依据。

Human 在 Agents 创建 purpose 为 Assistant 的独立 profile，配置自己的 model、effort 和 persona，再加入 Project 并打开普通 DM。小助手同时启用 chat-side 和 working-side；启用 chat-side 的其他 Agent 在 DM 与 Crew 使用同一套只读观察入口。

- 所有启用 chat-side 的 Agent 在 DM 和 Crew 获得 `sprout_observe`，按当前 Project 回答四个视图：`project`（Agent、顶层 Chat 与一层直接子会话）、`chat`（上下级、近期消息、run 概况、委托状态与单 run 活动）、`task`（任务列表或详情、关联 Chat 与已有阻塞线索）、`attention`（待处理审批摘要、租约占用/待处理状态与已有阻塞原因）。结果有界分页、独立续页、确定排序并带 `observedAt`；每次读取按 Human 当前读取权限过滤对象、正文和关联引用，越权与不存在一致。
- 小助理的 chat-side 在自己的 Project DM 额外获得 `sprout_watch`，用当前 Project 内的 `chatId` 直接开启、停止或调整 Chat 关注周期（默认 300 秒，60–86400 秒）；明确指令立即生效，目标不明确先澄清，停止幂等，不取消目标工作。摘要按 Chat 汇总变化并只发回小助理 DM；采集与投递时复查可见性和关注状态；无内容不通知。Human 可在标题栏“正在关注”查看有效关注，列表标明 DM / Crew、Project 与周期。窗口由独立、无工具的模型生成语义摘要，原始事实可展开；旧记录不自动重算。
- chat-side 会话建立时固定 system prompt 中的 Project 配置简介与 Agent 身份/配置职责；成员名单、Chat 树、任务进度和待办按需通过观察读取。每条观察结果仅在前两次模型请求中完整发送，第三次起在模型上下文替换为固定过期提示而保留原始会话记录，新查询重新计数并刷新 `observedAt`。
- 取消独立 `propose` 工具与新提案流程：需要 Human 决定时由 working-side 走既有 `approval`（Approval Cards）。旧提案、跨 Project watch 与待发摘要保留历史但迁移为失效/抑制，旧 `sprout_assistant_*` 工具入口已下线。
- 点击通知中的 run 链接进入目标 Chat 的实际 run 记录；通知持久保存在同一 DM，下一次助理实际模型请求通过原生 context capture 取得它们。
- 小助手可把需要持续处理的任务交给自己的工作侧。对话侧负责公开回复，工作侧通过「大脑」在独立会话中异步执行、可插话/排队/取消并回报结果。每个小助手 DM 在右栏「协作」有一条「大脑」只读任务记录，显示空闲/处理中/排队状态，可展开查看任务、尝试与取消入口；不展示内部推理或工具细节。

实现入口：`src/domain/assistant.ts`、`src/domain/assistant-observe.ts`、`src/domain/assistant-watch-control.ts`、`src/domain/assistant-interest.ts`、`src/domain/assistant-observer.ts`、`src/server/assistant-scheduler.ts`、`src/components/chat/assistant-panel.tsx`。受限工具与协议见 `src/contracts/assistant.ts`、`src/contracts/assistant-response.ts`、`src/extension/assistant-tools.ts`、`src/extension/chat-side-prompt.ts`、`src/extension/chat-side-observation.ts`。

验证：

```sh
bash scripts/verify/assistant-core.sh
```

Stage 2 观察、watch、迁移与真实 Pi 请求回归见 `tests/chat-side-stage2-observe.test.ts`、`tests/chat-side-stage2-runner.test.ts`、`tests/chat-side-stage-2-migration.test.ts`。具体边界见[原生助理契约](../assistant-core.md)与 [Chat-side Stage 2 设计](../plans/chat-side-stage-2.md)。
