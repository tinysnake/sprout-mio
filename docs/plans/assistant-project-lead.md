# Stage 4 小助理担任项目负责人

状态：4a–4c 已实现，基于 #118 的独立回复流。

## 已确认的产品契约

### 身份与权限

Project 的 `leadProfileId` 指向账号唯一的小助理（豆芽 / Lulu，`purpose = assistant`，启用 `chatSideEnabled` 和 `chatSideAssistant`）。同一账号的所有 Project 共享同一 Profile 与成员身份；它在每个 Project 都是只读、不可移除的项目成员。Human 无需任命或换任。旧负责人保留普通成员身份，加入顺序不再决定负责人。系统事件、主动沟通的 `project_lead`、Crew lead、Task 默认负责人和 `dispatchLeadProfileId` 都解析到同一个小助理。委派执行者仍须是普通 worker。

每个账号有且仅有一名小助理，不得再创建第二名。新建项目或迁移旧项目缺少小助理时，在事务内自动补齐并加入；老账号已有的默认 Amenda worker 在没有小助理时转为账号小助理（名称更新为 Lulu，职位与描述留空，人设改为默认）。存量多位小助理时按创建时间、Profile ID 稳定选择首位作为账号小助理，保留其成员身份；其余 Profile 转为普通 worker，成员关系与历史按迁移保留。禁止移除、强制移除或删除小助理。

### 入口与会话

| 小助理所在 Chat 与输入                                | 运行侧       | Human 可见结果                   |
| ----------------------------------------------------- | ------------ | -------------------------------- |
| Human 所有的自身 Project DM 中的 Human 发言、工作回传 | chat-side    | 对话回复                         |
| 同 DM 内的执行交办、工作审批确认                      | working-side | 对应交办下的工作记录和回复流     |
| Agent 协作、系统事件协作                              | working-side | 原协作内回复，Human 只读         |
| 小助理 DM 开出的话题、Crew                            | working-side | 原 Chat 内回复，Human 可参与发言 |
| 自动化、Task 等工作入口                               | working-side | 按实际目标 Chat 应用上述展示规则 |

每个 `(agentProfileId, chatId)` 仅一个 `agent_instance`。首个对话会话为 `<instanceId>-chat`，首个工作会话为 `<instanceId>`。历史续接、活动查询、排队、启动互斥、取消和恢复均按 `(instanceId, side)` 隔离。沿用已存在的同侧 session。对话侧保持只读业务查询和获准的专用工具，工作授权在工作侧重新检查。话题独立建实例，保留父消息可见性检查。所有入口校验 Project、成员、归档与来源权限。

### DM 工作记录（方案 A）

交办保存来源对话 run 与工作 run 的关联。来源回复尚未落库时即可用 runId 定位，落库后在该回复底部按交办逐段展示。`ChatRunState` 的 `latest` 和 `active` 按侧返回，活动和回复流带 `side`、`runId`，历史查询覆盖无消息的 run。小助理自身 DM 的工作侧成功允许没有 `assistantMessageId`，保留独立回复流。收起显示末行，展开从顶部阅读，支持全文弹窗，两个侧的展开状态独立。只查询当前 Chat，话题、协作和 Crew 的执行留在各自会话。

### 同 Chat 内部回传

仅小助理自身 Human DM 的工作侧在完成、失败、中止、中断或提出 Human 问题时触发。结束路径和提问路径共用同一写入操作。在状态落库事务中写内部输入，以 `(chatId, workingRunId)` 唯一约束去重，先提问后结束也只投一次。输入注明“这是你自己的工作侧结果”，附工作 run ID、状态、摘要或末次回复摘录及展开原记录查看全文的提示。只在原 Chat 内解析引用。对话侧结束不触发回传。

输入自身保存排队与投递状态，重启后恢复未投递输入。对话侧忙时排队，禁止 steer 或打断当前回合。仅相邻成功结果可合并，失败和提问逐条处理。对话侧主动告知 Human 结果、问题或失败。内部输入从气泡、未读、预览、历史、搜索、话题锚点、观察和 watch 摘要中排除。回传无需调用 `sprout_observe`，该工具继续服务其他只读查询。交办与回传共用持久输入和运行侧隔离。

## 编排单元与验收

每步先在前一版本复现失败，记录断言和基线，再改领域、数据库、共享契约、服务端、调用方及对应文档。领域层只接收业务上下文，服务端映射错误。迁移同步 CHECK、外键和唯一索引，检查空库和旧库升级。每步独立提交、推送、更新 PR，记录被验 SHA。

### 4a 固定项目负责人

