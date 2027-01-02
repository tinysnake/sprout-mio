# Chat 与 Run

> [Stage 4 小助理担任项目负责人](../plans/assistant-project-lead.md) 按侧查询活动。小助理 DM 的工作侧记录按 run 关联交办来源，保留回复流并显示在对话侧回复下方。其他 Chat 的工作侧照常生成消息。

用户从项目成员发起 DM，在固定 Chat 中发送消息，查看运行状态并在刷新或重启后继续访问历史。契约见 [Chat DM](../p2/chat-dm.md)、[Pi session](../p3/pi-session.md)、[Turn semantics](../p3/turn-semantics.md)及 [Repo entry](../p3/repo-entry.md)。

## Crew delegation start 重试契约

`sprout_delegation_start` 省略 `clientRequestId` 时，在同一个 immediate 事务内按 Crew、worker profile 和规范化正文查找 `queued` / `running` / `blocked` / `canceling` 委派，跨 lead run 复用已有 child Chat 和 worker run；响应 `reused:true` 表示复用，`false` 表示新建。正文规范化只去掉首尾空白，并将 CRLF/CR 换行转为 LF；内部空格、大小写及标点保留。`completed` / `failed` / `canceled` 委派不参与隐式复用，即使同一 lead run 再发相同请求也可新建。

显式 `clientRequestId` 继续按 Crew 与 key 重放原记录（包括终态），并保留既有资源 payload 一致性检查。隐式复用不会追加输入、改派 worker、更新资源或清理历史重复记录；后续指令使用 `sprout_delegation_input`。不同 Crew、worker、规范化正文或不同显式 key 不会因此合并，也不识别语义近似或改写后的请求。资源字段与 blockMs 不属于隐式身份，复用时不会据此扩大已有授权。验证入口是 `tests/delegation-start.test.ts` 的 extension → HTTP gateway → SQLite 场景。

## Sub-features

- `dm-entry` 首次发起 DM，重复入口回到同一 Chat 与 AgentInstance。
- `message-history` 消息顺序、刷新及服务重启后的持久性；消息按页加载，首屏只读最新一页（默认 50 条），顶部自动加载更早的页，DOM 只留视口附近五页（每页 50 条），正在收消息的活尾巴页不切页、可以长过一页，尾巴被丢掉后能按 `after` 补回或一键回到最新。
- `message-markup` 消息正文按 Markdown 渲染；围栏标 `html` 的片段与整份 HTML 文档进 `sandbox="allow-scripts"` 的沙箱 iframe，脚本和事件属性按白名单剔除，CSP `default-src 'none'` 只放行内联样式与脚本，高度由沙箱自己上报（上限 20 000px），超过 100 000 字符只显示提示与原文。沙箱跟着应用主题走，父页面注入整份 `theme.css` 并用消息切 `.dark`，不重载文档。
- `chat-skills` 输入 `$` 开候选（触发键只用于开候选，不进入正文），正文保存 `📖<name>`，消息列表按冻结的 UTF-16 span 显示行内橙色 pill；首次运行前也可选择，Pi 投递时读取当前技能正文展开。人类与 Agent 回复都解析语法 token，未知名字同样保存 span。
- `chat-title` 修改标题并保持 Chat 身份与历史。
- `persona-next-turn` 修改 Profile 后，后续运行使用新人设。
- `run-lifecycle` 查看 running、完成、失败和中止的结果，运行中发送消息的处理遵循 Turn 契约。
- `run-attention` 从 running.startedAt 计时，默认 30 分钟记录注意力，60 分钟提醒人类；运行条目显示标记时间、下一人类提醒时间及 lead 自动重试暂停，终态仅保留历史。年龄和静默均不终止 run，停止入口保持可用。
- `run-activity` 把一次 run 的工具调用归为一组；assistant 文本在运行中另行聚合成回复流，不占 `activity.entries`、也不再产生「中间说明」条目（历史上已落库的旧 assistant 条目原样保留）。运行中展开态第一块显示回复流（最多末 5 行，超出渐隐并带居中上箭头，点开弹窗看实时全文，默认跟随最新、上滚停跟随）；收起态按最近更新在回复流一行与最新工具活动摘要之间切换，回复流不计入「N 条」。run 结束弹窗不自动关闭并定格最终全文，状态或消息读取失败也不关闭弹窗；弹窗按 runId 定位最终消息，并发 run 中也不借用其他 run 的消息，拿到最终消息 ID 后按 ID 等待正文到达，查询失败或 run 尚未终态时保留重试资格，只有服务端确认终态且没有最终消息时才缓存空值；工具记录随 run 收尾写入 `agent_run.activity`，永久挂在它产出回复的消息底部，随时可回看；活动与状态分开，不改写 running/completed/failed 等状态。最终 Chat 消息正文以聚合回复流为唯一来源（runner 文本仅兜底），仍由 run 收尾单独发到 Chat；无工具活动且无历史旧条目的 run 不渲染活动组。
- `agent-mention-text` Agent 消息里的 `@` 只作展示与记录，不启动其他 Agent，不产生级联唤醒；Crew 内 worker 由 lead 显式委派（CR2）。
- `crew-run-status` Crew 里按 Agent 分行展示活动 run：每行是分身名、状态和独立停止按钮，活动记录挂在所属行内；DM 保持单行状态与输入区总停止。页头徽标跟随仍在运行的 run，不因后创建的 run 先结束而误报完成。
- `crew-create` 只有 Project 创建者能新建 Crew：名称与 lead 必填，lead 候选只来自本 Project 的 Agent 成员（`crew-title-input`、`crew-lead-select`）；建好后成员只有创建者与 lead。
- `crew-governance` 创建者从右栏的单一入口打开治理弹窗（`crew-governance-open`、`crew-governance-dialog`），在其中改任 lead（`crew-lead-select`、`crew-lead-submit`）、编辑规则（`crew-rules-input`、`crew-rules-save`）或归档（`crew-archive`、`crew-archive-confirm`）。改任时资源责任或租约未清会被拒绝并零写入；活动 run 与未结委派不再阻塞改任（旧 run 失去 lead 能力，在途委派结果改投新 lead）。归档后从项目对话列表消失且不再接收新消息，责任未清时被阻塞。
- `repo-entry` 需要仓库的运行使用正确工作目录，失败时显示可追踪错误。
- `chat-access` 深链、缺失资源和跨用户访问边界。

