# Project Lead + Collab 功能线交付说明（PL-1..PL-5）

基线：`357b8535`（integration/project-lead-collab）。本说明只记录功能线 A 的实现契约与集成入口；页面形状与文案由集成 Agent / B 线合并。

## 公开契约与入口

- Project：`Project.leadProfileId`；`setProjectLeadInput` / `setProjectLeadFn`（`src/contracts/project.ts`、`src/server/functions/project.ts`）只接受现有有效普通 worker 成员，禁止 `null`。`createProject` 不创建成员，`leadProfileId` 为 `null` 表示等待首位合格 Agent 初始化态。
- 首位普通 worker 经 `addProjectMember` 加入时同事务自动任命；注册 bootstrap 直接写入默认成员并设置 `leadProfileId`。assistant 不参与候选。
- 移除现任 Lead：`removeProjectMember` 返回 `project_member_removal_blocked`（`project_lead`）；`forceRemoveProjectMember` 抛 `AgentError("conflict")`。没有其他候选时保留现任。
- Collab：`Chat.kind = "collab"` + `collabKind: "agent" | "system"`；系统事件消息为 `senderKind = "system_event"`，带 `systemEventId` 与 `nativeSource.kind = "system_event"`。
- 两端读接口：`listCollabEntriesFn`、`getCollabSummaryFn`、`listSystemEventsFn`（`src/server/functions/collab.ts`，输入 schema 在 `src/contracts/collab.ts`）。
- Agent 远程工具：`sprout_collab_create` / `sprout_collab_send`（默认静默记录，`wake: true` 才唤醒）；gateway 调用类型 `collab_mutate` 与 `collab_system_report`。
- 事件枚举：`category = lease_contention | worker_network | model_upstream`；`status = open | acknowledged | resolved`；系统唤醒状态 `pending | delivered | waiting_lead`。投递状态 `queued | delivered | waiting_lead | invalid | cancelled`。
- 迁移：`drizzle/0077_grey_plazm.sql`（含历史 Lead 回填：按 membership `added_at`、同值按 `agent_profile_id` 选最早普通 worker；assistant 排除；null 保持）。

## 故障与恢复接线

- 租约等待超时：扩展在终态追加 `collab_system_report(lease_contention)`；租约释放/交接/回收后 `resolveLeaseContention` 关闭事件。
- Worker 断线/过期：`worker-gateway` 记录 `worker_network`；机器重连恢复 `recoverWorkerNetwork`。
- 模型上游：同一 Project 同上游窗口内 3 个不同失败 run 归并 `model_upstream`；成功 run 或后续确认触发恢复。
- 系统事件事实保存在唯一系统协作会话，助理提案 `project_lead` 目标解析当前 Lead 的系统协作；换任会重排未接受投递与待唤醒，Lead run 失败退避重试且保留历史。
- 提示词：Lead 的职责与协作工具/静默/唤醒/系统事实规则由 `agent-prompt.projectLeadSection` 注入当前 Lead 的 run。

## 验证

- `pnpm typecheck` 通过（主工程 / worker / extension）。
- `pnpm exec drizzle-kit check` 通过。
- 全量 `npx vp test run`：107 files / 961 tests 通过。
- 新增 `tests/project-lead-collab.test.ts`（职责权限、首位自动任命、并发加入、换任、禁止清空/移除现任、collab 两端读写/幂等/隔离、系统事件去重扩展开关、换任与失败退避、助理 proposal）与 `tests/project-lead-migration.test.ts`（历史回填）。

## 集成待办

- B 线 / 集成 Agent 按自己的确认实现 Project Lead 与 collab/system inbox 页面、移除阻塞 UI 文案与换任入口；本功能线未改生产页面设计。
- 集成时由父线程统一迁移编号顺序与合并；UI 消费方需处理 `chat.kind = "collab"`、`message.senderKind = "system_event"` 与移除阻塞 `project_lead`。
