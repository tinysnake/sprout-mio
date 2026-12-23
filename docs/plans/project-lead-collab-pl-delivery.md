# Project Lead + Collab 交付说明（PL-1..PL-5、PL-UI、PL-6 集成）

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
- 系统事件事实保存在唯一系统协作会话，只用于系统事实与 Project Lead 处置；换任会重排未接受投递与待唤醒，Lead run 失败退避重试且保留历史。小助手主动项目沟通的 `project_lead` 提案解析为当前 Lead 的新普通协作（`collabKind: agent`），不走系统协作。
- 提示词：Lead 的职责与协作工具/静默/唤醒/系统事实规则由 `agent-prompt.projectLeadSection` 注入当前 Lead 的 run。

## 验证

- `pnpm typecheck` 通过（主工程 / worker / extension）。
- `pnpm exec drizzle-kit check` 通过。
- 全量 `npx vp test run`：107 files / 961 tests 通过。
- 新增 `tests/project-lead-collab.test.ts`（职责权限、首位自动任命、并发加入、换任、禁止清空/移除现任、collab 两端读写/幂等/隔离、系统事件去重扩展开关、换任与失败退避、助理 proposal）与 `tests/project-lead-migration.test.ts`（历史回填）。

## 集成待办

- B 线 / 集成 Agent 按自己的确认实现 Project Lead 与 collab/system inbox 页面、移除阻塞 UI 文案与换任入口；本功能线未改生产页面设计。
- 已由集成 Agent 合并 UI/API 接线；UI 消费 `chat.kind = "collab"`、`message.senderKind = "system_event"` 与移除阻塞 `project_lead`。

## PL-UI 与 PL-6 集成记录（集成基线 `68e3a0ea1a5f5dfd7f13ea99af50551e1b23158f`）

- 设置页 `ProjectLeadPanel`：显示现任 Lead 或「等待首位 Agent」，通过「换任」弹窗选择其他有效普通 Agent 成员；保存成功后回到同一记录入口，未接手投递随换任迁移。移除现任 Lead 在既有 Members 流程中被阻塞，说明和设置链接由 `MemberRemovalBlockers` 提供；普通的确认移除/强制移除流程不变。
- Chat 右栏「子会话」新增紧凑「协作」区（`CollabRail`）：普通协作在双方入口显示同一 Chat，选中后在原 Chat 中打开共享记录，`投递与运行` 按需展开。系统事件协作跟随当前 Lead 的入口；系统事实卡片可展开详情，显示投递/唤醒/恢复状态。
- 系统事件需要 Human 决策时由 Project Lead 的 run 调用现有 `approvals.createApprovalCard` 并带入 `systemEventId`；Inbox 详情展示「查看授权事件」来源链接，提交答案后来源事件 ID 保留在审批视图与数据库中。
- 小助手接线修复：`src/contracts/assistant.ts` 的工具描述只推荐 `project_lead`（仅 `projectId`）；`src/domain/assistant.ts` 的 `resolvedTarget()` 解析当前 Lead，提案/确认事务在普通 `collabKind: agent` 协作中记录工作消息，不写系统协作；无 Lead、换任、跨项目权限、来源可见性、幂等确认与失效目标均校验。系统协作由 `ensureSystemCollab()` 专用于系统事实，普通 Agent 工具无法伪造系统消息。
- 共享契约补充：`projectMemberRemovalChatRefSchema` 接受普通 Chat 与协作 Chat ID（`cnv_` / `clb_`）及完整 Chat 类型枚举，修复活跃 run 位于 `collab` 时移除阻塞投影解析失败。
- 迁移：沿用 `0077_grey_plazm`（Lead 回填等）并新增 `0078_flawless_vampiro.sql`（`approval_card.system_event_id` 外键，用于 Inbox 审批卡回链授权系统事件）；通过正式 drizzle 生成流程，`pnpm exec drizzle-kit check` 通过。
- 相关回归：`pnpm exec vp test run tests/project-lead-collab.test.ts tests/project-lead-migration.test.ts tests/assistant-core.test.ts tests/assistant-gateway.test.ts tests/contracts.test.ts tests/task-domain.test.ts tests/approval-card-domain.test.ts tests/approval-gateway.test.ts tests/approval-tools.test.ts tests/lease-contracts.test.ts tests/p8c-forced-removal.test.ts tests/channel-delivery.test.ts tests/channel-actions.test.ts tests/feishu-ingress.test.ts tests/remote-tools.test.ts` 通过（15 files / 166 tests）；`pnpm typecheck` 与生产构建通过。
- 浏览器端到端：`bash scripts/verify/project-lead-collab-ui.sh` 全部 12 项通过（隔离库、fixture、生产构建、Chromium 桌面 + 390px 窄屏）。覆盖等待首位 Agent、自动任命、换任与待处理系统投递迁移、系统事件历史连续、故障重试/恢复投影、Inbox 审批卡与事件回链及回答后来源保留、普通协作两端同一 Chat ID 与各投递状态、窄屏右栏、现任 Lead 移除阻塞与设置入口。证据目录：`.verify/project-lead-collab-ui/run.G2XL44/evidence`（最近一次运行的具体目录以脚本输出为准）。
- 已知界限：浏览器脚本不启用真实模型/真实 Pi 执行；投递状态投影夹具直接更新隔离 SQLite 的持久化字段；真实 domain 的幂等、权限、恢复与换任由 `pnpm exec vp test run tests/project-lead-collab.test.ts tests/project-lead-migration.test.ts tests/assistant-core.test.ts` 等回归覆盖。完整 `pnpm verify` 留给父线程在合并后复跑。
- 可复现种子由 `bash scripts/verify/project-lead-collab-ui.sh` 在隔离生产实例中创建（Lead 甲/乙、工作 Agent、普通协作、系统事件、审批卡与未投递/恢复夹具）。脚本执行完会停止实例；Human 评审可复制该隔离数据库，用开发登录启动独立预览，按 [Human Review](../human-review.md) 进行。

