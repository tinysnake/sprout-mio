# Approval Cards 后端契约（UI 阶段接入基线）

本页记录已实现的审批卡片数据、状态机、Agent 工具、服务端方法与 feed。方案 A 生产 UI 已接入，使用者入口见 [Feature map](../feature-map/approval-cards.md)。实现入口：`src/contracts/approval-card.ts`、`src/db/schema.ts`（migration `0076`）、`src/domain/approval-card.ts`、`src/server/functions/approval-card.ts`、`src/extension/approval-tools.ts`。

## 1. 实体与落库

- `approval_card` 独立实体，绑定 `projectId / chatId / anchorMessageId / author(profile, instance, run)`。创建时在同一个 immediate 事务里写入来源 Chat 的 Agent 消息锚点与卡片，不依赖 run 的最终 assistant message。锚点消息在 `message.approvalCard` 上带 `{ cardId, kind, status, title, latestAnswerRevision, deadlineAt, resolvedAt }`，Chat 时间线条目据此双向跳转。
- `approval_answer_revision` 不可变，`(cardId, revision)` 唯一；首次提交为 `revision=1`，修正为完整答案的新 revision。答案消息同步写入来源 Chat。
- `approval_edit_session` 有限期编辑会话（5 分钟），同卡最多一个 active；支持 `touch`、`exit`、超时回收、提交与归档竞态。
- `approval_read_marker` 按 `(cardId, userId)` 记录 Human 已读；未读只在同一 Human 跨入口同步。
- `approval_delivery` 持久结果投递：`blocking_outcome`（首次解除等待）与 `answer_result`（修正/非阻塞结果）路径分离，覆盖 pending / claimed / bound / delivered / attention / canceled；`dedupeKey`、claim 到期回收与按序 revision 保证重启、重试、竞态不重复投递或不误唤醒。

## 2. 类型与状态

- kind：`blocking`（阻塞等待）、`answer_needed`（非阻塞需回答）、`report`（只读报告）。
- status：`waiting` / `pending` / `unread` / `answered` / `read` / `canceled` / `timed_out` / `interrupted` / `archived`。
- resolution：`answered` / `read` / `canceled` / `timed_out` / `interrupted`。
- 阻塞默认无 deadline；给出 `deadlineAt` 时可配 `timeoutMessage`，到点写明确超时结果。首答到达即时解除等待；原健康 run 通过领取的 `blocking_outcome` 收到 tool result，重复等待返回 `deduplicated: true`。重启后旧 run 已退出时保留卡片，首答绑定新 run 的输入。显式 stop 立即打断尚未首答的阻塞卡、归档该 run 已答卡，并停止待投递结果；失权或成员失效进入 `attention`。
- 同一等待 run 收到新的可投递消息时，未答阻塞卡以 `interrupted` 结束并从仪表盘移除（Chat 保留记录）；已答/已提交卡保留。已取消/超时/打断的卡在 5 分钟只读期后归档。
- 已读卡可发起编辑（5 分钟，活动刷新倒计时，提交/主动退出/到期都重启 5 分钟归档倒计时）；未读取消卡立即从仪表盘隐藏，已读/归档卡取消原地保留元数据，已提交答案永久保留。
- Agent 只能取消自身发出的卡（含编辑中）；Agent 取消不改写已有报告结果，未读时隐藏，已读 5 分钟后归档。

## 3. Agent 工具与委派边界

Pi extension 注册 `sprout_approval_create`、`sprout_approval_await`、`sprout_approval_get`、`sprout_approval_cancel`，通过 `approval_mutate` remote call 走既有 run grant 身份（project/chat/agent/run 来自 grant，不接受调用方伪造）。发卡指南见 `src/extension/approval-guide.ts`，已注入非委派、非助理 Agent 的 system prompt。

