# P7 章节结论：客户端体验、恢复与诊断

> **历史记录：** 本文描述的对话接续、唤醒判定与判定器选择已随 Crew 迁移整体移除（`drizzle/0069_remove_continuation.sql`）；文中命令、表名与界面入口不再存在，只用于追溯当时的事实。

P7 交付「一个人在一台 Mac 上，用浏览器与手机把一期的主要路径走完，并且看得见状态、看不见内部术语」这一层：登录后回到原来的目标、详情深链与刷新、断线与旧数据反馈、只读离线、Management 的服务与数据事实、备份恢复与响应基线、Pi 资源继承的明确边界，以及在真实页面上跑通的对话接续控制。判据、返回形状与边界见 [P7 契约](contracts.md)。

技术交付基线：**`fef2612`**（合入 main 的提交；`b828755` 之后只有文档、门禁与断言收紧）。

| 项       | 值                                                                                                                                                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 交付线   | 功能、UI、集成三线                                                                                                                                                                |
| 新增契约 | `src/lib/return-target.ts`、`src/lib/offline-read-functions.ts`、`src/lib/connectivity.ts`、`src/lib/pwa.ts`、`src/server/wake-config.ts`、`src/components/ui/action-outcome.tsx` |
| 迁移     | 无新增；`0028_p6b_turn_context` 仍是最新（`drizzle/meta/0028_snapshot.json` 的 `prevId` 与重建表已校正）                                                                          |
| 门禁     | 10 条 P7 门禁（其中 `p7-loop-multiround`、`p7-pi-inheritance` 为 LOCAL） + `bf-p6b-pages` 内的真实页面接线断言 + 回归                                                             |

## 交付了什么

1. **登录后回到原目标。** `safeReturnTarget` 只放行同源应用内路径，`/login` 保持裸路径；`src/routes/_authed.tsx` 根路径不带 `next`，`src/routes/login.tsx` 结果不是 `/` 才写 `next`。深链、刷新、前进后退在 `p7-client-navigation` 里逐条走。
2. **只读离线。** `public/sw.js` 只接管 `OFFLINE_READ_FUNCTIONS` 白名单里的调用，其余请求（含全部写入）直接放行；缓存键是「URL + 请求体」的 SHA-256；命中缓存带 `x-sprout-offline: 1`，页面据此把事实标成未确认。产品不排队离线写。
3. **动作结果不出提示条。** 进行中由按钮自身表达（`发送中` / `停止中…` 且禁用），成功由页面事实表达（消息入列、草稿清空、run 状态刷新），服务端拒绝由 composer 的错误行表达；结果未确认时保持沉默且不补成成功或失败，现场是“草稿没被清空、列表里没有这条消息”。本章原交付的 `ActionOutcomeNotice` 提示条已在 2026-11-11 的页面反馈中删除，见 [评审反馈决定](../review-feedback-decisions.md)。
4. **对话接续真的在 Chat 页上。** Chat 详情 loader 取 `getChatContinuationFn`，页面把 `{ view, denials }` 交给面板，命令走 `controlChatContinuationFn`；面板把 11 个内部错误码映射成人话，码只留在 `data-error-code` 上。
5. **判定器不可用说现状。** `wakeProviderAvailabilityFromEnv()` 按部署配置算出每个 provider 的 `configured`/`available`/`unavailableReason`；页面三态渲染（无配置、全不可用、可用），保存带 `expectedConfigRevision`。
6. **Management 一期。** 「服务与数据」读 `/api/diagnostics?summary=1` 的 `queryManagementSummary`（迁移版本、资源事件与续行积压、MCP 帧水位），「账号与外观」给身份、主题与登出；不含用量统计与数据库写入。
7. **备份、恢复与基线。** `scripts/p7/storage/snapshot.ts` 用 `VACUUM INTO` 做一致备份（含 WAL 已提交事务），`restore` 校验后原子改名并拒绝已有目标；`p7-service-baseline` 量 5 个本地端点 p50/p95、日志 512 帧分页、outbox 4 MiB/1 MiB 水位。
8. **Pi 技能来源按 Project 隔离，全局技能由开关控制。** Project profile 的 `<profileDir>/skills` 覆盖工作区 `.agents/skills`，两者始终加载；per-Project `globalSkillsEnabled` 默认关闭，打开后只额外加载宿主 agent 目录 `skills/` 与 `~/.agents/skills`，不读取用户 Pi packages 或任意 settings 路径。解析出的有效技能集统一用于设置列表、Chat 候选、runner/侧运行与摘要重开；旧快照不重放陈旧路径。prompts 仍只来自 `<profileDir>/prompts`，宿主 extensions/themes/context files/packages/prompts 不继承，`expandPromptTemplates: false` 不变。Project 设置页提供 ZIP 与 `npx skills` 简单安装（无修订历史/安装表/容器隔离）。原 Phase 1 的宿主 skills 临时兼容行为与 `SPROUT_PI_INHERIT_HOST_RESOURCES` 已移除。
9. **`sprout_status` 可达且说真话。** 真实 Pi 会话里可调用，报真实 `worker.pid`、`worker.loader`、`piSession.id`、`toolCount`；P1 的 `"unimplemented"` 假事实已替换为逐事实对账。
10. **三条跨章页面裁定。** 被服务端拒绝的动作不渲染（不置灰、不打印 reason/code）、Task 目标与要求与清单文字都在原地编辑、Info Hub 轮询状态行只在异常时出现一句人话。