## How to get to it (user POV)

- 打开项目 Chats `/projects/$projectId/chats`，在空白对话区域的成员列表发起 DM；或点击列表栏的新建 Chat，弹窗中选择项目成员。
- 从 Project Info Hub 的成员 DM 链接打开会话；直接打开 `/projects/$projectId/chats/$chatId` 也应到达同一 Chat。
- 同一成员的重复发起入口应回到原 Chat。
- 在 Chat 中发送消息、查看运行状态。需要查看身份和 Run 明细时打开 [Info Hub](info-hub.md)。

## Driving it with Playwright and verify scripts

前置条件是测试用户、项目和项目内 Agent 成员。实际模型运行另需 Pi 配置、模型凭据及可用执行环境；仓库操作还需有效项目配置与 Machine / Lease。缺少这些条件只能证明消息或协议路径。

1. 在 Chats 索引页的成员列表中，用带目标 `data-agent-profile-id` 的 `dm-start` 进入 Chat。另测 `new-chat` → `new-chat-dialog` → 对应成员的 `dm-start`。记录 URL、Chat 与 AgentInstance 标识。
2. 用 `message-input` 输入两条不同消息并点击 `message-send`。刷新后检查两条消息均保留且顺序正确。
3. 修改 Profile 人设，再从同一成员重复发起 DM。检查 Chat URL、Instance 与既有消息保持一致。
4. 直接打开 Chat 深链，检查同一历史；用不存在的 Chat 与另一用户会话检查失败和隔离结果。
5. 若涉及运行行为，实际发送一次触发运行的消息，观察状态变化和最终结果。对失败、中止、运行中追加输入及 Repo 错误，按对应脚本覆盖具体分支。

技能专项：`bash scripts/verify/chat-skills.sh`（local，需要已安装 Pi SDK）覆盖 scope/package 开关、无 run 候选、token 插入、事务/span、chip 原文、prompt/steer 与故障边界；原始输出在 `.verify/chat-skills/gate.log`。投递 fixture 不调用付费模型。技能来源、开关、优先级与安装由 `pnpm exec vp test run tests/project-skills-runtime.test.ts tests/project-skills-install.test.ts` 覆盖（后者在 CI target），已确认 Project extension package 的 `pi.skills` 来源与隔离由 `tests/chat-skills-foundation.test.ts` 覆盖，摘要重开技能解析由 `tests/session-summary-pi.test.ts` 覆盖。技能来源优先级为 Project profile `skills/` > 已确认 Project profile package skills > 工作区 `.agents/skills` > 打开全局开关后的宿主 skills 目录；宿主 packages 与未确认的 profile packages 不贡献技能。页面评审在真实 dev server 的 Chat 中输入 `$`，鼠标与键盘各选择一个技能，发送后核对 `[data-testid=message-skill]` 的 `textContent` 与原 token 完全相同；保留首次运行前候选及发送后截图，最终观感交 Human Review。

按改动选择入口。

