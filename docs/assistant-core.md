# 原生助理契约

> [Stage 4 小助理担任项目负责人](plans/assistant-project-lead.md) 已明确同 DM 双侧独立运行、工作记录展示和单向内部回传。独立回复流合入后实施，以下保留实施前的契约与验证依据。

本单元在现有 Project DM 中实现独立助理。Feishu、语音和外部 channel 仍在后续范围。Human UI 体验确认保持 pending。

## Profile 与运行边界

Agent profile 默认只有工作侧。小助手预设（`purpose = "assistant"`）同时启用对话侧和工作侧；`chatSideAssistant` 标记小助手能力，并把对话侧入口限定在 Human 所有的 Project DM。普通 Agent 默认只运行 working-side；Stage 1 的 side 授权按每次已授权 run 的 `side` 判定，不依赖 profile 名称或 `purpose` 分支。Human 明确交办的执行与协调归 working-side，chat-side 只读取当前 Project 的可见业务事实、做即时回应与澄清。Crew、webhook、cron 和 Task 继续使用已有的目标资格规则。

对话侧使用私有 Pi 工作目录和会话。宿主关闭工作仓库和继承资源。对话侧工具面按当前 run 的 side 与能力注册：所有启用 chat-side 的 Agent（DM 与 Crew）默认注册私有只读入口 `sprout_observe`，小助理在 Human 所有的自身的 Project DM 中额外注册 `sprout_watch`、内部 `sprout_assistant_brain` 与 `sprout_status`。对话侧无法取得工作侧工具、租约或远程执行授权；旧 `sprout_assistant_observe` / `sprout_assistant_propose` / `sprout_assistant_watch` 入口已下线。运行历史按 side 和会话 ID 复用，迁移保留已有会话 ID。

Gateway grant 冻结 run 的 `side`，并在每次调用时核对 active grant、run、instance、Chat 和 Human 当前权限。工具输入不含 `projectId` / `targetProjectId`，Project 与 Human 来自当前已授权 run；从对象 ID 或游标解析出的目标必须属于当前 Project，每次查询按 Human 当前读取权限过滤对象、正文和关联引用，越权与对象不存在返回同一结果。Crew 中按 Human 可见范围可查询其他可见 Chat（包括私聊）。用户明确交办时由 working-side 执行或协调；需要扩大范围或已有流程要求 Human 确认时进入既有 `approval`（Approval Cards），不走新提案流程。

chat-side 会话建立时把当前 Project 的 ID、名称与配置简介，以及 Agent 的身份与配置职责写入固定 system prompt；已有会话沿用建立时的值，不把成员名单、Chat 树、任务进度或待办写入。HTTP 与动态授权事实每次由 Gateway 重新校验。每条 `sprout_observe` 结果在携带它的前两次模型请求中完整发送（按模型请求计数，含同一 Human 回合内连续请求）；从第三次起只在发给模型的上下文把结果正文替换为「此观察结果已过时。如仍需该信息，请重新调用 `sprout_observe`。」，原始会话记录保留；新查询重新计数并带新的 `observedAt`。每次携带观察结果的模型请求在当前会话分支持久记录曝光，重启后只按当前活动分支（`manager.getBranch()`）的曝光记录恢复计数，兄弟分支的曝光不计入；中断且未落盘回复的请求也计入；旧会话没有曝光记录时回退按结果之后的 assistant 记录估算。当前 runner 不提供进程内分支切换；若后续加入，切换分支时须按新分支重建计数。

## 确认与交办

Stage 2 取消独立的 `propose` 工具和新提案流程，不再从 chat-side 创建新的 `assistant_proposal`、提案确认界面或 `assistant_work` 消息。需要 Human 判断的交办范围变化或既有流程要求的确认，由 working-side 走既有 Approval Cards（`approval-card`），收到结果后继续处理；单纯原因或进度询问走只读 `sprout_observe`。既有 `assistant_proposal` 与 `assistant_event` 仅作为历史保留，可读但不可新确认：迁移把旧 `pending` 提案置为 `revoked`，并独立把所有未决旧 watch intent 标记为已拒绝/已解决（无论其事件是否已被抑制、是否已有 `message_id`）；已投递通知的消息本身保留，未决事件按原规则抑制，相关摘要停止执行，确认入口拒绝旧 eventId，面板排除已解决、已拒绝或已抑制的事件。相关确认入口不再解析为可执行操作。历史提案与通知页面继续可核对原始记录，不能创建新工作消息。

## Watch、时钟与通知

八张表分别为 `assistant_proposal`、`assistant_watch`、`assistant_watch_cursor`、`assistant_preferences`、`assistant_interest`、`assistant_run_cursor`、`assistant_event`、`assistant_watch_summary`。interest 保留 watch/proposal 两种来源，proposal clock 按 DM/run 合并，watch cursor 按关注关系保存窗口与消息游标，event key 在 DM 内唯一。