明确不在 P7：真机（iOS/Android 物理设备）证据、跨机恢复、真实磁盘满与断电、付费模型路由（MANUAL `p6a-live-routing`）、多人并发治理、Worker 失联后的租约自动回收、离线写队列、用量统计。

## 怎么验的

| 门禁                         | 覆盖什么                                                                                                                                                               | 重跑                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `p7-client-navigation`       | 登录后回到原目标（含深链带 search/hash）、`safeReturnTarget` 的拒绝清单逐条、前进后退与刷新、详情 URL 直达、`/login` 保持裸路径                                        | `bash scripts/verify/p7-client-navigation.sh`  |
| `p7-client-pwa`              | 生产构建下的 manifest 与 service worker 注册、应用壳离线可用、白名单读命中缓存带 `x-sprout-offline`、写入不被 service worker 接管、主题色随主题                        | `bash scripts/verify/p7-client-pwa.sh`         |
| `p7-client-states`           | 三态动作结果（成功/失败/未知）在真实页面上的呈现、断线与恢复、旧数据标注、窄屏布局                                                                                     | `bash scripts/verify/p7-client-states.sh`      |
| `p7-loop-multiround`         | 真实 macOS Worker + 真实 Pi SDK：同一条 run 上五轮人类介入、停止后不再接受轮次、上下文与 Task 归属保持、超长与空消息在 HTTP 边界被拒（LOCAL）                          | `bash scripts/verify/p7-loop-multiround.sh`    |
| `p7-loop-collaboration`      | 群聊扇出恰好一次、租约冲突、交接链（pending → fence → revoked → 旧持有者失权）、DM 跨对话越界一律 `not_found`                                                          | `bash scripts/verify/p7-loop-collaboration.sh` |
| `p7-loop-runtime`            | 空闲 → 自动新 run → 人类插入让位、投递一次且幂等、暂停后不再检查                                                                                                       | `bash scripts/verify/p7-loop-runtime.sh`       |
| `p7-loop-restart`            | 真实 SIGKILL 崩溃 + 重启：在途 run 一律 `interrupted`，第二次重启不重复推进                                                                                            | `bash scripts/verify/p7-loop-restart.sh`       |
| `p7-storage-recovery`        | 空库→0028、0025 历史库升级、重跑幂等、备份期间并发写入的分组原子性、`cp` 主库反证、全新目录恢复启动、旧 run/execution 非成功、诊断关联链                               | `bash scripts/verify/p7-storage-recovery.sh`   |
| `p7-service-baseline`        | 5 个本地端点 p50/p95、日志 512 帧 × 1 KiB 分页完整性与延迟、outbox 4 MiB 高水位与 1 MiB 低水位回落                                                                     | `bash scripts/verify/p7-service-baseline.sh`   |
| `p7-pi-inheritance`          | 缺省打开/显式关闭接线、私有 HOME 与 pi.skills 包、A/B 各自技能、38 个工具不变、宿主目录哈希一致、系统提示 142→1500 字符、真实 `sprout_status` 调用（LOCAL）            | `bash scripts/verify/p7-pi-inheritance.sh`     |
| `bf-p6b-pages`（含接线断言） | 真实页面接线：Chat 页出现 `continuation-card` 且没有 `continuation-unavailable`、轮询正常态不渲染状态行、not_found 走页面自己的错误态                                  | `bash scripts/verify/bf-p6b-pages.sh`          |
| 回归                         | `i-chat`（not_found 深链）、`aq-p4d-pages`（读失败保留旧事实并标未确认）、`ag-execution-wiring-ui`（读日志失败可见）、`as-p5b-task-pages`、`k-acceptance`、`b-tooling` | 各自 `bash scripts/verify/<id>.sh`             |

