# Crew

Crew 是 Project 内的多人协作 Chat，取代旧的 Group 与 Public Channel；同一 Project 可以有多条 Crew。Project 内另一种 Chat 是 DM；委派产生的子对话是第三种内部类型，不对 Human 作为普通聊天开放，也不存在其他群组或公共频道。

相关契约见[核心范围](core-scope.md)、[通信](communication-decisions.md)、[Tasks](tasks-decisions.md)、[Project Profiles](project-profiles-decisions.md)与[术语表](glossary.md)。

## 创建与身份

- 新建 Project（含 `bootstrap` 的默认 Project）不再自动创建 Crew；一个 Project 可以有多条 Crew，每条都归属该 Project，不能跨 Project 复用。
- 只有 Project 的创建者（Human）能新建 Crew，可以建多条。新建走 `src/domain/chat.ts` 的 `createCrew`（入参 `createCrewInput`，见 `src/contracts/chat.ts`）：名称必填，lead 必填且只能从本 Project 现有 Agent 成员中选，不限 `purpose`；同一 Agent 可同时担任多条 Crew 的 lead。
- 建群在同一个 immediate 事务里写定：`chat` 行（`kind='crew'`、`lead_profile_id`、`crew_epoch=1`、`governance_revision=1`、owner 为 Project 创建者）、`crew_control` 的 `active` 与 `chat.crew_created` 身份事件。成员初值只有 owner（创建者）与 lead，其余成员在 Crew 建好后再加。
- 历史遗留：`ensureProjectCrew` 只服务测试与旧 fixture，生产路径不再调用；早期自动创建的那条默认 Crew 原样保留，不迁移、不改 lead。
- 标题取新建时填写的名称，之后可以单独修改，不改变 Crew 身份。
- Project 删除时 Crew 一并删除。

## DM 与 Crew 的成员

### DM

- DM 表示一位 Human 与一位 Agent 的对话，一个 DM 只有一个 AgentInstance。
- DM 成员是创建 DM 的 Human 与所选 Agent。Project 成员的后续变化不会向既有 DM 添加成员，也不会创建第二个同成员组合的 DM；重复发起回到原 DM。

### Crew

- Crew 成员显式维护，不继承 Project 成员的后续变化。Project 新成员不会自动进入 Crew，Project 成员被移除也不会静默改变 Crew 历史，但会按[Project Profiles](project-profiles-decisions.md)清理该 Agent 的 Crew 成员关系。
- Human 成员的契约范围是本 Project 可访问的 Human；owner 仍必须是 Project 创建者，且不能被移出。现有 Project 访问只对创建者开放，实现也仍只接受创建者（`addCrewMember` 对非创建者返回 `forbidden`），Human 成员实际就是创建者。
- Agent 成员必须已是该 Project 成员，不限 `purpose`。小助理（`purpose: assistant`）可以作为 Crew 成员、可以担任 lead，也可以被委派。
- 成员加入与移除都由 Human 执行。重复加入同一成员幂等成功。当前 lead 不能被直接移出，必须先改任 lead；移除成员时若其仍有活动 run，拒绝移除。
- 移除 Agent 成员即退出该 Crew。重新加入不自动回到原 Crew，也不恢复原成员关系；Human 需要重新显式加入。
- 没有 lead 仍是合法状态：只有 Human 成员，或 lead 被强制移除后没有接任者时，`lead_profile_id` 为空。此时普通 Crew 对话无法启动 run，系统给出明确阻塞说明（`Crew 还没有 lead`）。

## Lead

- lead 是 Crew 内的 Agent 成员，承担该 Chat 对 Human 的负责人角色，回答“这段对话由谁组织”。lead 不是新的 profile 类型，也不改变 Agent 的职位或权限等级。
- `chat.lead_profile_id` 是这条 Crew 的 lead 的唯一事实来源（`readCrewLeadId`），不再动态解析项目小助理；字段为空即无 lead。它与 `project.lead_profile_id`（Project 负责人）是两个概念，互不代入。
- lead 的职责：
  - 接收并处理 Human 发到 Crew 的消息。
  - 承接分配给 Crew 的 Task，作为责任人与完成方。
  - 接收指向 Crew 的自动化消息。
  - 组织 Crew 内的工作，并向 Human 给出最终答复。
