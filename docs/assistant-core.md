# 原生助理契约

本单元在现有 Project DM 中实现独立助理。Feishu、语音和外部 channel 仍在后续范围。Human UI 体验确认保持 pending。

## Profile 与运行边界

Agent profile 默认只有工作侧。小助手预设（`purpose = "assistant"`）同时启用对话侧和工作侧。两侧共享 Agent 身份与人设，各自解析模型、工具与会话。小助手的公开入口是 Human 所有的 Project DM。现阶段 Crew、webhook、cron 和 Task 继续使用已有的目标资格规则。

对话侧使用私有 Pi 工作目录和会话。宿主关闭工作仓库、继承资源和项目记忆，并只允许 `sprout_status`、`sprout_assistant_observe`、`sprout_assistant_propose`、`sprout_assistant_watch` 和内部 `sprout_assistant_brain`。对话侧无法取得工作侧工具、租约或远程执行授权。运行历史按 side 和会话 ID 复用，迁移保留已有会话 ID。

Gateway grant 冻结 run 的 `side`，并在每次调用时核对 active grant、run、instance、Chat 和 Human 当前权限。助理工具沿助理 DM 边界授权，普通工作工具沿 Project、Chat 与 instance 边界授权。观察接口分页有界，只返回当前 Human 可见的 Project、Chat、run 与活动事实。Remote client 按严格的助理响应契约解析 observe/propose/watch。

## 提案与确认

提案目标只有 `project_lead`（只带 `projectId`，不带 chatId）；目标解析为当前 Project Lead：以小助手 DM 为入口创建/定位该次操作的普通 Agent 协作（`collabKind: agent`）并投递，不写入系统事件协作，也不允许通过普通 DM 或 Crew 目标绕过。观察结果提供 Project 名称、标识与当前是否已有合格 Lead，供模型选择，不要求 Human 手工填写 Chat ID。提案时解析并固定目标 Project、当前 Lead、普通协作 Chat、profile、instance、body、version 与 operation hash；项目尚无合格 Lead 时拒绝并提示先添加成员。提案有效期 24 小时；仅 Human 可确认。确认事务重新检查来源 DM、目标可见性、成员、purpose、当前 Lead 与精确目标；换任导致目标变化时要求重新提案。重复确认幂等，不产生第二条工作消息。

确认在 IMMEDIATE 事务内创建一个原生 `assistant_work` message，直接给所选 instance 分配 input，不经过 Human 消息 fanout。重复确认先校验当前权限与目标，再返回同一 message receipt。消息来源明确是 Human 已确认的程序提案，不伪装为 Human 或工作 Agent 发言。

第一次 prompt 和每次 steer 前再次核对 Human 权限、来源 DM、固定目标、message/instance/run lineage。无效的未投递 input 取消为 `assistant_context_changed`。只在真实 admission 时写 `admittedAt` 并建立 proposal interest；未投递 input 被 carry 后只跟随实际接收它的 run。此前 run 的完成不表示该提案完成。queued 失败或取消会产生事实性 intervention。

`admittedAt` 在外部 send 前持久化，发生不确定的传输异常后不盲目再次发送。这是 durable at-most-once admission；不声称分布式 exactly-once 或外部执行成功。

## Watch、时钟与通知

八张表分别为 `assistant_proposal`、`assistant_watch`、`assistant_watch_cursor`、`assistant_preferences`、`assistant_interest`、`assistant_run_cursor`、`assistant_event`、`assistant_watch_summary`。interest 保留 watch/proposal 两种来源，proposal clock 按 DM/run 合并，watch cursor 按关注关系保存窗口与消息游标，event key 在 DM 内唯一。