门禁总数 98（CI 73 + LOCAL 24 + MANUAL 1），与 [验证约定](../verification.md) 的记录一致。

## 功能线证据

- **登录后目标恢复**：`p7-client-navigation` 逐条喂 `safeReturnTarget`（`//evil`、`/\evil`、含控制字符、`https://evil.invalid`、`/login`、`/api/x`）都退回 `/`，合法深链保留 `search` 与 `hash`；浏览器里从任务详情深链登录后回到同一地址。
- **只读离线**：`p7-client-pwa` 装 service worker 后断网，应用壳仍渲染，白名单读返回缓存并带 `x-sprout-offline: 1`；写请求在断网时不被 service worker 接管（浏览器直接失败），页面显示「未知」而不是成功。
- **对话接续接线**：`bf-p6b-pages` 的 `continuation_panel_wired_on_real_chat` 断言真实 Chat 页 `continuation-card` 出现且 `continuation-unavailable` 为 0。对话接续与判定器页面已随 Crew 迁移移除，原 `p6a-pages` 门禁不再存在。
- **判定器可用性**：`tests/p6a-contracts.test.ts` 覆盖无配置、缺凭据、可用三种输入下的 `wakeProviderAvailabilityFromEnv()` 结果。判定器与 `p6a-pages` 门禁已随对话接续移除。
- **闭环**：`p7-loop-*` 四条在真实 SQLite 与真实 Worker 上跑多轮、扇出、交接、崩溃重启；`p7-loop-multiround` 的 `paid-model-calls=0`（模型由 `model-fixture` 在回环上代答）。

证据提交 `fef2612`：重跑 `bash scripts/verify/p7-client-navigation.sh`、`bash scripts/verify/p7-client-pwa.sh`、`bash scripts/verify/p7-client-states.sh`、`bash scripts/verify/p7-loop-multiround.sh`、`bash scripts/verify/bf-p6b-pages.sh`。

## UI 线证据

页面由 P7 的接线单元实现，并按 Human 在真实页面上给出的两轮反馈修正：

- **导航与入口**：`app-shell.tsx` 打开 Projects、Agents、Machines、Management 四个入口，Management 不再是禁用项；主题切换与窄屏折叠在 `p7-client-navigation` 与 `p7-client-states` 里核对。
- **深链与返回**：详情页 URL 直达、刷新后仍在原处、窄屏列表→详情→返回逐条走通。
- **PWA**：`manifest.webmanifest` 可安装，独立窗口打开后应用壳可用，主题色随浅暗主题变化（`THEME_COLOR`）。装机与独立窗口的评审由 Human 决定延后到部署与 HTTPS 之后，见下节遗留；离线读与离线写入（只报失败、不排队）的契约由 `p7-client-pwa` 覆盖。
- **Human 反馈的落地**：Task 详情把「目标与要求」的铅笔放到标题同一行（中心线差 < 8px，`metadata_edit_shares_the_heading_row`）、清单行的铅笔与 `x` 就地换成「确认/取消」、被拒动作完全不渲染、Info Hub 轮询正常态不渲染状态行、判定器不可用说现状、对话接续面板显示真实判定。
- **站内跳转**：Tasks 标签、任务卡片、返回总览与 Chat 关联原先用裸 `a[href]`，点一下整页重载、丢掉滚动位置与草稿。新增 `AppLink` 渲染真链接、有路由时接管点击，`p7-client-navigation` 按标签、卡片与返回链接各拦一次整页请求。
- **Management**：服务与数据、账号与外观两张卡片，Human 评审时表示「先这么着，后续再优化」，本轮不再调整布局。

