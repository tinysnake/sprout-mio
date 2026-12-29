# Machine 与 Lease

用户创建 Machine、完成 worker 配对，检查根目录与项目绑定，再把执行环境交给项目内的 AgentInstance。领域规则见 [Machines 决策](../machines-decisions.md)；相关运行路径见 [Chat 与 Run](chat-runs.md)和[远程执行与日志](remote-execution.md)。

## Sub-features

- `machine-enroll` 创建、显示与更新配对票据、首次配对和重连。
- `machine-status` 查看连接状态、能力、shell 信息与诊断。
- `machine-bindings` 设置根目录和项目绑定，刷新后保持，项目间相互隔离。
- `lease-lifecycle` 分身经 Agent 工具获取、释放、移交租约；界面呈现持有者与待处理状态，人类只有可见性与强制收回。`sprout_lease_acquire` 省略 `environmentId` 时新建一个当前环境类型的工作空间（`maxLeases` 默认 4，超出返回 `lease_limit`），带上已有句柄则重新打开保留的工作空间；`sprout_lease_list` 列出本 Project 的工作空间及其占用/资源状态。释放租约永远保留数据（worktree/localmachine 目录保留，container 停止并保留 volume）；只有人类显式释放资源（`keep`/`stop`/`remove`）才删除。
- `lease-generation` 旧代次操作被拒绝，远端执行遵守当前租约。
- `crew-resource` worker 提交绑定 delegation/attempt/run 的工作空间需求：可重新打开已有 `environmentId`，或省略后按 Project 当前环境类型新建工作空间；当前 lead 批准后按 Project × 工作空间 FIFO 获配并受 Project 级 `maxLeases` 容量约束。Crew 为 owner，grant 绑定实际执行者、incarnation/generation 与操作范围，获配前 queued run 不 admission。`sprout_resource_list` 发现并重新打开保留的工作空间；释放/撤销/接管先冻结排空，worktree/localmachine/container 释放保留数据（只有 Human 显式销毁才删除），remote_machine 维持绑定槽位与目录 observation。stop/终态冻结与排空、孤立 held 恢复、Human force reclaim 的未确认排空均持久化，详见 [Crew 核心](../crew-core.md#执行资源)。CR3 通过 `sprout_resource_*` 工具与 gateway 使用，Crew 会话仍不暴露 `sprout_lease_*`；CR4 UI 尚未实现；单测入口为 `tests/crew-resource.test.ts`。
- `lease-entry` Machine 管理页与 Info Hub 事实及管理链接一致。
- `lease-escrow` 分身把租约原地挂靠到 Crew、由 Crew 内分身领取、发起者撤销；人类只有可见性与强制收回。
- `lease-wait` 分身申请租约遇阻时在工具里阻塞等待（`sprout_lease_wait`），到点拿到失败与原因自行决定是否结束当前 run。等待对持有者完全不可见，既不抢占也不释放。
- `lease-timeout` 挂靠长时间没人处理时只提醒不释放：Agent owner 被直接唤醒去处理，人类 owner 只在 chat 里收到一条提醒；再过升级时限才升级 Human 并暂停该 owner 在这个挂靠上的自动尝试。

## How to get to it (user POV)

- 从全局 Machines 导航进入 `/machines`，创建 Machine，打开 `/machines/$machineId`。
- 按详情页安装和配对说明启动 worker；配对后查看状态、根目录和项目绑定。
- 从 Machine 详情的租约入口进入 `/machines/$machineId/lease`，查看租约事实；需要时勾选确认后强制收回。申请、释放与交接不在界面上，由分身在自己的 Chat 里用 `sprout_lease_*` 工具发起。
- 从项目或 Chat 的 [Info Hub](info-hub.md) 查看租约事实，沿管理链接进入同一租约页。

## Driving it with Playwright and verify scripts

前置条件是专用数据库、空闲端口、一次性 worker state directory 和测试根目录。租约操作还需项目成员及对应 Chat / AgentInstance。真实移交验收另需模型凭据。禁止把验收 worker 接到日常使用的 Machine 或目录。

| 路径                      | 命令或定位                                                                                                                 | 必须观察的结果                                                                                                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 真实 Machine UI 与 worker | `bash scripts/verify/u-machine-ui.sh`，driver 是 [p4a-machine-flow.mjs](../../scripts/browser/p4a-machine-flow.mjs)        | 待配对到已配对的过程、连接和能力事实、配置保存、绑定隔离、票据和访问边界                                                                                           |
| Machine 操作定位          | `machine-name-input`、`machine-create-submit`、`machine-ticket-toggle`、`machine-renew`、`machine-refresh`                 | 新 Machine 身份保持；票据显隐与更新正确；实际 worker 连接后状态更新                                                                                                |
| 根目录与绑定              | `machine-root-directory`，其余表单沿 driver 操作                                                                           | 保存及刷新后值保持，切换项目没有串用绑定                                                                                                                           |
| Lease 界面与交互          | `bash scripts/verify/y-lease-ui.sh`；开发场景 driver 是 [p4b-lease-scenes.mjs](../../scripts/browser/p4b-lease-scenes.mjs) | 只读事实与强制收回；申请/释放/交接入口不存在；该路径使用 fixture，无远端执行                                                                                       |
| Lease 真实链路            | `bash scripts/verify/z-lease-integration.sh`                                                                               | 实际 worker / Agent 运行、租约代次、持有者与移交结果对应；不能以场景截图替代                                                                                       |
| Lease 挂靠与撤销真实链路  | `bash scripts/verify/p8a-lease-integration.sh`                                                                             | 分身挂靠、旧持有者被拒、越界领取被拒、撤销回发起者、撤销后进程仍可查看与控制；全部经真实 Agent 工具与 worker。CR3 起 Crew 会话不暴露旧租约工具，领取只保留拒绝一侧 |
| 挂靠超时与等待的契约域层  | `bash scripts/verify/p8b-timeout.sh`                                                                                       | 计时起点是挂靠被接受时刻、只提醒一次、agent / human owner 分流、升级后暂停 owner 自动尝试、默认 30 分钟 / 2 小时与 5 分钟等待上界（1 小时封顶）                    |
| 挂靠超时与等待的真实链路  | `bash scripts/verify/p8b-timeout-integration.sh`                                                                           | 分身经真实 `sprout_lease_wait` 阻塞等待（全程只发 `lease_get`）、到点返回失败与原因、持有者侧无任何消息或 run；提醒与升级由生产 scheduler 的 `advance()` 驱动      |
| Windows 平台适配          | `bash scripts/verify/p8d-windows-worker.sh`（需 `P8D_WINDOWS_HOST`，默认 `e8`）                                            | 三种 shell 的路径、版本与自检；经 runner 执行的退出码透传；进程树 `taskkill /T /F`；runner 被杀后不伪造结果                                                        |

契约层改动先选 [s-machine-contracts.sh](../../scripts/verify/s-machine-contracts.sh) 或 [v-lease-contracts.sh](../../scripts/verify/v-lease-contracts.sh)；挂靠超时或申请等待改动先跑 [p8b-timeout.sh](../../scripts/verify/p8b-timeout.sh)，改到工具接线或提醒 / 升级驱动再加 [p8b-timeout-integration.sh](../../scripts/verify/p8b-timeout-integration.sh)。worker 协议变化再查 [t-machine-worker.sh](../../scripts/verify/t-machine-worker.sh) 与 [w-worker-remote.sh](../../scripts/verify/w-worker-remote.sh)。这些是按风险组合的入口，不需要因为同属 Machine 而全部运行。 Windows Worker 平台适配使用手工验收 [p8d-windows-worker.sh](../../scripts/verify/p8d-windows-worker.sh)，需要真实 Windows 主机。

U 脚本依赖当前代码的 `.output` 与 worker 构建产物，准备方式见 [worker artifact helper](../../scripts/verify/lib/ensure-worker-artifact.sh) 和项目 build 命令。driver 自己启动 production server，默认 `BASE_URL` 是 `http://127.0.0.1:3120`。证据在每次新建的 `.verify/p4a-machine-flow-*`，包含 `results.json`、日志和截图，最终输出打印实际路径。

Y 脚本自己启动 dev server，默认端口 3099，可用 `SPROUT_LEASE_SCENES_PORT` 调整。截图默认在 `.verify/p4b-ui/evidence`，日志在 `.verify/p4b-ui`。真实租约链路的日志与 JSON 位置以 [z-lease-integration.sh](../../scripts/verify/z-lease-integration.sh) 为准，记录动作与最终状态。

## Gotchas

- U 脚本使用专用数据库和真实 worker，但关闭 Pi。它不证明模型已正确使用租约或远程工具。
- `y-lease-ui.sh` 访问 `/__dev/ui/`。fixture 中点击后的状态变化只能证明呈现组件和场景交互。
- **人类没有申请、释放或交接入口，只有强制收回**；这三件事只由分身经 `sprout_lease_acquire` 等 Agent 工具做。界面若出现 `lease-chat-select`、`lease-transfer-target`、申请/释放按钮，就是绕道回来了。
- 强制收回前有确认复选框（`lease-reclaim-confirm`），收回结果在 `lease-reclaim-receipt`；租约变更不走界面时，真实验收用 Chat 消息驱动分身。
- 仅截图持有者文本不能证明旧 generation 被拒绝。涉及代次、强制移交和执行中止时，要核对真实链路响应与副作用。
- 挂靠、领取、撤销挂靠没有人类入口。三条命令只由分身通过 `sprout_lease_escrow`、`sprout_lease_claim`、`sprout_lease_escrow_cancel` 发起，人类只有可见性与强制收回；界面不需要为它们增加按钮。
- CR3 起 Crew 会话不注册旧的 `sprout_lease_*` 工具，Crew 资源由协调器经 `sprout_resource_*`（含 `sprout_resource_list`）分配；`sprout_lease_claim` 只在挂靠目标 Crew 的会话里有意义，因此当前只能验证它的拒绝一侧。恢复领取入口需要协调器侧的新命令，不能重新打开 Crew 的旧租约工具。
- 超时提醒、升级与等待都不改变占用事实：它们只加只读的超时标记，绝不释放租约，也绝不向持有者发送任何资源请求；系统里不存在「协调请求」这个实体或通道。
- Run 注意力是独立于租约的 30 分钟 + 30 分钟阶梯，既不结束 run 也不释放资源。验证入口为 `bash scripts/verify/run-attention.sh`；测试必须经 `createScheduler().advance()`，不得直接调用 `sweepRunAttention`。run 注意力与其他扫描一起常驻，不受已移除的对话接续影响。
- 验证挂靠超时不要直接调 `sweepLeaseEscrowTimeouts`：真实驱动路径是 `createScheduler` 的 `advance()`。时限用 Project 级 `runtime_policy.leaseTimeouts` 压缩（默认 30 分钟 / 2 小时，最小 1 秒），产品代码读的是同一个配置，不是测试替身。
- 挂靠超时的提醒与升级只写 chat 消息，不触发自动续行；消息投递失败沿用 `src/domain/retry.ts` 的重试间隔，不新增退避参数。
- 等待期间在现场只应看到 `lease_get`：一旦出现写入类远端调用，说明等待路径被接错了。
- 截图与日志里保留必要状态，配对票据和 worker 凭据按脚本的脱敏规则处理。
- `p8d-windows-*` 通过 ssh 进入的机器落在 Session 0：`interactive_desktop` 的实机判定、桌面用户环境与两种会话的差异行为在这类机器上不可验。要按实际 Session 写明，并把桌面项记为未验证，不能用 Session 0 的结果冒充桌面结果。
- Windows 上 runner 被杀会让命令随之结束（实测 `commandAliveAfterRunnerKill=false`）：磁盘上没有 `result.json`，恢复只能是 `child-exited-without-result`，重启后不得重跑。macOS 与 Linux 的 POSIX runner 使用同一套分离进程组语义，两平台实测 `commandAliveAfterRunnerKill=true`；Windows 与 POSIX 行为不同，不能互相外推。
- 真实 POSIX Worker 门禁在 macOS 与 Linux 上实际执行，非 POSIX 平台才打印 `SKIP` 并以 77 退出；macOS 与 Linux 的验收分别记录，不用一方的结果代替另一方。
- 产品按能力快照里第一个探测成功的 shell 执行 shell 操作，命令本身不带 shell 字段。要单独验某一种 shell，必须给它一份只含该 shell 的能力快照，否则「三种 shell 都验过」是假证据。