模型通过 `sprout_assistant_watch` 提出 watch intent，由 Human 激活。watch 持久关注 Chat，覆盖已有和随后新建的工作 run，包括多 Agent 与短 run。`active: false` 可直接停止当前助理 DM 的相应关注，重复调用保持停止状态，不要求 Human 再点击界面，也不取消目标工作。Human 可从标题栏始终可见的“正在关注”入口查看全部有效关注，包含 DM / Crew 类型、目标名、Project 和周期；没有关注时显示“暂无关注”。即使目标 DM 已归档，也可以取消原有关注；目标访问检查只限制新增关注。

每条 watch 独立保存周期，默认 300 秒，范围 60–86400 秒。工具可设置或调整已有 watch 的周期，首次关注仍需 Human 确认，改周期不能改变关注目标或授权。确认携带对应 intent 的 `eventId`。Human 可拒绝准确的待确认 intent，拒绝持久化且可重放，不会停止已经有效的关注。确认、拒绝与取消会消费对应旧 intent，刷新页面不会重新弹出旧确认。取消后新的明确关注请求仍可产生新 intent；重新激活创建新 watch id。

Runtime 按每条 watch 的持久窗口汇总普通 Human、Agent、自动化消息和工作活动。只因 watch 关注的 run 不再逐个即时发送终态通知。窗口无消息、无活动时不发空通知；有内容时各保留最多 50 条消息与 50 个 run 的来源标识，正文摘录最多 4 条消息与 3 条 run 活动，并在来源超限时明确标记。分批读取候选 run，先检查窗口内变化再计入限额，避免无变化的旧 run 挤掉后续活动。当前动作和持续时间来自程序事实。窗口原始消息与 run 事实不可变保存，独立总结进程使用助理配置的模型与 effort，归纳发生了什么、变化和待 Human 决策事项。总结进程没有 tools、session history 或 extensions，不启动目标工作 Agent；输入作为不可信资料处理，不推断未证实的业务成功。

proposal interest 继续使用既有即时完成/介入通知及默认 300 秒的工作进展时钟。已由 proposal 通知覆盖的输入与回复从 watch 摘要排除，避免重复转发。同一 DM 内按 event key 去重，不同 DM 分别保存事件。Run 终态只停止该 run 的 clock，保留 Chat watch。

窗口、消息游标与 event 原子推进，数据库错误回滚，重试不会重跑工作。capture 和 delivery 均重新校验当前可见性及有效来源；失权窗口关闭且不补发，撤销后的 pending event 被永久 suppress。无法继续读取的旧提案也写入 suppressed outcome，让扫描继续推进。Observer 不唤醒工作 Agent，模型总结通过独立 durable job 执行，不进入助理对话 session。job 全局并发最多 2，lease 为 120 秒，子进程硬超时 90 秒，最多尝试 3 次；失效 lease 重领使用 token fencing，重试等待按 30 秒指数递增。claim、生成结束和投递前重新检查权限及有效关注。原始事实与最多 800 字摘要分开保存；仅完成或明确失败的总结进入投递限额，100 条未完成任务不会挡住其他 DM 的就绪通知。失败显示生成失败，不把原文当摘要。旧版 digest 明确标注旧记录，不自动补算或重发。窗口迁移从当前边界初始化已有有效 watch，保留 consent，不回放旧历史。

## 原生历史与下一轮上下文

`assistant_event` 与 `assistant_work` 是消息的原生 source，带可核对的 FK、CHECK 与不可变保护，与普通历史读取共用路径。UI 显示真实来源、提案确认/撤销、watch 开关、周期与实际 run 链接。

助理初始 turn capture 包含最近最多 50 条 native program messages，读取时核对目标的当前可见性，受现有 8192-byte context budget 限制；过长 body 截断，超限时移除较旧条目并标记 truncated。内容参与既有序列化、hash 与提交 receipt。已经 capture 的初始 turn 保持不变。