页面形状由 Human 在真实页面上逐条确认过（两轮反馈共 15 条，另有一轮延续评审修掉站内跳转的整页重载），除 PWA 装机外的条目都在电脑与手机上走过一遍。

证据提交 `6a676a9`：重跑 `bash scripts/verify/p7-client-states.sh`、`bash scripts/verify/as-p5b-task-pages.sh`、`bash scripts/verify/p7-client-navigation.sh`。

## 集成线与技术验收证据

- **上一轮独立验收**（受验 `f5ff9f1`）判「需修复后再验」，指出 3 条 P7 引入的回归（`i-chat`、`aq-p4d-pages`、`ag-execution-wiring-ui`）、3 处改坏没被抓到、3 条 main 上就红的旧门禁。三条回归的根因与修法：

| 回归                                       | 根因                                                                                   | 修法                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `i-chat` 的 `missing_chat_shows_not_found` | `info-hub-live.tsx` 对 `not_found` 用提示替换整页 children，页面自己的错误态渲染不出来 | 提示与 children 并列，`not_found` 交给页面错误态（`65f8566`）                        |
| `aq-p4d-pages` 的「刷新失败标未确认」      | `sw.js` 把非 GET 一律 `respondWith` 再 `fetch`，浏览器侧的中止打不到真实请求           | 白名单在 `activate` 装进内存，只接管白名单调用，其余放行（`77ccfb8`）                |
| `ag-execution-wiring-ui` 的读日志失败      | 同上（`readExecutionLogFn` 在白名单里）                                                | 该门禁上下文 `serviceWorkers: "block"`，PWA 行为由 `p7-client-pwa` 证明（`b828755`） |

- **补上的门禁**：`info_hub_polling_line_stays_quiet`（去掉 `QUIET_STATES` 判断立即红）、`metadata_edit_shares_the_heading_row`（用 `boundingBox` 量中心线）、`non_owner_agent_denials_are_real_capabilities`（改成断言 `task-action-*` 数量为 0 且整页无 denial code）、`continuation_panel_wired_on_real_chat`（真实 Chat 页不得出现 `continuation-unavailable`）。
- **drizzle 快照**：`0028_snapshot.json` 的 `prevId` 曾指向 0026 且 `chat_continuation_control` 是 0027 重建前旧版，导致 `drizzle-kit` collision 与 `c-data-auth` 长期红。修法是只改快照（`prevId` + 表内容），不改 `_journal.json` 的 `when`（改晚会让已应用过 0028 的库重放它，撞 `table turn_context already exists`）。验证：`pnpm exec drizzle-kit generate` 输出 `No schema changes, nothing to migrate`，`c-data-auth` exit 0。
- **增量验收**（`p7-acceptance2`，受验 `b828755`）判「可以合入」，四问的结论：三条回归各自两次全绿且修法经复核不是掩盖（`i-chat` 的 `chat-error` 真的来自服务端、写入请求确实由页面直接发出 `fromServiceWorker: false`、`item-log-error` 仍被断言）；三处改坏里两处已被新门禁守住（轮询行、编辑按钮同行），**第三处「被拒动作打印 reason」仍绿**——门禁只断言 code 不在页面上，协调者据此补了 reason 断言（`fef2612`），注入 reason 立即红；三条旧红门禁在 `main@8f0ddf3` 的临时工作树里各跑两次同样全红，脚本/fixture/契约在 `main..HEAD` 逐字未变，不是本轮引入也没被条件化跳过；`72c7241` 之后的页面裁定无回归（`bf-p6b-pages` 67.0s、`as-p5b-task-pages` 46.5s、`p7-client-navigation` 24.4s、`p7-client-states` 17.3s、`p7-client-pwa` 14.9s 全绿）。

