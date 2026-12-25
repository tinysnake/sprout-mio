# 验证约定

本文规定验证范围、编排分工与证据复用。开始验证、编写 worker brief、准备合并或交付前读取本文。领域验收要求仍由对应章节和[前端开发约定](frontend-conventions.md)维护。

## 按改动选择验证范围

先检查实际 diff，再选择能覆盖本次风险的验证。涉及产品行为时，从 [Feature map](feature-map/README.md) 进入受影响功能，核对入口、前置条件、可观察结果与现有脚本的证据边界。不能只按文件扩展名分类，也不能因为要合并就自动扩大到完整验证。

| 改动 | 必需的验证 | 升级条件 |
| --- | --- | --- |
| 普通文档、计划、summary、决策记录、项目规范 | 格式、相关文档门禁、链接、证据引用与内容一致性检查；本仓库文档门禁为 `bash scripts/verify/l-docs.sh` 与 `bash scripts/verify/l-docs-probes.sh` | 文档改变了产品契约或执行流程时，核对对应实现与调用方，再按实际受影响领域增加验证 |
| 产品代码、UI、共享契约或配置 | 受影响领域的定向测试与必要的静态检查；视觉变更保存并查看截图，交互变更验证实际操作 | 跨领域契约、运行环境、依赖、构建或集成行为变化时，扩大到相关领域或完整验证 |
| 验证脚本、测试工具或门禁 | 实际运行被修改的检查，验证合法输入通过与相关非法输入被拒绝 | 影响全局 runner、环境隔离或完整验证调度时，运行完整验证 |
| 包含代码改动的集成批次、章节收尾或交付候选 | 完整验证与独立技术验收 | 验证失败后按失败原因修复并重跑，不能用旧结果覆盖失败 |

纯文档任务不运行全量 `pnpm test`、build、浏览器回归或完整 `pnpm verify`。文档里的命令、代码示例和契约要按其含义检查；若检查揭示必须修改实现，则按新增的实际改动重新选择验证范围。

`pnpm check` 包含格式、lint、类型检查与残留进程检查，采用它时如实记录该命令的范围。定向验证与独立验收不能用构建通过代替。

## 运行器、选择与报告

`pnpm verify` 通过 `scripts/verify.sh` 调用 `scripts/verify/runner.mjs`。调度资源、准备需求与隔离方式声明在 `scripts/verify/lib/suite-plan.mjs`，新 gate 的配额也改那里。单个脚本失败不会中止后续可运行脚本，任一失败即退出 1；未知 gate 作为串行屏障。运行器导出 `SPROUT_PI_ENABLED=false` 和 `SPROUT_VERIFY_RUN_DIR`，领域脚本仍负责自身后台进程的正常清理。

需要宿主托管 Pi SDK 的门禁清单是 `scripts/verify/lib/host-pi-sdk.mjs` 里的 `MCP_MODULE_GATES` 等声明；缺先决条件时先调 `node scripts/verify/lib/host-pi-sdk.mjs <gate>`，打印机读的 `SKIP` 理由并以 77 结束。运行器把 77 记为 `skipped`，它不满足「同一 HEAD 已有一轮 0 失败」的证据复用条件。

`a-base`、`b-tooling`、`c-data-auth`、`d-runtime`、`y-lease-ui`、`t-machine-worker` 通过 `scripts/verify/sandbox.mjs` 在私有测试树内执行原脚本，源码取当前 working tree 的实际内容，依赖、缓存、数据库与 runtime 状态独立，结束后只导出选定日志与证据。不要为这几个 gate 绕过 sandbox 直接跑原脚本并当作等价证据。

`pnpm verify --only <id>[,<id>]` 只执行列出的脚本 id；未知、重复、空或越界 id 在创建运行目录前拒绝。`pnpm verify --help` 只打印用法。

每次运行独占 `.verify/runs/<id>/`，写出 `report.json`。机器负载门槛看 `loadavg`：`loadavg[0] ≥ 0.75 × 核数` 且有失败时终端提示先看 `uptime` 再单独复跑；`loadavg[0] ≥ 1.5 × 核数` 时在准备前打 `BLOCKED` 并以 2 结束，强行开跑设 `SPROUT_VERIFY_ALLOW_LOADED=1`。收到第一个 `SIGINT` / `SIGTERM` 时停止派发，向活跃 gate 转发并给 10 秒清理窗口，重复信号忽略，中断以 130 / 143 退出，绝不计为通过。