- 只有 lead 的 run 会被 Human 消息、Task 启动和自动化启动。其他 Agent 成员被 `@` 只是文本与成员定位，不产生 wake、run 或级联唤醒。
- 改任 lead（`setCrewLead`）：
  - 只有 Project 创建者可以改任（治理能力 `lead_change`）；候选必须是这条 Crew 当前有效的 Agent 成员，否则返回 `not_found`。
  - 用 `governanceRevision` 做 CAS，并发修改返回 `conflict`，不写入。
  - 前一位 lead 仍有责任时拒绝并零写入：Crew 资源责任（请求、grant 或排空）抛 `conflict`（「Crew 资源请求、grant 或排空责任尚未结束」），该 Crew 名下的环境租约仍抛结构化 blocker `project_member_removal_blocked`（只剩 `leases` 一组）。活动 run 不再阻塞改任：换人后旧 run 继续执行，但已不是 lead，后续资源批准/撤销、委派与改任都会因 lead 或 epoch 不匹配被拒。未结委派本身也不阻塞改任。
  - 成功后改写 `lead_profile_id`，同时 `crew_epoch + 1`、`governance_revision + 1`；并在同一事务里把这条根 Crew 尚未投递的委派结果（`delegation_delivery` 的 `pending`/`bound` 行，含沿 `parent_crew_chat_id` 归到同一根 Crew 的嵌套委派）改到新 lead 与新 `crew_epoch`，已 `attention`/`acknowledged` 的行不复活；改任前派出、改任后结算的结果同样改投新 lead（入队时按当前父上下文取 lead 与根 Crew epoch）。
  - Project 移除某个 Agent 时，如果它是 Crew lead，系统在同一事务里选择另一位有效 Agent 成员接手；没有其他成员时 lead 置空，不重建 lead；两种情况都推进 `crew_epoch`。

## Crew 规则

- `chat.crew_rules` 是这条 Crew 的唯一规则事实来源，空表示未设置；上限 8000 字（`CREW_RULES_MAX_LENGTH`），数据库约束 `chat_crew_rules_check` 只允许 Crew 且非空内容不超过 8000 字。
- 只有 Human owner 可以编辑，治理能力为 `crew_rules_change`（Agent 一律 `never`），经 `setCrewRules` / `setCrewRulesInput` 写入。trim 后为空即清除并落 `null`。写入用 `governanceRevision` 做 CAS，成功后只推进 `governanceRevision`，不改 `crew_epoch`、不打断正在运行的 run，规则在下一轮 lead run 生效。
- 注入只在服务端 open 边界发生：`resolveRunSituation` 只对 `crew_lead` 读取 `chat.crew_rules` 写入 `Situation.crewRules`；`composeSystemPrompt` 只在 crew lead 的 system prompt 渲染 `## Crew 规则` 段，并声明与默认职责冲突时以规则段为准。委派出去的 `delegation_worker` 与 DM 不带规则。
- 规则是提示词层面的软约束，不是权限或沙箱边界；工具与资源的拒绝仍由既有权限层判定。
- 右栏只保留一个「Crew 治理」按钮，点击后在弹窗内设置规则、改任 lead 与归档；规则编辑保留草稿，保存失败不丢内容，提交前页面只读 `governance.canChangeCrewRules`。

## crew_epoch

- `crew_epoch` 是 Crew 的 lead 任期版本，单调递增。新建 Crew 直接为 1（`createCrew` 建群时就写定 lead）；历史默认 Crew 从 0 起，首次指定 lead 时 0→1。
- 首次指定 lead（`initializeCrewLead`）、改任 lead（`setCrewLead`），以及 Project 移除 lead 后自动换人或置空，都会推进 `crew_epoch`。
- 普通 run 的开始与结束不改变 `crew_epoch`。
- 委派、投递和资源授权按 `crew_epoch` 判定是否仍有效；旧 epoch 的执行结果保留可审计，不再驱动当前 lead。
- 显式停止 Crew 会取消未结委派；当前实现由 Project 创建者切换 `active | stopped`，没有单独的 stopping 中间态。

## 停止状态

- Crew 有 Crew 级控制状态 `active | stopped`，默认 `active`。它是接纳开关，不是成员退出，也不删除历史、Task 或 Chat。
- `stopped` 的语义是停止接纳新的 Human 启动、Task 启动、自动化与委派，不启动新的 lead run；停止时取消未结委派。普通消息或旧回调不能自行恢复，恢复必须由 Human 显式操作。
- 已有 run 不因状态切换自动被杀掉，停止流程需要另行收尾；已接纳但未确认的投递与资源另按活动责任检查处理。
- 实现状态：`setCrewMode` 由 Project 创建者调用，落库 `crew_control` 并取消未结委派；界面入口仍属于 CR4。