## 父线程技术验收（2026-12-23）

- 原始候选 `ed826353`：独立复跑七个关键测试文件，48 项通过。完整 `pnpm verify` 执行 61 个门禁，51 通过、10 失败、0 跳过，报告 `.verify/runs/2026-12-23T10-48-47-275Z-92929-0/report.json`。
- 修复新增文件格式、成员移除夹具的 Project Lead 换任与跨项目任命隔离断言；将浏览器专项登记进 suite plan 与 CI。候选 `c4092b7d` 的 `b-tooling`、`a-base`、`p6c-member-removal` 和 `project-lead-collab-ui` 已分别复跑通过，其中成员移除 78 个断言、浏览器 12 项检查。最后一轮 tooling 报告 `.verify/runs/2026-12-23T11-00-50-743Z-51837-0/report.json`，页面报告 `.verify/runs/2026-12-23T10-59-56-541Z-48499-0/report.json`。
- 原基线 `26d1c51c` 独立复现了其余七项失败：`p8a-lease-integration`、`z-lease-integration` 的 fixture 工具参数与当前契约不一致；`u-machine-ui` 查询已移除的 `machine_lease` 表；`v-lease-contracts` 的 managed root 断言失败；`w-worker-remote` 收到 `validation_failed` 而预期 `not_found`；`y2-mcp-http-worker` 缺 `environmentId`；`z3-mcp-acceptance` 证据校验失败。基线输出位于 `.verify/pl-acceptance/run.jhQIEK/baseline.log` 和 `baseline-u.log`。这七项随后由 `153b25f2`、`232de450`、`4ebfe20e` 修复并独立复跑通过。修复涵盖 Project 工作区路径、环境租约键和浏览器定位，以及远程 shell 省略 `cwd` 时由服务端解析默认目录的契约。旧代次负向验收保留了真实服务端调用断言，替换成硬编码结果会被验收拒绝。
- Human 评审使用隔离数据库，真实模型关闭。2026-12-23 Human 反馈要求左栏隐藏协作、返回按钮只显示箭头、移动端返回恢复来源右栏「协作」页签。`20aa31e2`、`714d0008` 已修复；后者的代码检查通过，专项浏览器 12 项全部通过（包含同时存在话题与协作的返回场景，证据 `.verify/project-lead-collab-ui/run.EVOMYe/evidence`）。Human 已确认通过，评审实例已停止。合并候选的检查记录见 [PR #107](https://github.com/tinysnake/sprout-mio/pull/107)。
- 合并候选 `795f3c9d` 的本地全量验证 61 项中 60 通过、0 跳过，只有 `rm2-attachments` 的大图查看器超时。独立复跑定位到页面整页刷新；Vite 日志显示并行验收在仓库内 `.verify/sandboxes` 创建或修改 `tsconfig.json` 时触发 full-reload。将当前项目根目录下的 `.verify` 排除出 dev server watcher（保留沙箱项目内部热更新）后，监听探针确认业务源码变更仍被观察、根项目 `.verify` 下的 tsconfig 写入不再触发刷新；持续写入该 tsconfig 期间 `rm2-attachments` 与 `d-runtime` 均通过（报告 `.verify/runs/2026-12-23T12-47-43-979Z-79402-0/report.json`），后者确认沙箱自己的热更新未受影响。最终代码候选 `da2cdae9` 的完整 `pnpm verify` 通过：61 项执行、0 失败、0 跳过，总耗时 416051ms，报告 `.verify/runs/2026-12-23T12-49-13-785Z-84892-0/report.json`。