小助理的 chat-side 在自己的 DM 中通过 `sprout_watch` 直接开启、停止或调整当前 Project 内 Chat 的关注；明确指令且目标明确时立即生效，目标不明确时先澄清，不再需要 Human 额外确认。watch 持久关注 Chat，覆盖已有和随后新建的工作 run，包括多 Agent 与短 run。`active: false` 可直接停止相应关注，重复调用保持停止状态且幂等，不取消目标工作；停止回执仍给出目标、当前状态与周期。默认周期 300 秒，可调整范围为 60–86400 秒。摘要只发回该小助理 DM；采集与投递时重新校验目标当前可见性与关注状态，失权内容抑制投递。Human 可从标题栏始终可见的“正在关注”入口查看全部有效关注，包含 DM / Crew 类型、目标名、Project 和周期；没有关注时显示“暂无关注”。即使目标 DM 已归档，也可以取消原有关注；目标访问检查只限制新增关注。

每条 watch 独立保存周期，默认 300 秒，范围 60–86400 秒；`sprout_watch` 可在明确指令下设置或调整已有 watch 的周期，目标由当前 Project 内的 `chatId` 决定，调整不能迁移到其他目标或 Project。旧的待确认 watch intent 仅保留历史，迁移时拒绝/抑制，不再要求 Human 点击激活。任何已确认、已拒绝或已抑制的旧 eventId 只能保留为历史，即使之后 watch 周期已调整，也不能再用于调整或停止当前 watch；不带 eventId 的面板控制仍按权限生效。取消后新的明确关注指令直接创建新 watch id。

Runtime 按每条 watch 的持久窗口汇总普通 Human、Agent、自动化消息和工作活动。只因 watch 关注的 run 不再逐个即时发送终态通知。窗口无消息、无活动时不发空通知；有内容时各保留最多 50 条消息与 50 个 run 的来源标识，正文摘录最多 4 条消息与 3 条 run 活动，并在来源超限时明确标记。分批读取候选 run，先检查窗口内变化再计入限额，避免无变化的旧 run 挤掉后续活动。当前动作和持续时间来自程序事实。窗口原始消息与 run 事实不可变保存，独立总结进程使用助理配置的模型与 effort，归纳发生了什么、变化和待 Human 决策事项。总结进程没有 tools、session history 或 extensions，不启动目标工作 Agent；输入作为不可信资料处理，不推断未证实的业务成功。

proposal interest 继续使用既有即时完成/介入通知及默认 300 秒的工作进展时钟。已由 proposal 通知覆盖的输入与回复从 watch 摘要排除，避免重复转发。同一 DM 内按 event key 去重，不同 DM 分别保存事件。Run 终态只停止该 run 的 clock，保留 Chat watch。

窗口、消息游标与 event 原子推进，数据库错误回滚，重试不会重跑工作。capture 和 delivery 均重新校验当前可见性及有效来源；失权窗口关闭且不补发，撤销后的 pending event 被永久 suppress。无法继续读取的旧提案也写入 suppressed outcome，让扫描继续推进。Observer 不唤醒工作 Agent，模型总结通过独立 durable job 执行，不进入助理对话 session。job 全局并发最多 2，lease 为 120 秒，子进程硬超时 90 秒，最多尝试 3 次；失效 lease 重领使用 token fencing，重试等待按 30 秒指数递增。claim、生成结束和投递前重新检查权限及有效关注。原始事实与最多 800 字摘要分开保存；仅完成或明确失败的总结进入投递限额，100 条未完成任务不会挡住其他 DM 的就绪通知。失败显示生成失败，不把原文当摘要。旧版 digest 明确标注旧记录，不自动补算或重发。窗口迁移从当前边界初始化已有有效 watch，保留 consent，不回放旧历史。

## 原生历史与下一轮上下文

`assistant_event` 与 `assistant_work` 是消息的原生 source，带可核对的 FK、CHECK 与不可变保护，与普通历史读取共用路径。普通 Chat 消息窗口、未读计数与最新消息预览和 `sprout_observe` 共用同一正向可见性判断：仅当委托属于当前 Project、父 Crew 等于消息所在 Chat、两端对调用者可见且 `senderId` 与委托 ID 一致时，委托完成消息才可展示；其余（包括子 Chat 已归档、损坏或跨 Project 的引用）在分页或计数前排除，最新未读预览继续回落到更早的可见消息，避免隐藏委托 ID 或终态摘要进入历史、未读与续页。同一正向可见性条件也适用于话题侧栏与话题详情：隐藏锚点仍保留话题本身，但不返回隐藏消息 ID 或摘要；`readChat` 与建话题按隐藏与不存在统一拒绝。协作列表预览与投递摘要、任务记录引用同样复用该条件，避免绕开历史窗口直接投影隐藏的委托完成消息。UI 显示真实来源、提案确认/撤销、watch 开关、周期与实际 run 链接。