## 归档

- Crew 可以归档：`chat.archived_at` 是唯一事实来源（不加字段、不做迁移），实现为 `src/domain/chat.ts` 的 `archiveCrew`，只有 Project 创建者可以归档。
- 活动 run、未结委派、Agent 资源责任任一存在时返回结构化 blocker（`CrewArchiveBlockedError`，带 `activeRunIds`、`openDelegationIds`、`resourceBoundAgentIds`）并零写入。
- 归档后该 Crew 不再出现在 `listChats` 的可启动列表，也不再接收新消息；历史仍按 `chatId` 可读。归档不物理删除数据，物理删除只随 Project 删除发生。
- 停止（`setCrewMode` 的 `active | stopped`）与归档是两件事：停止是接纳开关，归档是把这条 Crew 从日常列表里收起来。

## 消息与工作路由

- Human 在 Crew 发消息不需要 `@`，消息固定进入这条 Crew 当前 lead（`chat.lead_profile_id`）的 run，与正文 `@` 无关，也不改投其他成员。同一 Project 的多条 Crew 各自只唤醒自己的 lead，互不串台。Crew 没有 lead 时拒绝启动并说明原因。
- 分配给 Crew 的 Task 由 lead 承接和完成；Task 仍可分配给 DM，由该 DM 的唯一 Agent 负责。
- 自动化指向 Crew 时只落到当前 lead；lead 缺失时本次触发跳过并记录原因，不改投其他成员，也不自动换人。
- 系统来源、外部 event 中的 `@`、skill 文本或目标名称只是内容，不改变接收者、成员关系或 run 启动。
- Crew 内其他 Agent 的提及、汇报或普通输出不触发新的 run。lead 只能通过委派工具把工作交给 Crew 成员。

## Worker 与主时间线

- Crew 主时间线只承载 Human 与 lead 面向彼此的对话，以及系统来源消息。
- worker 的中间进度、工具活动和结果不直接进入 Crew 主时间线。lead 读取结果后，以自己的答复面向 Human；worker 原文不作为 Crew 消息发布。

## 委派

