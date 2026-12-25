# Project Lead 与协作开发计划

> [Stage 4 小助理担任项目负责人](../plans/assistant-project-lead.md) 已明确后续负责人身份和协作资格。独立回复流合入后实施，以下保留实施前的契约与验证依据。

状态：PL-1 到 PL-5、PL-UI 与 PL-6 技术集成已完成，待 Human 页面评审；技术验证记录见 [交付说明](project-lead-collab-pl-delivery.md)。Project Lead、协作和系统事件的产品方向已确认。

## 已确认的产品契约

- **Project Lead** 是 Human 授予现有 Agent 的项目职责。首位加入项目的普通 Agent 自动担任 Project Lead。项目已有普通 Agent 后始终有一位负责人，Human 可以换任。同一个 Agent 可以同时担任 Crew Lead。Crew Lead 处理 Crew 内部的问题，Project Lead 负责项目级、跨 Agent 和跨 Project 的协调，以及项目级需要大模型介入的判断。小助手与项目内 Agent 的主动沟通由 Project Lead 接口承接。
- **协作**是 Chat 类型 `collab`，与话题 `thread`、委托 `delegation` 并列。Agent 协作用 `collabKind: "agent"`，支持 Agent ↔ Agent、Agent ↔ Crew。普通协作挂在双方原 Chat 的右栏「子会话」中，两个入口打开同一条 Chat。协作拥有独立的消息历史与运行上下文，对 Human 可见。
- Agent 使用两个工具来开启和继续协作。工具说明和提示词统一引导 Agent：对方需要采取行动、回答具体问题或补充关键信息时才请求唤醒。确认收到、致谢和最终结论只写入协作记录。得到结论或明确阻塞后结束本轮。首版采用提示词治理往返次数。
- **小助手大脑**使用 `collabKind: "brain"`，是每个小助手 DM 的稳定只读任务记录，不参与 Agent 协作或系统事件；右栏「协作」中显示「大脑」卡片与任务状态，详情见[原生助理契约](../assistant-core.md)。
- **系统事件**使用 `collabKind: "system"`。一个 Project 有一条固定的「系统事件」协作，挂在当前 Project Lead 的 Chat 中。系统写入事实和唤醒请求，Project Lead 在其中记录判断与处置。同一条会话可容纳多起事件，事件状态按各自 ID 跟踪。更换 Project Lead 时保留会话和事件历史。

## 首版实现默认

### Project Lead 的任命与权限

- 首位有效普通 Agent 加入 Project 时，在同一事务自动任命为 Project Lead，注册时自带的默认 Agent 也走同一规则。已有项目按成员加入时间回填首位有效普通 Agent，同一时间按 Agent Profile ID 确定顺序。项目创建后尚无候选成员时，设置显示「等待首位 Agent」。Human 可在 Project 设置里换任其他有效的普通 Agent 成员。保存项目内的 Agent 身份，投递时解析其规范 DM 入口与执行身份。清空任命，以及移除或使现任失去候选资格的请求均拒绝。需要移除现任时先完成换任。
- Project Lead 使用原 Agent Profile、模型、工具和租约权限。在承担项目职责的 run 中注入当前任命和职责。Crew Lead 或独立 Agent 通过协作把项目级事项交给 Project Lead，由它用自己的模型判断和处理。Human 继续审批需要其确认的工作和强制收回租约。跨 Project 事项由各 Project Lead 处理本项目一侧，小助手经 Human 授权把问题或必要摘要交给目标项目的 Project Lead，项目间继续以原访问权限为边界。
- 换任以本次保存为界。系统协作入口与尚未接手的系统投递随当前任命重新解析。新任从同一 Chat 的可见历史建立自己的 Pi session。已开始的 run 保留执行者及审计记录，后续读取和投递按当前权限校验。需要 Human 确认的旧提案目标如果变更，重新提案。

### 协作的存储与投递