- 允许：DM、Crew、普通 thread 的工作 Agent。
- 禁止：委派子对话（delegation worker 的工具暴露与 allowlist 均剔除审批工具；域层同样拒绝 delegation/已归档 chat）。
- 写卡输入为一张卡多题：`questions[].{id,type,html,required,options}`，题型 `single_choice / multi_choice / short_text / long_text`，题目与选项 ID 稳定唯一。自定义 HTML 仅作题干/选项视觉，答案控件与整卡提交由 Sprout 持有；HTML 不拥有提交行为。UI 渲染需按现有 iframe 隔离基线处理（禁脚本/外部网络，不承接提交）。
- `sprout_approval_create` 对 `blocking` 默认 `wait=true`（按 20s 分片调用 await 直到结果）。默认等待模式在创建事务内预留 tool result 的领取权，覆盖创建响应与首个 await 之间的快速提交竞态。成功创建并等待、后续有效的等待分片及首次 tool result 刷新活跃 run grant 的 15 分钟有效期；已过期或撤销的 grant 不能续期。`wait=false` 后可显式 `sprout_approval_await`。`answer_needed` / `report` 立即返回。

## 4. 服务端方法与输入输出

所有 Web 方法经 `requireSession` 且仅项目创建者（Human）可访问；其他 Human 返回 `forbidden`，不存在/不可见返回 `not_found`。返回统一 `AppResult`（成功 `ok/data/requestId`，失败 `ok:false/error:{code,message,requestId}`，Zod 失败附 `fieldErrors`）。

`src/server/functions/approval-card.ts`：