助理初始 turn capture 包含最近最多 50 条 native program messages，读取时核对目标的当前可见性，受现有 8192-byte context budget 限制；过长 body 截断，超限时移除较旧条目并标记 truncated。内容参与既有序列化、hash 与提交 receipt。已经 capture 的初始 turn 保持不变。

活跃助理收到新的 Human steer 时，重新采样当时可见的 native facts，另存最多 8192 bytes 的 `agent_run_input.assistant_context`。runner 校验 run/message 身份与 hash，将该快照与 Human 输入一起交给 Pi steer。只有匹配的 runner ACK 才同时写入输入 delivered 与 `assistant_context_submitted_at`；这证明 Pi 接纳了该输入，不独自证明模型已消费。尚未接纳的输入若 carry 到下一轮，清除未提交的快照，由下一轮重新 capture。已提交的初始上下文和输入快照不可变。Worker 的 context 与 steer 文本保持原行为。

## 验证入口

```sh
bash scripts/verify/assistant-core.sh
```

Core 使用真实迁移的 SQLite、runtime grant 与生命周期，覆盖 side 与权限矩阵、四视图结果/分页/权限过滤、共享协作 chatId、watch 直接生效与停止、旧提案与旧工具下线、观察结果过期、system prompt 稳定性和真实 Pi 请求行为；同时回归 webhook、cron、chat 与 runtime。历史提案仍保留作只读记录，旧入口与跨 Project watch 由 Stage 2 迁移清理。旧助理 Server Function（`assistantActionFn`）复用同一来源/目标校验：仅小助理的 chat-side DM 可操作，且来源与目标属于同一 Project；采集、摘要与投递各阶段对历史记录同样复查来源能力、可见性与项目边界，越界内容被抑制。

## 工作侧与「大脑」

小助手在对话侧处理公开消息，可把需要持续执行的任务交给同一 Agent 的工作侧。Human 界面沿用「大脑」。每个小助手 DM 按需创建一个稳定的工作侧 Pi 会话。工作侧把结构化结果（`message` 或 `question`）交给对话侧，由对话侧向 Human 回复。会话在接近上下文上限时做 checkpoint。

Profile 持久化用 `model/effort` 存工作侧配置，用 `chat_side_model/chat_side_effort` 存对话侧配置。迁移将旧助手的设置移到对话侧，将旧大脑覆盖移到工作侧。设置界面上的 model、effort 仍读取和更新对话侧。工作侧优先使用自己的模型和思考强度，未指定工作模型时沿用已配置的对话侧模型与思考强度，两侧均无模型时由 Pi 取默认配置。调度器首次领取时解析并固定模型与思考强度，重试复用该快照。

Human 明确取消时，系统取消大脑任务并静默作废结果。新的普通消息默认排队，插话可 steer 到当前任务。每个 DM 同时只有一个活跃大脑任务。任务完成时若对话侧正忙，结果等当前回复结束后继续投递。失败经过有限次重试后由对话侧向 Human 说明。

大脑 attempt 持久化为 `side = "working"`。宿主按工作侧解析项目资源，使用既有独立大脑会话。大脑的远程 grant 绑定任务和 attempt，允许观察、关注和提交结果。修改受保护状态需要 Human 决定时走 working-side 既有 approval 流程。普通工作 run 继续按实例租约和对应的 gateway grant 授权。重启后调度器从持久化尝试状态恢复。

大脑进度复用协作入口：每条小助手 DM 懒创建一条稳定的 `collabKind: "brain"` 协作记录，标题「大脑」，挂在小助手 DM 右栏「协作」列表中；它不写普通消息、不产生未读，也不进入默认列表/全局搜索。右栏卡片按大脑任务状态显示「空闲 / 处理中 / 排队 N」，打开后是只读任务页：以只读消息展示任务 brief、补充要求、结果/疑问与失败原因，并列出任务状态、尝试与取消入口（可取消当前或单条排队任务）。页面不提供输入框，也不展示 context、工具细节或推理过程。归档或移除小助手会停止其活跃与排队任务并保留历史；已归档后仍可只读回看，但不能取消。

新表与迁移：`assistant_brain`、`assistant_brain_task`、`assistant_brain_steer`、`assistant_brain_attempt`、`assistant_brain_result`、`assistant_brain_usage_receipt`、`assistant_brain_event`、`assistant_brain_tool_grant`，以及 `collabKind = "brain"` 的 Chat/协作读模型。相关入口：`src/domain/assistant-brain.ts`、`src/domain/assistant-brain-collab.ts`、`src/server/assistant-brain-scheduler.ts`、`src/components/chat/brain-collab-page.tsx`。验证入口：相关 `tests/assistant-brain*.test.ts`、`tests/project-lead-collab.test.ts` 与 `pnpm typecheck`。