证据提交 `fef2612`：重跑 `bash scripts/verify/i-chat.sh`、`bash scripts/verify/aq-p4d-pages.sh`、`bash scripts/verify/ag-execution-wiring-ui.sh`、`bash scripts/verify/c-data-auth.sh`。

- **main 上的全量 LOCAL 复核**（`abcfac6`）跑完 24 个 LOCAL 门禁，21 个绿；三处 harness 缺陷在同一轮暴露并修掉：`scripts/verify/lib/sandbox.mjs` 只按顶层名排除，把 `orchestrate/` 里指向已删 worktree 的软链也 `cpSync` 过去，`b-tooling`/`a-base`/`t-machine-worker` 同因 ENOENT 红（`dcdba95`）；`u-machine-ui` 被 service worker 接走只读白名单的 `getMachineFn` 后 `page.route` 永不触发，挂到 `unsettled top-level await`（同提交给该门禁 `serviceWorkers: "block"`），并加了「端口已被占用就报错」的守卫与 `error.stack` 输出；其 Info Hub Machine 摘要断言用的 `bindings` 字段早已不存在（`src/contracts/info-hub.ts:119` 无该字段），改成 `machineId`/`projectMembership` 加 `listProjectMachinesFn` 的 `data[0].bindings[0].intent.description`。

证据提交 `abcfac6`：重跑 `bash scripts/verify/b-tooling.sh`、`bash scripts/verify/x-remote-tools.sh`、`bash scripts/verify/ae-remote-tools-cancel-log.sh`、`bash scripts/verify/z-lease-integration.sh`。

## 已知限制与未证明项