- 复用现有 Chat、消息、AgentRun 与 Pi session 基础。协作记录持有双方入口及参与端身份。两端列表按同一个 `chatId` 关联，同一参与端在该协作内续用自己的 Pi session。另一端只通过共享消息取得上下文。协作正文与运行输入都按协作范围处理，防止通过运行复用把协作自动带入 Human DM、Crew 或其他分身。需要同步的结论写摘要或链接。
- 拟用 `sprout_collab_create` 开启一条协作并写入首条消息，`sprout_collab_send` 按协作 ID 追加消息。请求带显式的是否唤醒，默认只写记录。Crew 入口交给 Crew Lead。继续发送时从当前 run 与服务器记录验证发送者、目标端和 Project，避免凭 Chat ID 取得普通 DM、Crew 或第三方协作的读写权。
- 消息写入与需要唤醒时的 run input 按现有持久化投递约定提交。同一请求重投只产生一条消息和一次唤醒，记录型消息只有消息。接收方正在运行时沿用现有排队与接续规则。成员失效或目标变化时明确标出投递状态，便于从记录区分已写入和已投递。
- 助理沿用 Human 权限范围内的观察与 watch。助理发起的工作提案转到目标 Project Lead，并在这次操作的协作里投递。确认前展示目标项目与负责人，复核当前任命、来源权限和确认版本。Project Lead 的工作结果与请 Human 决定的事项沿现有助理回执和通知路径返回。项目还没有首位 Agent 时，明确提示 Human 先添加成员。已任命的 Lead 暂时无法执行时，显示相应的投递状态。

### 系统事件的采集和恢复

- 复用协作模型，按 Project 唯一约束并按需建立系统会话。系统来源用现有受信系统消息入口，无需创建系统 Agent。保存事件 ID、分类、影响范围、首末观测时间、状态及 Machine、租约和 Run 引用。人能在系统会话里看到最近事实，Project Lead 可通过受限的事件引用读取有权查看的状态。记录归类所需的结构化错误和安全摘要。需要 Human 决定时，Project Lead 将问题和事件链接交给有权接收该项目通知的小助手，事件详情继续由所属 Project 授权。
- **租约争用**以现有的等待结果为入口。Crew 内排队按已有规则处理，等待超时且阻塞来自其他 Crew 或独立 Agent 时送交 Project Lead。相同 Project 与 Machine 的持续争用更新同一事件，补充实际持有方、等待方、队列和相关 run。释放、交接和排空继续校验当前租约与 generation。Project Lead 可以协调持有者释放、交接或安排换机器。Human 强制收回沿用现有入口。
- **网络和模型上游故障**从 Worker 连接状态与可分类的 run 失败提取事实。实际达到现有离线判定的 Worker 形成网络类信号。多个不同 run 在同一 Project、同一上游范围内于短时间发生同类上游错误时，记录为疑似共同故障。分类覆盖明确的连接异常和上游暂时不可用。普通任务错误、用户取消、单 run 自身错误走原路径。事件附失败和恢复依据，区分已观察的事实与 Project Lead 的判断。
- 系统先保存事件，再安排 Project Lead。重复信号更新同一活跃事件，首次达到处理条件、影响范围实质扩大或出现恢复依据后有待处置事项时，才安排下一次唤醒。系统按状态合并待处理通知，换任、进程重启和重复扫描后从持久化状态恢复。系统事件在项目等待首位 Agent、Lead 执行环境离线或上游失效时仍可保存。当前 Lead 可用后接着处理，并按 run 的实际状态判断哪些工作可安全重试。恢复可依据 Worker 重连或同一上游的成功运行。恢复不明时保留待处理事实，投递按有退避的恢复路径再次尝试。Lead 自己处理故障时的运行失败也更新原事件。系统对业务 run 的重试由 Project Lead 按副作用和既有权限判断。

## 编排单元与验收

每个单元从集成基线独立派发，`depends_on` 以对应单元已集成为准。下表中的验证是实现时的验收条件，现有测试和 gate 是回归入口。