## 本机与 GitHub Actions 分工

日常使用 `pnpm verify:local` 运行必须依赖真实 macOS 或已安装 Pi 的部分；GitHub Actions 的 Ubuntu job 执行其余部分。`pnpm verify` 是单机全量入口，执行所有启用的自动门禁与全量单测。归属清单见 `scripts/verify/lib/targets-plan.mjs` 与 `scripts/verify/lib/test-targets.mjs`；新 gate 或测试文件未分类时执行前立即失败。`pnpm verify:ci --list`、`pnpm verify:local --list`、`pnpm test:ci --list` 查看选择清单。

`pnpm test:ci --shard N/4` 复现单个 unit job，分片归属由完整路径的 SHA-256 决定，改变文件内容不改变 shard。执行器将 Vitest 实际 JSON 结果与选中文件逐一比对，缺失、额外、重复或 failed/pending/todo 均失败。

集成或交付可使用同一 commit 的 Actions 全部 job 成功结果，加上对应 commit 的 `verify:local` 成功结果，联合证明完整范围。单独一边通过不能称为完整验证通过；有未提交改动时，远端未包含的 diff 必须单独验证并按[证据复用与失效](#证据复用与失效)记录。单机全量验证继续有效，不再额外重复执行 `pnpm test`。尚未实际运行的 Actions 配置只能报告为已配置。

CI timing audit 与容器组分箱工具分别在 `scripts/verify/timing-audit.mjs` 与 `scripts/verify/ci-balance.mjs`，用法与取舍见脚本内说明。

## 验证中的模型调用

`pnpm verify` 默认使用 `SPROUT_VERIFY_CHAT_MODE=model-fixture`；`a-base` 的 Pi CLI 状态探针和 `z-lease-integration` 的 Chat 场景使用本地 SSE 模型 fixture，走真实 Chat、Pi SDK、remote tools、HTTP、SQLite 与 Worker，但模型目录只配 loopback endpoint。fixture 缺失、SDK 不可用或计划不符均失败，不转入 live；fixture 模式不重试。

显式执行真实 provider 验证：`SPROUT_VERIFY_CHAT_MODE=live pnpm verify --only z-lease-integration`；CLI 探针用 `--only a-base`。live 不猜模型：`SPROUT_VERIFY_PI_MODEL=provider/model` 从环境变量或仓库根 `.env` 读取（`scripts/verify/lib/live-model.sh` 的 `sprout_live_model`），两处都没有时在准备产物前报错退出。空值和未知 mode 同样在准备前拒绝。fixture 通过不证明真实 provider 的认证、可达性或模型遵循指令的能力，这些单独以 live 验证。fixture 不复制用户凭据、设置或扩展。

判定 fixture 是否零付费调用看 `a-base/model-mode.json` 等元数据里的私有模型目录与 loopback endpoint，不是整台宿主机的抓包结论。

## 当前 run 的构建准备

构建调用统一通过 `node scripts/verify/prepare.mjs install|server|worker|extension [--fresh]`。运行器在 `.verify/runs/<id>/context.json` 记录仓库根、run id 与 owner PID；没有 `SPROUT_VERIFY_RUN_DIR` 时独立调用总基于当前源码执行。不同 run 不复用，同一 checkout 只支持一个验证调用，批次期间不能外部修改共享源码或构建输入。输入变化、产物缺失、构建失败或中断均不能复用 receipt。`--fresh` 成功替换 receipt。复用输出明确标注 `REUSE` 与原生产者日志，不能称为新执行的构建。

## worker 与 coordinator 的职责

每份 brief 的验证计划写明以下内容：

- 实际改动范围与需要证明的行为或文档事实。
- 必须执行的命令或人工检查及通过条件；脚本内含的检查及与其他命令的重叠项。先读取脚本实际内容，再列命令。
- 本次不执行的昂贵验证及理由。
- 什么新增改动或风险会触发验证范围升级。

worker 按验证计划执行，不因“保险起见”自行追加全量验证。发现计划外风险时，记录具体风险和调整依据，再更新验证计划。报告区分计划执行、实际执行、通过、失败与跳过。

coordinator 在合并前独立核对 diff、证据，并复跑该单元所需范围。worker 自报通过是证据，不代替 coordinator 验证。文档单元复跑文档检查，代码单元复跑受影响领域检查；独立复跑不等于全量复跑。复跑前核对脚本内含的检查，去掉本轮执行计划中的重复项；保留重复项时写明新增风险或独立取证的理由。交付前的整段复核用 `pnpm verify:local`：它只跑 `scripts/verify/lib/targets-plan.mjs` 里 `LOCAL_GATES` 声明的本机门禁。`CI_GROUPS` 声明 Linux 分组，只有 `a-base` 与 `b-tooling` 两边都跑（同名的两份检查只在 macOS 侧含本机专属用例）。同一 HEAD 已有一轮 0 失败就复用那份结果并记下来源，不因为「顺手再跑一遍」重跑第二遍。

完整验证安排在明确的集成批次或交付节点，不在每个中间单元重复执行。独立验收的范围覆盖该节点的交付要求，不能因为单元定向验证通过而省略。在集成分支上，先把它与 `main` 同步、解决冲突，再在同步后的头部跑完整验证与独立验收，并把该 commit 记成受验对象；之后 `main` 只接收这个受验形态。

## 完整验证与去重

`pnpm verify` 执行全部非 MANUAL 门禁与全量 `pnpm test`，属于与 CI 对等的整段复核，只在没有 CI 结果或需要整段复核时使用；日常交付用 `pnpm verify:local`。完整验证中全量测试只在 `b-tooling` 跑一次，其他验收脚本只保留领域定向测试。

同一轮完整验证已覆盖单测与各项启用的 gate。只有后续改动、验证失败或尚未解决的具体风险要求时才扩大或重复验证，并记录原因。

每次运行把一行记进 `.verify/spend.jsonl`。`pnpm verify` 开始前查账本：同一 HEAD 已有一轮 0 失败的全量就直接 `SKIP` 并退 0；要重跑设 `SPROUT_VERIFY_REPEAT=1`。`--only` 与 `pnpm verify:local` 不受限制。`pnpm verify:spend` 读账本。

判断范围之前先看这三个数字：要证明的行为、该门禁的自身耗时（账本可查）、以及这台机器的 `uptime`。满载机器上的时间预算型门禁会假红，那种红不是证据。

## 门禁自身写对了吗

一条门禁红了，先分清是产品错了还是门禁判错了。三类真实的判错，各自有固定写法。

- 等效果，不等中间信号。移除成员后不能只等对话框关闭，要等那个人真的从列表消失；对话框关闭只说明请求发出去了。
- 时间预算要覆盖被测进程自己的启动。期限小于 runner 落盘 `childPid` 的时间时，取消按设计落在未确认态，用例量到的是 node 启动耗时。`tests/worker-execution.test.ts` 的期限窗口是 5 秒，不要调回毫秒级。
- 语义收紧后要重新问「这条断言还排除得了什么」。把 hold 唤醒预算从 `<500ms` 改成 `<requestedHoldMs` 之后，能排除的只剩「只等 timer 的唤醒」，性能预算不再被覆盖，这一点要写在门禁说明里而不是让它默认成立。

失败定位不在全量里循环。改一处跑一次全量等于用七分钟换一行日志，定位阶段只跑那一个门禁。

Run 注意力测试在 CI unit shards 内，可用 `bash scripts/verify/run-attention.sh` 单独复跑；共享 schema、runtime 开关和取消路径变化还需完整类型/单元检查及受影响的 `o-turn-semantics` 门禁。Human 页面体验单列，SSR 或协议桩通过不记为 Human 确认。

## 证据复用与失效

验证记录注明覆盖的 commit、实际命令、退出码、日志或其他产物。验证未提交改动时，同时保存基准 commit、完整 diff 和必要的内容哈希，不要求先 commit 才能验证。仅创建 commit，不自动触发重跑；门禁或产物绑定 commit 时，按其实际要求重跑。

耗时区分 runner 执行时间、工具等待与工作流总时间，不能把后台启动命令返回的时间当作任务执行时间。

已有完整验证通过后，仅补说明、修链接或记录 Human 判定，不会自动使代码验证失效。保留原代码 commit 的验证证据，另记本次文档检查；不得写成本次 HEAD 已重新全量验证通过。

证据复用前，确认原受验 commit 与当前版本的关系、此后的完整 diff，以及运行环境和外部依赖是否仍符合原验证前提。对改变了受验行为、依赖、构建、数据库、环境或门禁的后续改动，按其影响重新验证。对绑定当前内容哈希或 commit 的产物，按对应门禁重新检查，不能仅因祖先关系成立就沿用。

Human 体验确认与技术验收分别记录。仅在文档中记录 Human 判定不触发完整技术验证。
