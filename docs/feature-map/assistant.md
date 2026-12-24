# 原生个人助理

Human 在 Agents 创建 purpose 为 Assistant 的独立 profile，配置自己的 model、effort 和 persona，再加入 Project 并打开普通 DM。

- 在 DM 请求观察 Human 当前有权访问的 Project、Chat 或 run。
- 助理提出固定目标与正文的工作提案：主动项目沟通的目标只有 `project_lead`，解析为当前 Project Lead 并落到该次操作的普通协作（`collabKind: agent`），不走系统事件协作；Human 在 DM 确认一次才提交，换任或权限变化要求重新提案。
- 助理提出关注 Chat 的建议，Human 激活后按关注周期收到 Chat 消息与工作活动汇总；无内容不通知。可调整周期，助理也可通过工具直接取消关注。输入框上方只显示待确认提案，标题栏始终显示正在关注的数量，列表标明 DM / Crew、Project 与周期。可拒绝待确认关注，已处理的确认不复活。窗口由独立、无工具的模型生成语义摘要，原始事实可展开；旧记录不自动重算。
- 点击通知中的 run 链接进入目标 Chat 的实际 run 记录。
- 通知持久保存在同一 DM，下一次助理实际模型请求通过原生 context capture 取得它们。
- 小助手可把需要深入处理的任务交给自己的后台大脑：前台保持唯一公开发言权，后台以独立会话和可选模型配置异步执行、可插话/排队/取消并回报结果。每个小助手 DM 在右栏「协作」有一条「大脑」只读任务记录，显示空闲/处理中/排队状态，可展开查看任务、尝试与取消入口；不展示内部推理或工具细节。

实现入口：`src/domain/assistant.ts`、`src/domain/assistant-interest.ts`、`src/domain/assistant-observer.ts`、`src/server/assistant-scheduler.ts`、`src/components/chat/assistant-panel.tsx`。受限工具与协议见 `src/contracts/assistant.ts`、`src/extension/assistant-tools.ts`。

验证：

```sh
bash scripts/verify/assistant-core.sh
```

真实 Pi 的摘要请求由 `pnpm exec vp test run tests/assistant-watch-summary-pi.test.ts` 验证。具体边界见[原生助理契约](../assistant-core.md)。