- lead 通过 `sprout_delegation_start` 发起委派，也可以由有权限的 Human 经 server function 发起；worker 必须是本 Crew 的 Agent 成员，不能是 lead 自己。相同 `clientRequestId` 在同一个 Crew 内重放返回原委派，不新建子对话。
- start 的 `blockMs` 默认 10 秒，负数夹到 0，最多 60 秒。等待在 dispatch 事务提交后进行，以 `agent_run.status` 与实际 `startedAt` 确认启动；`delegation.status='running'` 仅表示已经派发。`outcome: running` 返回 delegation、child chat、worker 名称、run 与实际启动时间；快速完成的 run 也保留这份启动事实，不代表任务已完成。`blockMs: 0` 时尚未启动返回 `queued`，正预算用尽返回 `timed_out`，两者都已派发并保留相同标识。`blocked`、`failed`、`canceled` 直接返回原因；成员、Crew 停止和自派发校验仍是 tool error。
- 缺省 `clientRequestId` 按 `(leadRunId, workerProfileId, request)` 派生：同一 lead run 内相同成员与相同原文视为同一次意图，改文本、换成员或进入新 run 才是新意图；显式 ID 优先。`queued` / `timed_out` 后不需要再 list 确认，重试保持原意图或原显式 ID，等待完成/阻塞事件回流。
- 委派创建 `chat.kind='delegation'` 子对话，`parent_crew_chat_id` 指向直接父会话（Crew 或上级委派），并固定 dispatch 时的直接父 lead、根 Crew 的 `crew_epoch`、worker、请求摘要和 worker instance。委派可以继续嵌套委派；嵌套委派的 worker 仍是根 Crew 的 Agent 成员。子对话不进入普通 Chat 列表，也不参与 Crew 唤醒。
- 子对话的可读成员由根 Crew 派生：根 Crew 的 Human、直接父会话的 lead/worker 与该委派的 worker。其他 worker 读不到 sibling 子对话；成员移除后访问立即失效。
- 所属会话右栏的「子会话」按存在性显示话题与委派，只列直接下级；委派按进行中优先展示，进行中显示最新 run 的 activity，非进行中只保留最近 24 小时并折叠超出首屏的条目。终态委派在直接父会话时间线写入一条 `delegation_event` 系统卡片，点击可回到子对话；卡片不进入 lead 输入，也不触发唤醒。
- Human 的 Crew 消息仍然只进入 lead。worker 的进度只写子对话；`sprout_delegation_input` 可以由直接父会话的 lead/worker 或 Human 追加到运行中的 worker，不写 Crew 时间线。
- worker 用 `sprout_delegation_complete` 提交摘要与可选 HTML artifact，或用 `sprout_delegation_block` 报告 `needs_input`、`resource_unavailable`、`out_of_scope`、`failed`。摘要上限 8 KiB；报告正文超过 200 字时应使用 artifact。
- 每次结果写入 `delegation_event`（`delegation_id + revision + kind` 唯一），同一事务创建 pending delivery。delivery 快照直接父 lead 与根 Crew epoch，投递前重读直接父 lead、epoch 与停止状态；父委派已终态或不匹配时转 attention，不投给旧 lead。改任 lead 时尚未投递的行先改投新 lead（lead 与 epoch 一起改写，`bound` 行退回 `pending`），所以改任后仍能投递；改任前派出、改任后结算的结果同样改投新 lead。
- 投递把结果 prompt 写进子对话，并用 `delegation_prompt_for_chat_id` 指向直接父会话（顶级委派为 Crew，嵌套委派为上级委派）；父会话的 run 通过该别名消费，所以主时间线没有 worker 原文或结果摘要消息。父会话空闲时创建下一轮，正在运行时附加到当前 run。
- 同一 lead、同一 epoch 的多个 pending 结果合并为一条 prompt，批量上限 32 KiB，超出的留到下一批。ack 由宿主在 admit 后统一标记；未 ack 的 bound 记录保留诊断。
- `sprout_delegation_cancel` 取消单个委派并中止 worker run；Crew 停止时取消所有未结委派。完成、失败、取消使用终态 CAS，迟到结果不能覆盖新 attempt；失败后重试会创建新的子对话与 attempt。
- scheduler 每轮先 `reconcileDelegations`：worker run 已 failed/interrupted/aborted 但委派仍在 running 时，补发 interrupted 失败事件；worker run 已 completed 但 worker 未调用 complete/block 时，补发 `completed_without_report` 完成事件并提示 lead 查看委派对话。run 终态会立即唤醒 scheduler 执行该收尾，心跳兜底；不依赖 worker 主动报告。随后 `deliverPendingDelegations` 投递。
- 委派不自动承接或完成 Task；Task 责任仍按 Crew lead 与 DM Agent 的现有规则判断。


## 边界

- 不恢复 Group、Public Channel 或 Project 公共频道的成员、唤醒或治理语义；界面与文档统一叫 Crew，不用 Group / Public Channel 的命名与唤醒语义。
- 不给 Crew 引入按成员自动同步、mention 级联、LLM 周期判定或空唤醒。
- 不把 Crew 的 lead 逻辑重建成第二套独立权限系统；lead 仍服从 Chat 治理与 Project 成员约束。

## 执行资源

CR3 的 Crew 资源协调器把需求、批准、占槽、授权和排空分开持久化，并统一使用 environment/workspace 模型。worker 用 `sprout_resource_request` 提交绑定原 delegation、attempt、run、instance 与操作范围的请求；`environmentId` 可指定已有工作空间句柄重新打开，省略时按 Project 当前 `environment_kind` 新建工作空间（`remote_machine` 由 Machine 绑定提供句柄，不在请求里凭空新建）。当前 lead 用 `sprout_resource_approve` 或 `sprout_resource_revoke` 决策，原执行 run 用 `sprout_resource_release` 归还；lead 也可为自身当前 run 申请资源。`sprout_resource_list` 列出本 Project 的工作空间句柄、类型、租约与资源状态，让 Crew 发现并重新打开释放后保留的 worktree/localmachine/container 工作空间。`sprout_resource_takeover` 让当前 lead 不需要原 worker 同意就能把已签发资源改派给同 Crew 的另一名运行中 worker 或自己：为目标 run 创建并批准同一工作空间与操作范围的请求，冻结来源并等待排空，排空确认后目标才取得新 generation 的授权；同一 `clientRequestId` 幂等，来源不是 active 或目标不属于本 Crew 时拒绝。