1. **真机只到 Human 亲自走过，没有留存设备取证。** Human 在局域网预览上用手机与电脑逐项验过 UI-P7 的导航、深链、窄屏与输入交互，并确认通过（`6a676a9`），但没有保留设备截图或录屏，也没有跨 iOS/Android 的对照。PWA 装机、独立窗口与离线体验的评审由 Human 决定推迟到部署与 HTTPS 就绪之后，因此 UI-P7 第 3 条保持未勾。
2. **跨机与现场恢复未验证。** 只在本机全新目录恢复并启动；没有第二台机器、不同文件系统、网络挂载，也没有 ENOSPC、`fsync` 失败、VACUUM 过程中断电。Worker 的 journal/结果文件、Git checkout、模型 session 文件都在库外，不在备份范围。
3. **性能基线是单机单请求。** 5 个端点、并发 1、keep-alive、单机 M4；没有并发吞吐、冷缓存、跨网络、鉴权失败、写请求。数字写进 `.verify/p7-service-baseline.json`，不设产品 SLA。空载复跑（load average 4）的实测：`health` p95 0.393ms、`auth-session` 1.018ms、`diagnostics-project-page-200` 1.576ms；日志读取 `pageP95` 2.618ms、`fullP95` 16.987ms。早前 1.39→10.71ms 与 16.82→60.70ms 的抖动是三个 worker 同时占 CPU 造成的，不能当基线。
4. **Phase 3 Provider 登录与自定义模型只做了本地定向验证。** `tests/project-pi.test.ts` 以伪 runtime 覆盖交互桥、回调校验、取消与脱敏，并以宿主已装 Pi SDK 的本地 fixture 覆盖 API key 登录/退出、Project `auth.json` 隔离、自定义多协议 provider 往返、模型目录发现，以及用本地假模型服务覆盖 OpenAI Responses/Anthropic/Gemini 模型列表获取、分页、密钥复用边界与 Project 授权；没有实际第三方 OAuth 浏览器回调、设备码真实服务、付费模型调用或 Human 页面体验验收；全局 Pi 配置导入留待 Phase 4。
5. **付费模型路由未验。** `p7-loop-multiround` 只跑 `model-fixture`（`paid-model-calls=0`）；真实 provider 表现属 MANUAL `p6a-live-routing`。
6. **Pi 技能边界已由 Phase 2 单测覆盖来源与安装，未用付费模型逐项读取技能正文。** 历史 Phase 1 `p7-pi-inheritance` 证据记录的是已移除的宿主继承行为，不再代表当前实现。Phase 2 由 `tests/project-skills-install.test.ts` 覆盖 ZIP 安全/规范校验、安装原子性与 fake npx 宿主安装、授权；`tests/project-skills-runtime.test.ts` 覆盖开关默认/关闭/开启、三类来源优先级与隔离、Chat 候选、runner/侧运行与真实 runner 快照；`tests/session-summary-pi.test.ts` 覆盖旧快照重开按当前有效技能解析且不重放陈旧路径。真实技能正文的非法 frontmatter、超大正文与付费模型读取仍未逐项验证；prompt templates 仍不展开（`expandPromptTemplates: false`）且只来自 Project profile prompts。
7. **并发上限只有可测口径。** 产品没有「同时运行 Agent 数」的封顶，只声明并实测每 instance 在途 run = 1、消息 8000 字、扇出 = 点名 Agent 数；「超过 N 个明确拒绝」不存在，这是缺口不是通过。
8. **重启语义是「都不继续」。** `queued` 与 `running` 一律 `interrupted`；Worker 失联后的租约自动回收与冻结契约冲突，未实现也未改契约。
9. **离线只有读。** 没有离线写队列，断线时的执行动作不可用；缓存命中的读标为未确认，不代表服务端现状。
10. **诊断过滤入口有限。** `/api/diagnostics` 只支持 `requestId`/`projectId`，没有 Chat/run/execution 的 HTTP 过滤入口。
11. **三条长期红的 tools 门禁已修好，修的是断言不是产品**（`x-remote-tools`、`ae-remote-tools-cancel-log`、`z-lease-integration`）。它们从 P6b/P7 陆续加工具起就红：工具面断言只从 `remoteToolInputSchemas` 一张表推，漏了 info-hub 与 `sprout_status`；参数检查假定每个工具顶层写 `additionalProperties`，而联合类型的 Info Hub 工具把它写在分支上；租约意图比对没有剥掉轮初上下文那行 JSON 前缀。三者在 `main@8f0ddf3` 上各跑两次同样红，说明不是本轮引入；修好后各跑一次全绿（`abcfac6`）。

## human-体验确认

Human 在真实页面上做了两轮评审，共 15 条反馈，逐条落地并回写，最后以「评审完毕，可继续」结束评审：

- 第一轮 8 条：内部元数据行不显示、判定器不可用说人话、Task 详情头部间距、目标与要求就地编辑、被拒动作不渲染、清单能否被 Agent 操作（答：可以）、清单编辑图标位置、Management 先不优化。
- 第二轮 7 条：清单编辑与移除的按钮位置与就地确认、编辑按钮与「目标与要求」同行、对话接续面板在真实页面上显示真实判定、任务页其余细节。

- 确认记录：Human 亲自体验确认通过，版本 `fef2612`
- 确认记录：Human 亲自体验确认通过，版本 `6a676a9`

第二条记录覆盖延续评审：Human 在局域网预览上把 UI-P7 的导航、深链、窄屏与真实手机交互逐项走过，除 PWA 外的条目全部通过，并确认本章 UI 线可以交付。确认版本取站内跳转修复所在的提交 `6a676a9`。

**PWA 装机不在本次确认内**：Human 决定把安装、独立窗口与离线体验的评审延后到部署与 HTTPS 就绪之后。所以 [UI-P7](../development-plan-ui.md#ui-p7-完成客户端与一期体验验收) 第 3 条保持未勾，一期遗留项里记着这一条。

- 复验：`bash scripts/verify/p7-client-navigation.sh`、`bash scripts/verify/p7-client-states.sh`。