| 单元                       | `depends_on`                      | 交付与验收                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PL-1 任命与共享契约        | 无                                | 在 Project domain/API 接通首位 Agent 自动任命、已有项目回填、换任及成员移除检查。冻结 `collab`、两种 `collabKind`、参与者和系统会话唯一键的共享契约与 schema；同步 Chat 枚举、作用域和数据库约束的相关读者。验证 Human 权限、首位加入和 bootstrap 任命、已有项目回填、并发加入只任命一位、后续加入保留现任、兼任与换任、拒绝清空或移除现任，以及已有 Chat 类型照常读写。复跑 `tests/project.test.ts`、`tests/thread.test.ts` 与现有 Crew 验证。 |
| PL-2 Agent 协作闭环        | PL-1                              | 实现协作创建、查询、两端关联、按 ID 续聊、运行上下文和两项工具。用真实 domain/gateway 与模型 fixture 验证从 Agent 发起后由另一 Agent 或 Crew Lead 接收、反向追加、显式唤醒、静默记录、重试幂等与重启续接。核对同一 Chat ID、独立 session、权限拒绝以及旁路上下文隔离。复跑话题、委托、Pi session 与 turn semantics。                                                                                                                            |
| PL-3 小助手接 Project Lead | PL-2                              | 接通助理提案、确认、Project Lead 收件、结果回执与 Human 决策。验证有权限的跨 Project 协调、无权限目标、尚无首位 Agent、确认前换任、重复确认与助理观察仍可读原范围。复跑 `tests/assistant-core.test.ts`、`tests/assistant-gateway.test.ts` 和助理 gate。                                                                                                                                                                                         |
| PL-4 系统协作与待处理投递  | PL-2                              | 建立项目唯一系统协作，支持事件更新、待处理通知、任命变更和重启恢复。用 fixture 注入事件，验证多个事件共用一条 Chat、重复扫描合并、无模型时可读、Lead 重新可用后完成待投递、换任保持历史、需要 Human 拍板时能送出问题与事件链接，以及普通 Agent 工具无法伪造系统消息。助理投递先用 fixture 验证授权交界。                                                                                                                                        |
| PL-5 租约和故障接入        | PL-4                              | 接租约等待、Worker 状态和结构化 run 失败。通过隔离库及 fixture 验证 Crew 内排队、跨 Crew 超时、同机争用合并、多 run 共同故障、局部故障、恢复依据与转交 Human。保留既有 FIFO、排空、fencing 和 Human 强制收回行为。复跑 `tests/p8b-lease-wait.test.ts`、`tests/crew-resource.test.ts` 和现有租约、远端运行 gate。                                                                                                                                |
| PL-UI 页面接入             | PL-1、PL-2；系统状态联调依赖 PL-4 | 确认的协作入口是 Chat 右栏「子会话」的「协作」。复用这一入口展示双方打开的同一会话和 Lead 的「系统事件」。Human 选定 B「弹窗与详情」。Project 设置显示自动任命结果并用弹窗确认换任，协作和系统事件状态在会话内按需展开。覆盖等待首位 Agent、自动任命、换任、双侧会话入口、同一事件历史和故障期间可见性。用浏览器验证桌面和窄屏，再交 Human 操作真实页面。                                                                                       |
| PL-6 集成与交付            | PL-3、PL-5、PL-UI                 | 更新 Feature map 和使用入口，验收系统事件由 Project Lead 处置并经小助手递交 Human 决策的完整路径。跑端到端和完整 `pnpm verify`，记录被验 HEAD、fixture 使用范围、真实 run 和 Human 体验结论。                                                                                                                                                                                                                                                   |

本轮 UI 设计与 PL-1 到 PL-5 功能开发在独立 worktree 中并行。设计选定且功能线交付后，另派集成 Agent 实施 PL-UI 和 PL-6。涉及共享 schema、Chat 契约或 Agent 网关工具表的变更由集成 owner 排顺序，保证单写者。迁移编号按集成时的实际基线确定，`pnpm db:generate` 由集成 owner 执行。会话路由生成物随集成重建。

PL-5 的上游错误归并窗口与最少失败数由实现单元根据已有结构化信号定为常量，并用可控时钟覆盖阈值前后；检测依据、恢复条件和实际默认数值写进交付记录。PL-UI 以 [B 方案设计稿](project-lead-collab-ui/index.html)和[前端集成 brief](project-lead-collab-ui/brief.md)为准。集成技术验收后由 Human 操作真实页面。

## 代码与验证入口

- **任命和协作。** Project 入口在 [Project domain](../../src/domain/project.ts) 和 [Project server functions](../../src/server/functions/project.ts)。Chat 类型与成员约束在 [Chat 契约](../../src/contracts/chat.ts) 和 [数据库 schema](../../src/db/schema.ts)。参考 [Thread domain](../../src/domain/thread.ts)、[Agent 工具网关](../../src/server/remote-agent-gateway.ts) 和 [子会话右栏](../../src/components/chat/crew-rail.tsx) 接通入口、引用和投递。
- **助理和系统事件。** 复用 [原生助理契约](../assistant-core.md) 的确认与回执。故障采集从 [租约等待](../../src/domain/lease-wait.ts)、[远程工具](../../src/extension/remote-tools.ts)、[Worker gateway](../../src/server/worker-gateway.ts) 和 [Pi run](../../src/server/pi-host/run.ts) 进入。既有状态边界见 [Machine 与 Lease 功能页](../feature-map/machines-leases.md) 和 [Chat 与 Run 功能页](../feature-map/chat-runs.md)。
- **验证。** 单元先跑相关测试及现有 `crew-delegation`、`n-pi-session`、`o-turn-semantics`、`assistant-core`、`crew-resource` 门禁，集成方按[验证约定](../verification.md)复跑变更入口。故障、重试、换任和恢复使用可控时钟与 fixture 覆盖。新增回归用例先验证目标故障在旧行为下确实出现，再验证修复后的可观察结果。实际模型验证单独记录。真实页面体验按 [Human Review](../human-review.md) 收尾。