- 同一 Crew 的 client request id 幂等，异 payload 冲突。批准只进入 FIFO 队列，不代表获配；协调器在 immediate 事务中取得 Project × 工作空间唯一槽位与 Project 级容量（`maxLeases` 默认 4），经对应 provider 准备确 incarnation 后建立 Crew owner、实际执行 holder 的 authorization 与精确绑定原 run 的 grant，再放行 queued run 的 admission。dispatch 可在创建 worker run 的同一事务中登记并批准资源。请求持久化 `environmentId`、`incarnation` 与 generation；四类工作空间复用同一套 environment/lease/provider 实现，remote_machine 仍由 Machine 绑定槽位、当前连接与目录 observation 校验可访问性。
- Crew owner 与执行 holder 分开：`environment_lease` 记录 Crew，`lease_authorization` 记录实际执行实例，grant 绑定原 run/attempt/delegation/epoch 与操作范围。每次写入与下发还要检查请求的 `environmentId`/incarnation、grant 的有效期及批准的操作范围；worktree/localmachine/container 的工作区路径限定在各自根目录内，remote_machine 额外校验当前可访问的目录 observation 与 root revision。路径校验只约束工具参数，不是文件系统沙箱。DM 保留 instance owner 语义。
- 释放、撤销与接管都先冻结新写并进入排空，排空确认后才释放租约；释放遵循统一保留策略：worktree/localmachine 目录保留、源仓库分支不动，container 释放停止容器并保留卷；只有 Human 显式销毁才删除工作空间数据（worktree 保留源仓库分支，container 销毁时选择 keep/stop/remove）。工作空间释放后仍保留，可用 `sprout_resource_list` 发现并以原 `environmentId` 重新打开，不因反复申请耗尽 `maxLeases`。
- stop、委派终态或成员参与权消失立即冻结新请求与写入并排空；父 lead run 结束不释放 worker 的资源。换 lead 只受未结束的资源责任（含 Crew 名下租约）阻塞，活动 run 不再阻塞；正常移除成员仍受完整的活动责任阻塞。没有 pending mutation 的 held/孤立 Crew 租约先建立 recovery mutation，确认排空后才释放。外部已收回/替换的 lease（包括 Human force reclaim）在 reconcile 时结束 active 请求：确认排空后 released，有未确认排空则 attention，不能继续占槽。
- 排空通过现有工作空间 provider 与持久 fencing 协议推进；supervisor 目标由 provider 停止并确认进程排空，remote_machine 通过 Machine exchange 确认下发执行与 drain 收据；已有终态但没有 drain 收据的已下发执行仍占槽。Human force reclaim 独立保留“未确认排空”事实，请求进入 attention 并阻止自动分配给下一位 worker。事件 outbox 绑定原 run，交付确认独立于授权建立。

`lease_grant` 仍是唯一的执行授权事实，由协调器写入，带 environment/incarnation/generation、epoch、subject、attempt、expiry 及固定 run：

- 授予只由协调器在批准并取得槽位后写入，只接受同一 Crew 的 delegation 子对话里的 worker run；记录 Crew、授予者实例、被授予实例与 run、代次和请求 id。授权落地后 `lease_authorization.holder_instance_id` 是该 worker 实例；grant 用作授权来源与撤销依据。
- 授予与撤销都走现有 fencing 流程。旧代次的远端执行没有排空时，mutation 保持 `pending`；排空确认后 generation 加一，新授权生效，旧 grant 一并标记撤销。撤销同样先进入 fencing，不能提前宣布 worker 已停。
- 同一工作空间同时只有一份可写授权。lead 想更换 worker 时先撤销旧授予，再授予新的实例；不允许两个 worker 并行写同一工作空间。
- worker 与 Crew lead 都不会获得旧的 `sprout_lease_*` 工具，服务端也拒绝他们调用租约 mutation、挂靠、领取或撤销挂靠，不能借 escrow 路径绕过。Crew 的分配只由 `sprout_resource_*` 协调器完成，旧入口只服务 DM。lead 变更后，新 lead 通过协调器撤销原 lead 授予出去的授权。
- worker 离线时撤销保持 `fencing`，不做超时自动释放。只有 Human 可以在租约页强制收回，且结果显式标记为未确认排空；不能把离线当作已排空。