| Server function              | HTTP | 输入（Zod）                                             | 输出                                                                                                                                                                 |
| ---------------------------- | ---- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getApprovalDashboardFn`     | GET  | `{ projectId }`                                         | `ApprovalDashboard`：`blocking`（按到期时间、等待时长）、`nonBlocking`（最新优先）、`recent`、`counts{unreadCards,blockingPending,blockingUnread,nonBlockingUnread}` |
| `getApprovalCapsuleFn`       | GET  | `{ projectId }`                                         | `ApprovalCapsule`：当前 Project 所有待首答阻塞卡（含已读）、`pendingCount`、`unreadCount`                                                                            |
| `getApprovalHistoryFn`       | GET  | `{ projectId, limit?, cursor? }`                        | `{ items, nextCursor }`，已归档独立分页                                                                                                                              |
| `getApprovalCardDetailFn`    | GET  | `{ cardId }`                                            | `ApprovalCardDetail`（含 `revisions`；读取不自动记已读）                                                                                                             |
| `readApprovalSourceWindowFn` | GET  | `{ cardId, before?, after?, limit? }`                   | `{ cardId, chatId, anchorMessageId, window }`，窗口复用 Chat 历史游标与 `messageSchema` 条目                                                                         |
| `submitApprovalAnswerFn`     | POST | `{ cardId, expectedRevision, answers, editSessionId? }` | `ApprovalCardDetail`；修订要求 active edit session 与匹配 `expectedRevision`，整卡校验一次提交                                                                       |
| `startApprovalEditFn`        | POST | `{ cardId, expectedRevision }`                          | `ApprovalCardDetail`                                                                                                                                                 |
| `touchApprovalEditFn`        | POST | `{ cardId, editSessionId }`                             | `ApprovalCardDetail`（刷新活动与 5 分钟到期）                                                                                                                        |
| `exitApprovalEditFn`         | POST | `{ cardId, editSessionId }`                             | `ApprovalCardDetail`（退出只读，5 分钟后归档）                                                                                                                       |
| `cancelApprovalCardFn`       | POST | `{ cardId, expectedStateRevision?, reason? }`           | `ApprovalCardDetail`（仅阻塞待首答可取消）                                                                                                                           |
| `markApprovalCardReadFn`     | POST | `{ cardId }`                                            | `ApprovalCardDetail`（幂等；report 首次已读立即归档）                                                                                                                |

UI 标记已读时机：Chat 可见滚动区域包含来源条目、点击仪表盘卡片任意区域、从阻塞胶囊展开卡片；仪表盘列表仅露出不记已读。黄色未读卡数量用 `counts.unreadCards` 与现有 Chat 未读并排，仪表盘红点用 `counts.unreadCards > 0`；胶囊角标用 `pendingCount` / `unreadCount`。HTML 未读/已读/取消/归档竞态由 `stateRevision`、`read`、`hiddenFromDashboard`、`archiveAt`、`editSession` 驱动；打开时若已取消必须立即显示“本卡片已取消”并停填。

领域层直接导出（`src/domain/approval-card.ts`，测试与后续路由/定时任务用）：`createApprovalCard`、`awaitApprovalCard`、`getApprovalCardForAgent`、`cancelApprovalCardByAgent`、`submitApprovalAnswer`、`startApprovalEdit`、`touchApprovalEdit`、`exitApprovalEdit`、`cancelApprovalCardByHuman`、`markApprovalCardRead`、`getApprovalCardDetail`、`getApprovalDashboard`、`getApprovalCapsule`、`listApprovalHistory`、`readApprovalSourceWindow`、`processApprovalDeliveries`、`sweepApprovalCards`、`nextApprovalSweepDueAt`。

## 5. 错误

- 域错误 `ApprovalError.code`：`not_found`、`forbidden`、`conflict`（版本/状态/编辑会话竞态、重复约束）、`validation_failed`（答案不完整/类型不符/未知选项/必填缺失/题目约束）。
- 经 server function 映射为 `AppResult` 错误码同名；未知错误为 `internal`。未登录沿用 session 错误。
- Remote gateway 额外：`remote_grant_invalid` / `remote_run_inactive`（401）、`forbidden`（403，权限/委派拒绝）、`validation_failed`、`not_found`、`conflict`。Agent 只能读写自身在同一 Project 的卡；跨 Project 的 `projectId` 一律拒绝。

## 6. Feed 与时间线刷新

- 复用现有 change feed：`GET /api/events?topics=project:<projectId>,chat:<chatId>`（`topicKind` 仅接受已登记 `project:` / `chat:` 主题，最多 8 个）。审批卡创建/首答/修正/编辑/取消/超时/打断/归档/已读与投递变化都会 `publishProjectChange` 并通知 scheduler；前端收到对应主题后重取 `getApprovalDashboardFn` / `getApprovalCapsuleFn` / `getApprovalCardDetailFn` / `getApprovalHistoryFn` 与 Chat 消息窗口，并结合安全轮询（`CHANGE_SAFETY_POLL_MS.project=30s`、`chat=15s`）兜底。
- 来源 Chat 消息的 `approvalCard` 摘要随消息读取返回；从仪表盘进入用 `getApprovalCardDetailFn` 与 `readApprovalSourceWindowFn` 定位锚点，从 Chat 条目回卡片用消息上的 `approvalCard.id`。
- 定时兜底由 `src/server/scheduler.ts` 驱动 `sweepApprovalCards`（超时、编辑/归档到期、投递重试与 attention 处理），`nextApprovalSweepDueAt` 参与下一唤醒时间计算。

## 7. 已实现边界与未证项

已验证：新鲜 SQLite migration；原子卡片+锚点；人类创建者授权、跨项目、delegation 拒绝、Agent 仅取消自身卡；阻塞首答即解除、重复等待幂等、超时/取消/打断、重启后新 run 绑定与旧 run 已停 attention、繁忙/空闲投递与修正按序幂等、显式 stop 不唤醒、未读/已读/胶囊计数、编辑会话与归档竞态、来源窗口；真实 grant 网关 create/await/get/cancel；extension 工具经真实 HTTP remote client 的解析与超时扩展。

真实 Pi SDK 验证：`bash scripts/verify/x-remote-tools.sh` 使用本地协议模型 fixture、真实 runner、SQLite 和 grant 网关，证明首个 await 前提交的答复仅以 tool result 送达原 run，原 run 正常完成而且没有重复 run。非阻塞答复与修正使用现有 `agentRunInput`，繁忙 run 的审批输入保持未投递，由正常结束时的 round handoff 转到下一轮；领域测试覆盖该交接。

方案 A 技术验收：生产构建、类型检查、相关 14 个测试文件 131 个用例通过。`bash scripts/verify/approval-ui.sh` 的 51 项浏览器检查通过，覆盖桌面及手机 viewport、首答与修正、五分钟编辑退出（加速时间）、取消/超时、历史分页、Chat 定位、多窗口已读、胶囊与通知。HTML 大图随内容调整高度，sandbox 保持禁止脚本与表单提交，CSP 限制所有外部资源。

2026-12-23 Human 通过真实页面评审确认方案 A 及反馈后的手机顶部返回箭头、Cards 标题与菜单首位，要求收尾合并。待单独验证：真实外部模型的长时间分片 await、模型网络故障、真实手机设备、多端同时编辑/提交的 UI 表现。