| 要证明的行为                | 入口与证据边界                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 消息、DM 身份、持久性及标题 | `bash scripts/verify/i-chat.sh`。默认端口 3143，可用 `SPROUT_VERIFY_CHAT_PORT` 调整；包含 production build、浏览器、重启后复查及标题流程                                                   |
| 在已有专用实例驱动消息路径  | `BASE_URL=http://localhost:3143 CHAT_STATE_FILE=/tmp/sprout-feature-map-chat.json node scripts/browser/i-chat-flow.mjs`。保存状态文件后，重启同一实例，再用相同变量加 `CHAT_VERIFY=1` 复查 |
| Pi session 协议集成         | `bash scripts/verify/n-pi-session.sh`。该入口明确使用 `--protocol-stub`，不能据此声称真实模型响应通过                                                                                      |
| Turn 与 Repo 行为           | [o-turn-semantics.sh](../../scripts/verify/o-turn-semantics.sh)、[p-repo-entry.sh](../../scripts/verify/p-repo-entry.sh)，按改动读取并执行对应模式                                         |
| 消息内 HTML 的沙箱与主题    | `bash scripts/verify/rm3-html.sh`。13 条 lane 覆盖白名单、事件属性、CSP、超长、片段补壳、高度、人类消息同规则，以及主题变量在沙箱内外的取值一致；证据与截图在 `.verify/rm3-html/`          |
| 真实模型 DM                 | 按 [pi-dm-turn.sh](../../scripts/verify-live/pi-dm-turn.sh) 的 live 模式准备凭据与环境，记录实际模型、动作及返回消息                                                                       |

浏览器步骤见 [i-chat-flow.mjs](../../scripts/browser/i-chat-flow.mjs)，标题路径见 [p4b-chat-title-flow.mjs](../../scripts/browser/p4b-chat-title-flow.mjs)。I 脚本默认证据在 `.verify/i-chat/evidence.json`、同目录日志与 `evidence/p2-i-*.png`；标题截图默认在 `.verify/i-chat-title/evidence/`。保留重启前后的消息、标识与状态变化证据。

Run 注意力验收入口：`bash scripts/verify/run-attention.sh`。SQLite 集成用 `createScheduler().advance()` 推进统一 clock，证明 Crew lead 不是本 run 执行者时 30 分钟获得唯一 input、lead 自己执行与 DM 30 分钟无消息且 60 分钟仅一条，；协议桩跨旧 600000ms 与 1800000ms，保留初始化协议超时，覆盖初始化取消、自然退出与迟到 settled，并测真实取消耗时及同 instance 下一轮启动。UI SSR 覆盖 DM、Crew、选中 run、终态历史和保留 sender，不能替代 Human 页面体验。页面定位为 `agent-run-row` 内的 `run-attention`、`agent-run-stop`，DM 在运行状态区查看关注事实并使用输入区既有停止入口。

## Gotchas

- 消息内 HTML 的沙箱不重载换主题：父页面把整份 `src/theme.css`（`?raw`）注入 `<style>`，用 `.dark` class 和 `postMessage` 切外观，文档因此能直接用 `var(--background)` 这类应用令牌。`theme.css` 的 `@theme inline` 块在沙箱里不生效，`--color-*` 不可用。`?raw` 依赖 `vite.config.ts` 的 `test.css: true`，否则单元测试拿到空串。

- 技能在保存时只做纯语法解析，不扫描 catalog；未知/已删除/当前来源不可用的技能投递保留原 token，并记结构化 warning。技能正文不落进消息；历史 span 与 chip 不因宿主文件变化而改变。输入框 `$` 与 `@` 共享触发状态，但完整技能 token 内的 `@` 不会成为 mention。
- 消息成功持久化不代表模型已运行。协议 stub、真实模型和远程执行分别记录。
- 工具工作记录来自 runner 的 progress 摘要（进程内保存，上限 200 条），回复流另存进程内快照（带 `responseStream` 与 `latestKind`，不占条目上限），二者在 `transitionAgentRun` 进入终态那一刻收口：工具记录整组落到 `agent_run.activity`。小助理 DM 的工作侧同时持久化回复流，其他运行在终态清除临时回复流；因此完成、失败、中止、中断的 run 都能在刷新后回看，未产出回复的中止 run 只有数据库记录、不挂消息。归属只认 `assistantMessageId` 外键，不按时间或相邻消息推断；最终消息不写 activity，仍由 `settleAgentRun` 发 Chat，正文优先用聚合回复流（runner `settled.text` 仅兜底，brain 结果经 `settled.resultIds` 结构化回传），有文本的非 completed 终态也落该 run 的消息。
- `sprout_chat_send` 暂未声明给模型：避免同一 run 既用工具发消息、又把最终文本再发一次。registry 与网关能力保留，后续跨 Chat / Agent 通信再启用；最终文本的 `@` mention 由 `sendMessage` 正常解析。
- 人设保存、Chat 身份不变与下一轮实际使用新人设是三个断言，按改动分别证明。
- 重启验证必须使用原数据库与状态文件。重新注册后进入空 Chat 无法证明历史持久性。
- I 浏览器 driver 主要从 Chats 索引页的内嵌成员列表发起 DM。新建 Chat 弹窗与 Info Hub 链接是额外入口，入口变化时补实际操作验证。
- 消息分页的滚动位置还原依赖真实布局，只能在浏览器里验证；单元测试只覆盖窗口状态机，不覆盖滚动锚点。
- 直接运行浏览器 driver 不包含服务端越权检查与服务重启管理。I 脚本的固定目录和共享构建产物限制见[地图首页](README.md#运行成本与隔离)。
