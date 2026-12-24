# Chat-side Stage 2 设计

本文记录已确认的设计和实施前待定事项。Stage 2 让 chat-side 在当前 Project 内回答「谁在做什么」「这件事做到哪一步了」「现在有什么需要我介入」。同一个 Agent 可以有 `chat-side` 和 `working-side`，代码内部值为 `chat` 和 `working`。普通 Agent 默认只运行 working-side。Stage 2 依赖 Stage 1 提供的运行身份与 side 授权。现行实现另见 [原生助理契约](../assistant-core.md) 和 [助理功能图](../feature-map/assistant.md)。

## 工具与授权

- 所有启用了 chat-side 的 Agent 默认获得一个统一的只读入口 `sprout_observe`，覆盖 DM 和 Crew。小助理的 chat-side 在自己的 DM 中另外拥有 `sprout_watch`。两个工具随对应能力注册。
- Gateway 从当前已授权的 run 取得 Project 和 Human。两个工具的输入去掉 `projectId` 和 `targetProjectId`。从对象 ID 或游标解析出的目标必须属于当前 Project。每次查询都按 Human 当前的读取权限过滤对象、正文和关联引用。DM 和 Crew 使用同一规则，Crew 中可以查询该 Human 有权读取的其他 Chat，包括私聊。越权查询采用与对象不存在一致的响应。
- chat-side 负责即时回应、判断、澄清与交办转接。工作执行与协调归 working-side，沿用已有的工具、资源和审批约束。文件、shell、Git、远端执行，以及 lease、memory 和 resource 的变更能力留在 working-side。只读视图只投影业务事实。
- 取消独立的 `propose` 工具和新提案流程。Human 明确交办后，working-side 可以自行执行或协调其他 Agent。需要扩大交办范围，或已有流程要求 Human 确认时，由 working-side 走 `approval`，收到结果后继续处理。单纯询问原因或进度走只读查询。[现有确认与交办](../assistant-core.md#确认与交办) · [Approval Cards 契约](../p3/approval-cards.md)

## `sprout_observe` 输入与结果

`view` 必填。各视图只接受自己的对象选择字段。以下表约定字段含义，具体分页字段名和配额在实施前确定。模型可直接使用结果里的源对象 ID，无需从标题或消息正文中提取 ID。

| `view`      | 对象选择                    | 首次结果与后续查询                                                                                                                                               |
| ----------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`   | 当前 Project 由 run 决定    | 返回 Agent、顶层 Chat 及它们的一层直接子会话。Agent 条目保留 `agentProfileId`，即使还没有 DM。Agent 与顶层 Chat 可分别续页。更多子会话从对应的 `chat` 视图展开。 |
| `chat`      | 必填 `chatId`，可选 `runId` | 默认返回上下级关系、近期消息、run 概况和委托状态。消息、子会话和 run 可分别续页。传 `runId` 时返回该 run 的活动详情，并校验它属于指定 Chat。                     |
| `task`      | 可选 `taskId`               | 省略 `taskId` 时列出当前 Project 的可见 Task。指定时返回详情、可见的关联 Chat 和已有阻塞线索。                                                                   |
| `attention` | 当前 Project 由 run 决定    | 返回待处理审批摘要、与工作相关的租约占用或待处理状态，以及工作记录中已有的阻塞原因。用源对象 ID 或可用的来源链接定位详情。                                       |

所有成功响应带 `observedAt`，表示此次读取时间。列表使用有界默认页和最大页，续页游标绑定 Project、视图、对象及对应列表。各列表使用确定排序，最大的 Chat 也只能返回有界的一页。截断或还有下一页时用结构化字段说明，空列表表示本次查询没有符合条件的可见记录。状态和原因来自现有业务记录，记录缺少原因时据实返回。优先复用 Chat、Task、委托、Info Hub 和 Approval Cards 的域查询与权限校验，再投影成简洁结果。[现有观察实现](../../src/domain/assistant.ts) · [Info Hub 决策](../info-hub-decisions.md) · [审批收件箱](../feature-map/approval-cards.md)

### Chat 树

- `project` 视图默认展开一层。节点带 `chatId`、名称和是否还有可见子会话，分支注明协作、话题或委托关系。结构允许逐层展开，`chat` 视图返回当前节点的可见上级与一层直接下级。
- 同一条协作 Chat 可以从 Project Lead 和另一位 Agent 各自的 DM 找到。两个分支返回同一个 `chatId`。模型汇总消息和进度时按 ID 去重，导航时保留两条关系。委托的下一级通过继续查询对应的 `chatId` 展开。
- 从上级、下级、Task、run 或委托返回 Chat 引用时都按当前 Human 的可见范围过滤。视图中的父子关系沿用实际业务来源。[协作入口](../feature-map/project-lead-collab.md) · [话题会话实现](../../src/domain/thread.ts) · [委托实现](../../src/domain/delegation.ts)

### 模型何时查询

工具描述用用户问题给出入口。「谁在做什么」先看 `project`，「这段会话做到哪一步」看 `chat`，「这项任务现在是什么状态」看 `task`，「有哪些要我处理」看 `attention`。从已有 ID 开始查即可。用户询问当前状态时按结果的 `observedAt` 和问题需要重查。回答引用可见的源对象，只有记录支持时才给出具体阻塞原因。

## `sprout_watch`

仅在小助理的 chat-side DM 中提供。用当前 Project 内的 `chatId` 指定目标，可开启、停止或调整周期。Human 明确提出操作且目标明确时直接生效，目标不明确时先澄清。首次开启少一次确认，周期沿用现有默认 300 秒和 60–86400 秒范围。结果回执说明目标、当前状态和周期。

关注继续按 Chat 汇总变化，摘要发回小助理 DM。停止关注应幂等，工作继续按原流程运行。采集与投递时复查目标可见性和关注状态。通用 Agent 的 DM、Crew 和 working-side 不注册此工具。[现有关注与通知契约](../assistant-core.md#watch时钟与通知)

## System prompt 与旧观察结果

- 在 chat-side 会话建立时把当前 Project 的 ID、名称和配置简介，以及 Agent 的身份和配置职责写入固定的 system prompt。已有会话沿用建立时的值。成员名单、Chat 树、任务进度和待办通过 `sprout_observe` 按需读取。授权始终以 Gateway 校验的当前事实为准。[现有 prompt 组装入口](../../scripts/pi-host-runner.mjs)
- 每条 `sprout_observe` 结果在携带它的前两次模型请求中完整发送。计数单位为模型请求，包含同一个 Human 回合中连续发生的多次请求。从第三次起，只在发给模型的上下文中把该结果正文替换为固定提示「此观察结果已过时。如仍需该信息，请重新调用 `sprout_observe`。」原始会话记录保留。新查询重新计数并带上新的 `observedAt`。[SoL-Pi 默认值](https://github.com/NVlabs/SoL-Pi/blob/d3a1fab9d18da573abcb3a2660cd60417f190d1d/src/sol-pi/extensions/observation-pack/observation.ts#L15) · [SoL-Pi 上下文投影](https://github.com/NVlabs/SoL-Pi/blob/d3a1fab9d18da573abcb3a2660cd60417f190d1d/src/sol-pi/extensions/observation-pack/index.ts#L144)
- 首次替换正文可能让该位置后面的缓存失效。固定占位便于后续请求复用已经替换过的前缀。观察结果的读取时间和两次发送上限分别服务于回答新鲜度和上下文体积，验收分别测量。

## 已排除或后置的方案

| 方案                                                                     | 理由                                                                                                  |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 为每个对象提供独立只读工具，或把工具拆成独立可配置的插件                 | 模型用一个入口按问题选择视图。默认注册提供一致的使用方式。                                            |
| 跨 Project 观察与关注                                                    | Project 由当前 run 决定，状态与操作都沿当前项目边界。                                                 |
| 在 Crew 中限制 chat-side 查询其他可见 Chat                               | 采用 Human 的可见范围，便于从当前问题追到相关私聊和子会话。                                           |
| 为首版暴露远端执行列表、详情、原始日志、完整租约详情、审批表单和历史答案 | 首版用 run 活动、已有阻塞原因、关联租约状态和待处理审批摘要回答进度与介入问题。详细资料留在原有页面。 |
| 保留独立 `propose`，或给通用 Agent 增加 `watch`                          | working-side 处理交办与协调，需要 Human 决定时复用 `approval`。持续关注是小助理能力。                 |
| 引入完整 ObservationPack、通用历史压缩或自动注入完整动态状态快照         | Stage 2 只处理 `sprout_observe` 的过期上下文。过期后重查当前事实，历史归档和召回机制留待后续设计。    |

## 验收

- **注册和权限**。普通 working-side、通用 chat-side DM、通用 chat-side Crew 和小助理 DM 分别核对工具注册与 Gateway 授权。覆盖旧项目选择字段、跨项目对象、跨项目游标、撤权后的重查，以及未经授权的工作工具调用。验证 Crew 中可查询 Human 有权查看的其他私聊。
- **结果和分页**。对四个视图各验证空结果、首屏和适用的续页。大列表有确定顺序和上限。核对两边 DM 指向同一个协作 `chatId`，话题和多级委托可逐层展开，run 归属校验生效，隐藏关联 ID 不出现在结果。检查审批、租约与远端执行的返回深度。
- **关注和交办**。小助理收到明确指令时开启、停止或改周期，停止能重试，普通查询不创建关注。摘要只投递到小助理 DM，撤权后待发内容被抑制。普通状态查询不发起工作，明确交办走 working-side，需要确认时走既有 `approval` 路径。
- **真实 Pi 请求**。验证 system prompt 在同一会话内保持一致，结果前两次完整发送，第三次仅有固定提示，原始记录仍可读取。覆盖同一个 Human 回合内的连续模型请求，以及近期结果需要重新读取当前状态的场景。用同一组查询对比缓存命中或缓存 token、重复查询次数、旧状态误用，分别记录测量结果。

沿用定向的助理、Gateway、watch 和审批回归，增加覆盖 Stage 2 新契约的用例。原生助理的 portable 回归入口为 `bash scripts/verify/assistant-core.sh`。这些是实施验收要求。[验证约定](../verification.md) · [助理验证入口](../assistant-core.md#验证入口)

## 实施落定

1. **配额、续页与排序**。契约常量 `OBSERVE_LIMITS`（`src/contracts/assistant.ts`）集中定义：默认页 20、最大页 50；消息 20/50，run 10/20，任务与审批/租约/阻塞摘要 20/50。标题最多 200 字符，消息正文最多 2000 字符，任务正文与阻塞原因最多 4000 字符，run 活动默认 10 条、每条摘要最多 500 字符，任务清单默认 50 项、每项最多 500 字符；截断用 `truncated` 标记。独立续页字段：`project` 为 `agentCursor`/`chatCursor`；`chat` 为 `messageCursor`/`childCursor`/`runCursor`/`delegationCursor`；`task` 为 `taskCursor`，传入 `taskId` 时详情内列表直接截断；`attention` 为 `approvalCursor`/`leaseCursor`/`blockerCursor`。游标绑定 Project、视图、对象与对应列表，不能跨列表或跨 Project 混用。排序：Agent 按名称后 ID，顶层 Chat 按最近更新后 ID，消息按时间后 ID，子会话/任务按更新后 ID，run 按排队时间后 ID，委托按更新后 ID，审批按创建时间后 ID，租约按环境后 ID，阻塞按时间后来源 ID。摘要字段只投影源对象 ID、名称、状态、时间、计数与必要短摘要。大 Chat 与多层 Chat 测试通过 `observeResponseSchema` 校验有界响应。
2. **迁移与入口切换**。`drizzle/0084_chat_side_stage_2.sql` 为非破坏、可重试数据迁移：新增 `agent_profile.chat_side_assistant` 并据历史 `purpose = "assistant"` 回填；保留全部旧提案、事件、watch 与摘要历史，把旧 `pending` 提案置为 `revoked`（不可再确认），把不满足当前 Project 边界的 watch 置为已撤销并删除其游标，把旧 watch intent 与对应未决提案事件标记为已拒绝/已抑制，抑制跨 Project 事件与待发摘要。旧 `sprout_assistant_propose`/`sprout_assistant_observe`/`sprout_assistant_watch` 工具入口已从 chat-side allowlist、Gateway call 与 Pi 注册中下线，分别由 `sprout_observe`、`sprout_watch` 与 working-side 既有 `approval` 流程替代；旧工具调用按未知调用拒绝，不创建新提案或关注。相关契约、功能地图、回归测试与原生助理契约同步更新。