活跃助理收到新的 Human steer 时，重新采样当时可见的 native facts，另存最多 8192 bytes 的 `agent_run_input.assistant_context`。runner 校验 run/message 身份与 hash，将该快照与 Human 输入一起交给 Pi steer。只有匹配的 runner ACK 才同时写入输入 delivered 与 `assistant_context_submitted_at`；这证明 Pi 接纳了该输入，不独自证明模型已消费。尚未接纳的输入若 carry 到下一轮，清除未提交的快照，由下一轮重新 capture。已提交的初始上下文和输入快照不可变。Worker 的 context 与 steer 文本保持原行为。

## 验证入口

```sh
bash scripts/verify/assistant-core.sh
```

Core 使用真实迁移的 SQLite、runtime grant 与生命周期，覆盖 purpose、权限矩阵、确认重放、final admission、Crew lead、carry、uncertain send、持久 watch、周期时钟、重复通知、多个 DM、撤销 suppression 和事务失败回滚；同时回归 webhook、cron、chat 与 runtime。新增回归覆盖归档后取消关注、100 条失权旧提案后的其他 DM 投递，以及每条 Human steer 的快照、错误 hash 拒收和未提交 carry。

## 工作侧与「大脑」

小助手在对话侧处理公开消息，可把需要持续执行的任务交给同一 Agent 的工作侧。Human 界面沿用「大脑」。每个小助手 DM 按需创建一个稳定的工作侧 Pi 会话。工作侧把结构化结果（`message` 或 `question`）交给对话侧，由对话侧向 Human 回复。会话在接近上下文上限时做 checkpoint。

Profile 持久化用 `model/effort` 存工作侧配置，用 `chat_side_model/chat_side_effort` 存对话侧配置。迁移将旧助手的设置移到对话侧，将旧大脑覆盖移到工作侧。设置界面上的 model、effort 仍读取和更新对话侧。工作侧优先使用自己的模型和思考强度，未指定工作模型时沿用已配置的对话侧模型与思考强度，两侧均无模型时由 Pi 取默认配置。调度器首次领取时解析并固定模型与思考强度，重试复用该快照。

Human 明确取消时，系统取消大脑任务并静默作废结果。新的普通消息默认排队，插话可 steer 到当前任务。每个 DM 同时只有一个活跃大脑任务。任务完成时若对话侧正忙，结果等当前回复结束后继续投递。失败经过有限次重试后由对话侧向 Human 说明。

大脑 attempt 持久化为 `side = "working"`。宿主按工作侧解析项目资源与记忆，使用既有独立大脑会话。大脑的远程 grant 绑定任务和 attempt，允许观察、提案、关注和提交结果。修改受保护状态需走提案与 Human 确认。普通工作 run 继续按实例租约和对应的 gateway grant 授权。重启后调度器从持久化尝试状态恢复。

大脑进度复用协作入口：每条小助手 DM 懒创建一条稳定的 `collabKind: "brain"` 协作记录，标题「大脑」，挂在小助手 DM 右栏「协作」列表中；它不写普通消息、不产生未读，也不进入默认列表/全局搜索。右栏卡片按大脑任务状态显示「空闲 / 处理中 / 排队 N」，打开后是只读任务页：以只读消息展示任务 brief、补充要求、结果/疑问与失败原因，并列出任务状态、尝试与取消入口（可取消当前或单条排队任务）。页面不提供输入框，也不展示 context、工具细节或推理过程。归档或移除小助手会停止其活跃与排队任务并保留历史；已归档后仍可只读回看，但不能取消。

新表与迁移：`assistant_brain`、`assistant_brain_task`、`assistant_brain_steer`、`assistant_brain_attempt`、`assistant_brain_result`、`assistant_brain_usage_receipt`、`assistant_brain_event`、`assistant_brain_tool_grant`，以及 `collabKind = "brain"` 的 Chat/协作读模型。相关入口：`src/domain/assistant-brain.ts`、`src/domain/assistant-brain-collab.ts`、`src/server/assistant-brain-scheduler.ts`、`src/components/chat/brain-collab-page.tsx`。验证入口：相关 `tests/assistant-brain*.test.ts`、`tests/project-lead-collab.test.ts` 与 `pnpm typecheck`。