- 移除 `setProjectLead`、设置页换任与移除分支、首位 worker 自动任命和旧负责人移除保护。核对 [lead-state](../../src/domain/lead-state.ts)、[成员生命周期](../../src/domain/agent.ts)与[系统投递](../../src/domain/collab.ts)，同步所有负责人引用和资格检查。
- 验收新建与存量项目、账号唯一小助理跨 Project 共享、旧默认 Amenda 迁移、旧 worker 可移除、小助理不可移除、界面与服务端均无换任入口。核对每个默认目标及待投递事件重试，验证跨项目引用按成员资格判定且非成员被拒绝。

### 4b 工作侧参与协作与同会话回传

- 同步 `createCollab`、`sendCollab`、唤醒、Chat 参与检查、话题、Crew、自动化、Task 与审批的资格判断。检查 `activeRunFor` 所有调用、数据库活动唯一约束及 runner 并发。接入普通工作 run、内部回传与方案 A。过渡期旧交办仅走原通道。
- 验收同 DM 长工作期间可继续对话，同侧并发仍串行。验证两侧首轮与续接、重启、分页、无消息历史、失败与取消、重复收尾、提问后结束、连续完成夹杂失败、当前对话忙时延后送达。检查无回环、无额外气泡或未读、跨 Chat 无回传。逐项操作两侧折叠、展开和全文弹窗。

### 4c 交办迁移与旧管道下线

- 明确交办由对话侧提交同 DM 的普通工作输入，按来源交办去重并关联工作 run。`sprout_watch` 继续管理关注，触发实际工作时投向所属助理 DM 的工作侧，纯观察摘要沿用原通知规则。验证重复提交、审批恢复和连续交办复用工作会话。
- 切换前停止旧任务接收与调度，清点 pending/running 和未读结果。归档方案为按项目和原 DM 保存只读快照，含任务、状态、已产生结果与时间。标明未完成和可能已产生的外部影响，核对数量和可读性后再删表，避免自动重放。归档失败时保留源数据。共享库处置遵循[迁移约定](../p1/conventions.md)。
- 删除 `assistant_brain_*`、调度器、`sprout_brain_submit`、`sprout_assistant_brain`、对应 control 协议、`sprout-brain-results` 标记处理、右栏大脑卡和接口。将原测试覆盖迁到普通工作流，保留 4b 回传。核查工具注册、提示词、响应解析、启动恢复和浏览器均无旧路径。

## 验证与交付记录

按[验证约定](../verification.md)执行每步 typecheck 和相关单测，覆盖成员、协作、话题、自动化、Task、助理、旧任务归档。复跑 `crew-delegation`、`n-pi-session`、`o-turn-semantics`、`assistant-core`、`crew-resource` 及受影响的协作 UI 和其他领域门禁。每步同步功能地图与现行契约，最终核查旧术语和入口。真实模型记录交办、工作期间追问、工作侧提问与答复的 run ID 和消息次数。桌面及手机记录真实页面证据和 Human 结论，跳过项单列原因。

- `pnpm typecheck` 通过；`pnpm exec vp test run --exclude tests/worker-report-budget.test.ts` 通过 113 个测试文件、963 项。随后新增宿主并发回归，旧版只启动对话侧，新版同时启动两侧且等待同侧后继。该文件 3 项全过。内部输入接手回归先复现 `task_input_invalid`，修复后与归档迁移合计 30 项通过。
- 门禁 `crew-delegation`、`n-pi-session`、`o-turn-semantics`、`assistant-core`、`crew-resource`、`p6c-member-removal`、`p8c-removal-integration`、`run-attention`、`p8b-timeout`、`l-docs` 均通过。Worker 实进程报文文件在当前 Linux 宿主上失败，基线复现相同的协议收口错误，实际 Worker 仅支持 macOS 和 Windows。
- `bash scripts/verify/project-lead-collab-ui.sh` 在生产构建中通过桌面及 390px 窄屏 13 项。证据目录为 `.verify/project-lead-collab-ui/run.bqVkNC/evidence`，双侧运行 `run_790443cf`、`run_0703d6f3` 的工作记录截图为 `20-assistant-work-reply-desktop.png`、`21-assistant-work-reply-narrow.png`。
- 真实模型门禁要求显式配置 `SPROUT_VERIFY_PI_MODEL`，本次缺少该配置。浏览器门禁使用协议夹具；Human 页面确认待单独记录。
- 4a 后按新契约更新验收脚本与夹具：账号唯一小助理跨 Project 共享（`p6c-member-removal`），成员/Info Hub/DM 列表按 profile 定位而非唯一行（`k-acceptance`、`as-p5a-chat-ui`），小助理成员固定不可移除、普通 worker 可移除（`h-project-agents`），零 Project 清理先删 project 再删受触发器保护的成员行（`r-ui-layout`）。`p6c-member-removal`、`k-acceptance`、`r-ui-layout`、`as-p5a-chat-ui`（30 项）、`h-project-agents` 均在本机复跑通过。
