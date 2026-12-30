# 验证约定

本文规定验证范围、编排分工与证据复用。开始验证、编写 worker brief、准备合并或交付前读取本文。领域验收要求仍由对应章节和[前端开发约定](frontend-conventions.md)维护。

原生助理的 portable 测试由 CI unit shards 执行，可用 `bash scripts/verify/assistant-core.sh` 单独复跑。`tests/assistant-watch-summary-pi.test.ts` 覆盖真实 Pi 的摘要请求。契约与边界见[原生助理契约](assistant-core.md)。

## 按改动选择验证范围

先检查实际 diff，再选择能覆盖本次风险的验证。涉及产品行为时，从 [Feature map](feature-map/README.md) 进入受影响功能，核对入口、前置条件、可观察结果与现有脚本的证据边界。不能只按文件扩展名分类，也不能因为要合并就自动扩大到完整验证。

| 改动 | 必需的验证 | 升级条件 |
| --- | --- | --- |
| 普通文档、计划、summary、决策记录、项目规范 | 格式、相关文档门禁、链接、证据引用与内容一致性检查；本仓库文档门禁为 `bash scripts/verify/l-docs.sh` 与 `bash scripts/verify/l-docs-probes.sh` | 文档改变了产品契约或执行流程时，核对对应实现与调用方，再按实际受影响领域增加验证 |
| 产品代码、UI、共享契约或配置 | 受影响领域的定向测试与必要的静态检查；视觉变更保存并查看截图，交互变更验证实际操作 | 跨领域契约、运行环境、依赖、构建或集成行为变化时，扩大到相关领域或完整验证 |
| 验证脚本、测试工具或门禁 | 实际运行被修改的检查，验证合法输入通过与相关非法输入被拒绝 | 影响全局 runner、环境隔离或完整验证调度时，运行完整验证 |
| 包含代码改动的集成批次、章节收尾或交付候选 | 完整验证与独立技术验收 | 验证失败后按失败原因修复并重跑，不能用旧结果覆盖失败 |

纯文档任务不运行全量 `pnpm test`、build、浏览器回归或完整 `pnpm verify`。文档里的命令、代码示例和契约要按其含义检查；若检查揭示必须修改实现，则按新增的实际改动重新选择验证范围。

格式检查使用仓库配置的工具。现有 `pnpm check` 包含格式、lint 与类型检查，若采用它，应如实记录该命令的范围。定向验证与独立验收不能用构建通过代替。

## 运行器、选择与报告

`pnpm verify` 通过 `scripts/verify.sh` 调用 `scripts/verify/runner.mjs`。`scripts/verify/lib/suite-plan.mjs` 为自动验收 gate 声明资源、准备需求和隔离方式。运行器先按 install、server、worker、extension 的固定顺序串行准备本批所需共享产物；选中 b-tooling 时先让它独占六个入口完成完整单元套件，再按历史耗时优先派发能取得全部资源的其他 gate。入口配额为 6，native fixture 配额为 6，browser 为 3，重测试/check 和 development 各为 2，SDK 为 1，普通 API/docs 为 2；这些是调度配额，不是 OS 进程、CPU 核或 Chromium renderer 的数量上限。AH 占 3 个 native 配额，其他真实 native fixture 也计费。嵌套 MCP 验收与共享原树的其他 SDK gate 互斥，避免证据目录发现串扰；私有树的 a-base/b-tooling 使用独立 agent 和证据目录，不占原树 SDK 锁；i-chat 禁用 Pi，n-pi-session/q-info-hub-runs 使用独立 protocol stub，也不占 SDK 锁。默认端口相同的 drain-http/j-info-hub 互斥，保留原端口和显式环境配置。退出归属的短时限验收 AL 占满入口配额，避免其 短时限与退出证据场景与其他受管 gate 争用；原有断言与限时保持不变。单元套件的 test-file worker 上限固定为 4（`vite.config.ts` 的 `unitWorkers()`：取 `min(4, 逻辑核数 - 1)`），验证上下文内的小范围 Vitest 调用与独占入口的 b-tooling 完整套件用同一个上限。历史并发基准（132 文件 / 1215 用例）使用空闲开发机、峰值取 `vp` 进程树的 RSS 之和：默认并发 ≈ 35s / 2570MB、4 个 worker 59s / 1471MB、2 个 worker 101s / 1040MB。完整套件此前沿用 Vitest 默认可用并行度（开发机 10 个 worker），在内存被其他进程占住的机器上会以 SIGKILL 137 或成片超时收场，那是机器负载不是测试事实。两类调用都保留默认文件隔离与完整测试集合；这是每次调用的 worker 并发限制，套件内部派生进程仍由各测试负责。未知 gate 作为串行屏障，先等待左侧批次结束，执行自身后才派发右侧批次。单个脚本失败不会中止后续可运行脚本；任一失败即退出 1。运行器导出 `SPROUT_PI_ENABLED=false` 和 `SPROUT_VERIFY_RUN_DIR`，领域脚本仍负责自身后台进程的正常清理；宿主机上仍留下本仓库的残留进程时，用 `pnpm stray` 查看、`pnpm stray:fix` 收掉（判定规则见[项目开发约定](project-conventions.md#工作区隔离)），`pnpm check` 也包含这项检查。需要宿主托管 Pi SDK 的门禁（`b-tooling`、`chat-skills`、`x-remote-tools`、`x3-mcp-extension-surface`、`x2-mcp-extension`、`z3-mcp-acceptance`、`z-lease-integration`、`p8a-lease-integration`；其中 `x2-mcp-extension`、`z3-mcp-acceptance` 还要同一份托管安装里的 `@earendil-works/pi-mcp`，见 `MCP_MODULE_GATES`）在缺先决条件的机器上先调 `node scripts/verify/lib/host-pi-sdk.mjs <gate>`：打印机读的 `SKIP` 理由并以退出码 77 结束。这份清单由空 `PI_CODING_AGENT_DIR` 逐条实验确定：只提到夹具文件名但空目录下仍能通过的门禁（如 `o-turn-semantics`、`p-repo-entry`、`q-info-hub-runs`）不加检查，免得把本来跑得动的门禁跳掉。`a-base` 只有真实 Pi CLI 那一段（`model-fixture` 与 `live` 两个分支及其后的事实断言）需要 SDK，按步骤级处理：那一节打印 `SKIP` 行后继续，门禁其余部分照跑。真实 POSIX Worker 门禁（`ah-execution-live-e2e`、`t-machine-worker`、`ap-p4d-handoff-worker`、`u-machine-ui`、`w-worker-remote`、`y2-mcp-http-worker`、`z-lease-integration`、`p8a-lease-integration`、`z3-mcp-acceptance`）先调 `node scripts/verify/lib/host-posix-worker.mjs <gate>`：在 macOS 与 Linux 上执行真实 Worker；非 POSIX 平台打印 `SKIP <gate> 需要真实 POSIX Worker…` 并以 77 退出，由运行器记为 `skipped`；`z3-mcp-acceptance` 还经由 `y2-mcp-http-worker` 依赖真实 POSIX Worker。运行器把 77 记为 `skipped`——既不是失败也不是通过，整体的 0/1 退出只由失败数决定，而这份结果不满足「同一 HEAD 已有一轮 0 失败且 0 跳过」的证据复用条件（见 `greenFullRunOn`）。非 POSIX 时，运行器在准备和 sandbox 派发前按门禁 id 识别这 9 个 POSIX Worker 门禁，直接执行脚本参数校验与平台 guard 并记为 `skipped`，不会为它们触发共享产物准备或创建私有树。

`a-base`、`b-tooling`、`c-data-auth`、`d-runtime`、`y-lease-ui`、`t-machine-worker` 通过 `scripts/verify/sandbox.mjs` 在私有测试树内执行原脚本。源码取当前 working tree 的实际内容，保留 staged index、脏改动和删除状态；Git refs/index/config、依赖可写目录、缓存、数据库、输出和 runtime 状态独立。macOS 使用 APFS COW 复制，Linux 使用 reflink/copy；依赖文件不与原树 hard link。宿主已有的只读 Playwright 浏览器目录会以 `PLAYWRIGHT_BROWSERS_PATH` 带入沙箱，避免 Linux 私有 `XDG_CACHE_HOME` 丢失浏览器；`XDG_CACHE_HOME` 本身仍保持私有。私有树有自己的有效 run context，真实 install/build 建立自己的 receipt，不借用或伪造共享 producer receipt。fresh build、真实源码编辑/HMR、migration drift、完整 check/test 和现有时间契约都保留。私有树在结束后移除，选定日志、截图和模型/断言证据导出到原树 `.verify/<gate>/`，以 `sandbox-artifacts.json` 列出本次文件；数据库、身份、agent/session state 和 `.env` 不导出。强制 SIGKILL 无法运行 launcher 清理；正常中断使用 SIGINT/SIGTERM 并等待有界后代清理。

`pnpm verify --only v-lease-contracts,v-mcp-contracts` 只执行列出的脚本 id（文件名去掉 `.sh`）。未知、重复、空或越界的 id，以及未知参数，都在清理数据库和运行脚本之前拒绝；`pnpm verify --help` 只打印用法，不创建运行目录或执行脚本。包管理器转发的单个前导 `--` 会被忽略。

每次运行独占 `.verify/runs/<id>/`：每个脚本的 stdout 与 stderr 通过继承的文件描述符写入 `<script>.log`，结束写出 `report.json`。报告记录脚本 id、路径、状态（`passed` / `failed` / `skipped`）、真实退出码或信号、ISO 开始时间、单调计时的 `durationMs` 和日志路径；outcomes 按原始发现顺序排列，不受并行完成顺序影响。池内 gate 另记资源配额、排队耗时及 sandbox/shared-read-only 模式。`machine` 记录运行开始与结束时的逻辑核数、总/可用内存与 `loadavg`：若任一端负载偏高（`loadavg[0] ≥ 0.75 × 核数`）且有门禁失败，终端会在总耗时前多打一行 `Verification note=机器负载偏高…`，提示先看 `uptime` 再单独复跑该门禁，免得把假红当结论。判定只看 `loadavg`：macOS 的 `os.freemem()` 只报 free 列表，健康机器上就只有几百 MB（实测 228MB），拿它做门槛会把正常机器误判成不适合验证；内存数字仍写进报告供判红时参考。机器已经不适合验证时（`loadavg[0] ≥ 1.5 × 核数`）运行器在准备与建运行目录之前就打 `BLOCKED` 说明哪一项越界并以退出码 2 结束：满载机器上的时间预算型门禁会假红，提前停比跑完一小时再逐条复跑更省事；要强行开跑（例如单条门禁的手工复跑）设 `SPROUT_VERIFY_ALLOW_LOADED=1`。`resourceEvents` 记录单调时钟的 acquire/release 和当时占用，配合 `resourceTimeOrigin`、`resourceCapacity` 审核资源上限。总 `durationMs` 包含串行准备、排队和清理的实际总耗时，不累加并行脚本的嵌套计时。`preparation` 单独保存每次实际准备调用的结果和日志；跨未知 gate 的后续批次使用独立日志名。准备失败时，依赖该准备的 gate 不启动，退出码和信号记 null，`blockedBy` 及日志指向实际失败调用；不依赖共享准备的 gate 继续。终端保留 `Verification scripts=N failed=N skipped=N`、总耗时、报告路径和有上限的失败日志尾部；有跳过时打印 `SKIP <id>` 与其日志尾部，提醒该结果不产生通过结论。

完整运行沿用 `.verify/*/verification.sqlite` 的清理；`--only` 只清理选中脚本对应目录的同一文件，避免删除未选中单元的证据。`.verify/runs` 与脚本的数据库目录相互独立。收到第一个 `SIGINT` 或 `SIGTERM` 时，运行器停止派发，把信号转发给所有活跃 gate（或准备进程）的独立进程组，给 launcher 和 trap 留出同一个 10 秒清理窗口。运行器在转发前记录后代进程，并在清理期间继续观察；截止后强制终止仍存活的已观察后代，包括脱离 gate 进程组的后代，再写出部分报告。重复信号继续忽略，中断以首个信号对应的 130 / 143 退出，绝不计为通过。转发或强杀时的信号失败只写一行 stderr（`verify: signal … to process … failed: … (残留进程需手工清理)`）：目标进程组可能已经退出，macOS 对已消失的组回 EPERM 而不是 ESRCH，判断组内是否还有活进程的 `ps` 探针在满载时也可能跑不动——漏杀一个残留进程不能反过来打断清理、丢掉报告或把 130 / 143 换成 1。

## 本机与 GitHub Actions 分工

日常使用 `pnpm verify:local` 运行依赖已安装 Pi SDK/CLI 与真实 POSIX Worker 的本机门禁；GitHub Actions 的 Ubuntu job 执行其余部分。真实 POSIX Worker 门禁在 macOS 与 Linux 执行，在非 POSIX 主机上打印 `SKIP` 并以 77 退出，`pnpm verify:local` 的成功结果只覆盖实际执行的检查。`pnpm verify` 是单机全量入口，执行所有启用的自动门禁与全量单测。分工入口先校验完整门禁与测试文件清单，新文件未分类时立即失败。归属清单见 `scripts/verify/lib/targets-plan.mjs` 与 `scripts/verify/lib/test-targets.mjs`。

CI 的执行 job 分为三类：`portable` 跑 tooling、base、contracts、docs 四个组，`portableBrowser` 跑 api-a、turns、browser-b、api-b、browser-c、browser-a 六个需要页面链路的组，`portableUnits` 独立运行四个 portable unit shards。每个矩阵实例各自独立 checkout 一个 workspace；execution job 之间没有依赖。门禁 job 只起一个运行器进程（`targets.mjs` 对 `ci` 不再逐门禁拆调用），组内门禁按 `--max-parallel 1` 串行并共享同一份准备结果（`install` 与 `server` 各只做一次），既避免在 hosted runner 内过量并发，也省掉每组重复的准备时间；组内矩阵按实测报告预测的耗时从重到轻排列，GitHub 从前往后启动；容器组按串行耗时重新分箱（见下文「容器组分箱」）。`a-base` 与 `b-tooling` 由 CI 和本机分工。`p8d-windows-worker` 在真实 Windows 主机手工运行。`pnpm verify:ci --list` 与 `validateGateTargets` 继续校验新文件必须归类。A 的类型/静态检查、生产和开发启动、SPA/HTTP、Worker CLI 与 extension 构建交给 CI，真实 Pi CLI 调用留在本机；B 的静态检查、生产 smoke 及通用测试交给 CI，本机侧补充已安装 Pi SDK/CLI 的专属测试文件与真实 POSIX Worker 用例；真实 Worker 用例在非 macOS / Linux 平台跳过。单机全量入口仍执行 A/B 原有全部内容。

测试文件按 `scripts/verify/lib/test-targets.mjs` 的显式 inventory 分成 CI 与 local 集合；新增文件、重复归类或漏归类会在执行前失败。`pnpm test:ci` 与 `pnpm test:local` 可单独运行各自完整集合；两边都保留文件隔离。`pnpm test:ci --shard 1/4` 可复现一个独立 unit job；四份清单按完整路径的 SHA-256 确定归属，交集为空、并集等于 CI inventory，改变文件内容不会改变其 shard。每份最多两个 file worker，沿用每个测试的既有 timeout，命令保留 B 原来的 300 秒预算。CI 入口使用空的临时 Pi agent，清除 inherited Pi runner/module，关闭 MCP_EVERYTHING，并为数据库（`DATABASE_URL`）、Pi 数据（`SPROUT_PI_DATA_DIR`）、repo（`SPROUT_REPO_DIR`）与缓存（`XDG_CACHE_HOME`、`npm_config_cache`）分配私有临时路径；每个 Actions shard 的 checkout 与宿主也独立。执行器将 Vitest 实际 JSON 结果与选中文件逐一比对，缺失、额外或重复文件，以及 failed、pending 或 todo 测试均失败；`.verify/units/ci-<n>-of-4.json` 记录计划和实际文件、测试计数、退出及信号，原始断言 JSON 在临时目录中清理。N/Q 等使用生成 protocol stub 的验证属于 CI，不因名称含 Pi 就保留本机；真实 Pi SDK、MCP extension、真实 Worker 初始化/环境探测仍留本机。`tests/worker-report-budget.test.ts` 的 6 个真实 Worker 用例在 macOS 与 Linux 执行，其他平台跳过；另外 3 个纯 dispatcher 用例不依赖平台。 `tests/pi-provider.test.ts` 归入 LOCAL 集合：交互桥/错误脱敏/取消使用本地伪 runtime，API key 登录/退出与自定义多协议 provider 配置往返使用宿主已安装 Pi SDK 和临时账号 provider 目录（不调用付费或网络 provider），并覆盖两个账号的 provider 配置/凭据隔离、宿主配置逐字节不变与旧 Project profile `auth.json`/`models.json` 被忽略；自定义 provider 模型发现用本地 loopback 假模型服务覆盖 OpenAI Responses、Anthropic、Google Gemini 的列表格式、分页、鉴权头与失败路径，并断言账号 provider 目录的 `models.json`/`auth.json` 不被获取操作修改；本地假 OAuth 服务用例同样使用真实 SDK 与 loopback token 端点，覆盖授权码交换、回调桥、`auth.json` 落盘权限、过期刷新与退出；`magpie` 未被宿主 SDK 内置占用时可作为账号级自定义 Provider ID，Project 运行覆盖 Project settings/native `pi-magpie` 与账号 provider 文件分离读取。

`pnpm verify:ci --group docs` 可复现一个门禁 job；省略 `--group` 顺序运行全部 CI 门禁后再运行完整 portable unit 集合，门禁失败仍会执行单测并保留各项失败。B 的 CI 分支只跑 check、build 与 smoke，由 `verify:ci` 的独立 unit plan 授权；直接只设 `SPROUT_VERIFY_TARGET=ci` 调 B 会失败，避免静默漏跑。单机 `pnpm verify` 仍由 B 跑完整 `pnpm test` 一次。选择清单可通过 `pnpm verify:local --list`、`pnpm verify:ci --list`、`pnpm test:ci --list`、`pnpm test:ci --shard 1/4 --list` 查看。范围由入口设置 `SPROUT_VERIFY_TARGET`，逐门禁报告和 `.verify/targets/<target>-<group>.json` 记录实际范围与退出结果；一个 CI 门禁失败仍继续执行该组其余门禁，最终保留失败退出码。原有 `--only` 继续用于单机全量入口。

Actions 针对每个 pull request、`main` 和 `integration/**` 的 push，以及手动 `workflow_dispatch` 运行全部 CI 检查。普通开发分支通过 pull request 自动验证，开 PR 前可手动触发。`concurrency` 按来源仓库和分支聚合，新提交取代同分支旧运行。Linux 中按 lockfile 安装依赖。需要页面链路的 browser-a/b/c、turns、api-a、api-b 六个组跑在 Playwright 官方镜像容器里，镜像 tag 固定为 `mcr.microsoft.com/playwright:v<package.json 的 playwright 版本>-noble`（`targets.test.mjs` 核对两者一致）：浏览器二进制与系统依赖随镜像提供，不下载浏览器、不装 apt 包、也不缓存浏览器，容器内 `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` 仍供私有测试树读取同一份浏览器程序。base、tooling 和 portable unit jobs 使用 Ubuntu runner 自带的 `lsof`，在运行检查前确认命令存在；portable 的 contracts 组和 portable unit jobs 通过 apt 安装 bubblewrap，并确认 `bwrap` 可用，使 Linux localmachine / worktree containment 验收真实执行而不是跳过。可写缓存、数据库与 runtime 状态仍独立。生产生命周期场景直接启动当前 Node 的 `.output/server/index.mjs`，将信号及退出码断言绑定到 server 本身；A/B 的 package start smoke 继续覆盖 `pnpm start` 入口。不安装 Pi、不导入个人认证。仅上传报告及明确列出的 `.log`，不上传整个 `.verify`、数据库、身份或 session；artifact 保留七天。仓库所有者的 Actions 月度计算和存储预算仍适用，多个 job 的耗时分别累计。

每个 CI job 要求所有分配的 gate 通过。缺少先决条件而跳过的 gate 保留 `skipped` 诊断，同时让该 job 失败。

`verify` 汇总 job 使用 `if: always()`，逐项检查 `portable`、`portableBrowser`、`portableUnits` 的 GitHub terminal result；只有全部为 `success` 且当前 workflow 未取消才成功。失败、skipped、cancelled 和缺失结果会全部列出并失败，不通过跳过汇总步骤制造绿色结果。工作流仍取消同分支旧运行，矩阵保留 `fail-fast: false`，报告上传继续使用 `always()`。

CI timing audit 使用无额外依赖的 `scripts/verify/timing-audit.mjs`：

```sh
node scripts/verify/timing-audit.mjs collect --repo tinysnake/sprout-mio --cache /tmp/sprout-ci-audit-snapshot --limit 150
node scripts/verify/timing-audit.mjs report --cache /tmp/sprout-ci-audit-snapshot --out /tmp/sprout-ci-timing.json
```

`collect` 用 `gh api` 分页获取至少 150 个历史 run（仓库不足则取实际数量），逐一读取每个 attempt 的 run 与全部 jobs，并缓存原始 API 数据及 head SHA 对应 workflow 内容。使用外部目录保存 snapshot，同一目录重跑只读已缓存响应；新的一次采集使用新目录。报告按 workflow 内容 SHA-256、event、attempt 编号和 conclusion 分 cohort，保留 head SHA、原始时间戳、runner labels、步骤及失败/取消样本；p50/p95 用 nearest-rank，只统计成功 workflow attempt，job percentile 只使用其中成功 job。queue、Verify 前 setup、Verify running、cleanup 分开计算，缺失或反向时间戳为 null，不填零。反馈耗时以第一次 run 的 created_at 为起点，重试 attempt 以该 attempt 最早 job.created_at 为起点；不能确定时不算 percentile，避免把人工等待重试的时间当运行时间。结束取全部 jobs 的最晚 completed_at，不把 run.updated_at 当结束时间。

既有 `/tmp/sprout-ci-audit/{runs.json,jobs-<id>.json}` 可直接作为 `report --cache` 的输入，不会重新获取网络数据：它只含已捕获的最新 attempt，报告明确标记缺失的早期 attempts 与不完整 jobs。旧采集的 workflow 内容由本地 `git show <headSha>:<workflow path>` 恢复，无法恢复的样本保留但不进入 cohort。需要关联已下载 gate/unit artifact 时，传 `--reports /tmp/reports-manifest.json`，格式为 `[{"runId":45437301271,"runAttempt":1,"kind":"gate","path":"/absolute/path/report.json"}]`（kind 也可为 `unit`）；只有匹配 run/attempt 的报告会关联，仅保留执行身份、计时、计数和结果，不读取原始日志或输出断言内容。

### 容器组分箱

容器组分箱使用无额外依赖的 `scripts/verify/ci-balance.mjs`，输入是每个 job 上传的 `.verify/runs/<run>/report.json`：门禁耗时取 `outcomes[].durationMs`，共享准备取 `preparation[].durationMs`，单位毫秒。默认按多次报告的同门禁均值规划，`--durations=max` 取已观测到的最大单次值做敏感性分析，不代表未来耗时上界。失败或耗时无效的输入会被拒绝。预测耗时 = install 均值 + 组内有 server 门禁时的 server 构建均值 + 组内门禁耗时之和；组内 `--max-parallel 1` 串行，所以它只用于排序与分箱，不是 workflow 实测（实测还含 checkout、镜像拉取、runner 排队和同 runner 抖动）。脚本同时输出 LPT 参考方案，以及从现有归属出发、只接受降低峰值的搬移或互换的方案；峰值相同时保留原归属，避免为几秒预测差大面积重排：

```sh
node scripts/verify/ci-balance.mjs /path/to/linux-*/report.json
```

本轮用两次 55 门禁基线（run 45812137840 与 run 45437301271 的 artifacts）规划：六组中最大的预测负载从 266.3s 降到 176.8s，调整后各组为 175.8–176.8s（max 模式为 177.2–183.8s），共搬移 12 个门禁。只改归属：门禁集合、镜像、env、`--max-parallel`、timeout 与各组准备语义都不变，browser-a 继续只做 install 准备。分箱结果必须能被同一脚本从同一批报告复现；报告新增或缺失门禁时脚本直接失败，而不是静默重排。

集成或交付可使用同一 commit 的 Actions 全部 job 成功结果，加上对应 commit 的 `verify:local` 结果，联合证明完整范围；但任何 `skipped` 门禁或未执行用例都不算覆盖，必须另外提供证据说明每个分配的本地门禁及其必需用例在该 commit 上实际执行并通过（`report.json` 中对应 outcome 为 `passed`，没有因平台或缺少先决条件而跳过）。`verify:local` 在非 POSIX 平台跳过真实 POSIX Worker 门禁只说明本机无法执行，不能写成这些门禁已通过；macOS 与 Linux 的实际执行结果分别由对应平台运行并记录通过证据。单独一边通过不能称为完整验证通过；有未提交改动时，远端未包含的 diff 必须单独验证并按[证据复用与失效](#证据复用与失效)记录。单机全量验证也继续有效，不再额外重复执行 `pnpm test`。尚未实际运行的 Actions 配置只能报告为已配置，不能报告为 Ubuntu 门禁已通过。

## 验证中的模型调用

`pnpm verify` 默认使用 `SPROUT_VERIFY_CHAT_MODE=model-fixture`。`a-base` 的 Pi CLI 状态探针和 `z-lease-integration` 的 Chat 场景都使用本地 SSE 模型 fixture。前者仍启动真实已安装 Pi CLI、加载 `dist/extension/main.js` 并断言一次成功的 `sprout_status` 完成事件；`z` 仍经过真实 Chat、`scripts/pi-host-runner.mjs`、Pi SDK、remote tools、HTTP、SQLite 和 Worker，保留原有 14 项验收条件，包括实际 shell PID/文件、授权拒绝、代次 fencing 和强制收据刷新。

fixture 从 `PI_CODING_AGENT_DIR` 或默认 `~/.pi/agent` 发现已安装 SDK，仅在临时私有宿主 agent 目录按宿主两种发现形态链接 SDK：`bin/pi` 与 `install/releases` 目录（`scripts/pi-host-skills.mjs` 的 `sdkRoot` 先跟 `bin/pi` 向上找包，再退回 `install/releases/<version>`；链接的 `install/` 只带 SDK 包及其依赖，不含宿主的 skills、prompts 与设置）。运行时配置保留在独立夹具目录：models.json（只配置 loopback endpoint 的固定模型，reasoning=false、thinking=off）、空 auth/settings 和 dummy key；门禁通过 `materializeProvider` 把 provider 文件（models.json/auth.json/models-store.json）复制进当前账号的 `users/<userId>/provider`，通过 `materializeProfile` 只把项目文件（settings.json/pi-magpie.json）复制进各 Project 的 `projects/<projectId>/profile`，不会把宿主配置当成 Project 配置，也不会复制用户凭据、设置或扩展。CLI 探测仍可把内部组合夹具目录指向 `PI_CODING_AGENT_DIR`（可执行文件仍是宿主 SDK 的 `bin/pi`），使用 `--offline` 禁用启动联网。fixture 缺失、SDK 不可用或计划不符均失败，不转入 live；fixture 模式不读取 `SPROUT_VERIFY_PI_MODEL`，`z-lease-integration` 拒绝自定义 `SPROUT_PI_RUNNER`。

每个场景有独立的有序工具计划。首次 toolCall 前必须验证本轮最新 user message：直接 Chat 请求逐字匹配预期；UI 租约请求验证固定消息格式以及 driver 指定的 action、Machine、generation 和 target，再将 UI 产生的 requestId 绑定到该次工具调用，原有收据检查继续核对该 requestId。历史消息不能满足新轮次。endpoint 核对注册工具 schema、固定参数和当前 call ID 的实际结果后才推进。它只发送 assistant toolCalls 与最终文本，不生成 toolResult、数据库事实或 shell 副作用。未使用步骤、错误模型、异常请求或结果顺序使验证失败。

显式执行真实 provider 验证：`SPROUT_VERIFY_CHAT_MODE=live pnpm verify --only z-lease-integration`；CLI 探针可用 `--only a-base`。live 沿用真实凭据，但不猜模型：`SPROUT_VERIFY_PI_MODEL=provider/model` 从环境变量或仓库根 `.env` 读取（`scripts/verify/lib/live-model.sh` 的 `sprout_live_model`），两处都没有时脚本在准备产物前报错退出并说明如何配置，不存在内置默认值。空值和未知 mode 同样在准备产物前拒绝。fixture 通过证明真实工具与生命周期链路，不证明真实 provider 的认证、可达性或模型遵循指令的能力；这些能力应单独以 live 验证。fixture 模式不重试，失败即失败。

stdout、`a-base/model-mode.json` 和 `p4b-integration/evidence/run-*/model-mode.json` 标明实际 mode、provider/model、thinking、请求数、完成计划和未使用步骤；live 中未跟踪的请求/计划数记为 null。导出的元数据不包含私有 prompt、session 或凭据。零付费模型调用的依据是私有模型目录、loopback endpoint 和所有调用方的模型固定配置，并非整台宿主的网络抓包结论。完整 runner 已令其他应用脚本的 `SPROUT_PI_ENABLED=false`，`n-pi-session` 使用明确的协议 stub；单独运行其他脚本时仍需另行判断其模型开关。fixture 需要本机已安装的 Pi SDK，不消除这一前提。

## 当前 run 的构建准备

构建调用统一通过 `node scripts/verify/prepare.mjs install|server|worker|extension [--fresh]`。运行器在新建的 `.verify/runs/<id>/context.json` 记录仓库根目录、run id 和 owner PID。helper 只在目录、根目录和活着的 owner 均匹配时读取该 run 的成功 receipt；传入失效或损坏的内部 context 会明确失败。没有 `SPROUT_VERIFY_RUN_DIR` 时，独立调用总会基于当前源码执行，不因旧产物存在而跳过。不同 run 不复用；同一 checkout 仍只支持一个验证调用。

`--only` 仍只执行精确选中的 gate；选中的共享消费者也先准备其声明的产物，不依赖 `a-base` 先运行。共享 server、worker、extension 的准备使用 `NODE_ENV=production`；Worker artifact helper 仅对编译调用固定该环境，保留调用方后续测试及 runtime 的环境。共享消费者导出的内部环境 `SPROUT_VERIFY_PREPARED_ONLY=1` 使 helper 只允许复用已验证 receipt；输入变化、缺失产物、无有效 context 或 `--fresh` 等生产请求均在删除 receipt、产物或创建生产日志前失败。隔离 launcher 在自己的树内改为 prepared-only=0，允许私有实际生产。批次期间不能外部修改共享源码或构建输入；同一 checkout 仍只支持一个验证调用。该保护不改变 standalone helper 的正常构建语义。

receipt 记录 artifact kind、仓库根目录、输入指纹、原始成功日志、实际构建耗时和必要产物路径。源码、依赖清单与 lockfile、构建配置、`.env` 输入及相关编译环境参与指纹；只保存哈希，不写入秘密值。构建完成后重新计算指纹以包含生成的 route tree。复用还要求原始日志和必要产物仍存在，不对完整输出目录或 `node_modules` 反复做内容哈希。输入变化、产物缺失、构建失败或中断均不能获得复用成功。主动中断即使被调用命令的 trap 返回 0 也失败，日志保留实际 code、signal 和中断原因。

server 准备固定使用 `NODE_ENV=production` 并删除 `BETTER_AUTH_SECRET`，保留其他继承的编译配置。领域的运行时数据库、origin 和随机 auth secret 不导致相同编译配置反复构建。`d-runtime` 明确使用 `server --fresh` 再执行一次实际 secretless build，保留它自身数据库的无 `runtime_boot` 行检查和真实构建日志。`--fresh` 成功替换 receipt，旧原始日志仍保留。

同 run 的第二次 install 请求复用首次成功安装，不删除前序脚本已构建的产物；需要实际安装时才清理 `node_modules`、`dist`、`.output`，同时使旧构建 receipt 失效。复用输出明确的 `REUSE` 和原生产者日志，不能称为新执行的构建；`durationMs` 表示原生产者的执行耗时。独立调用的原始日志保留在 `.verify/preparation-*/`。

## worker 与 coordinator 的职责

每份 brief 的验证计划写明以下内容：

- 实际改动范围与需要证明的行为或文档事实。
- 必须执行的命令或人工检查及通过条件；脚本内含的检查及与其他命令的重叠项。先读取脚本实际内容，再列命令。
- 本次不执行的昂贵验证及理由。
- 什么新增改动或风险会触发验证范围升级。

worker 按验证计划执行，不因“保险起见”自行追加全量验证。发现计划外风险时，记录具体风险和调整依据，再更新验证计划。报告区分计划执行、实际执行、通过、失败与跳过。

coordinator 在合并前独立核对 diff、证据，并复跑该单元所需范围。worker 自报通过是证据，不代替 coordinator 验证。文档单元复跑文档检查，代码单元复跑受影响领域检查；独立复跑不等于全量复跑。复跑前核对脚本内含的检查，去掉本轮执行计划中的重复项；保留重复项时写明新增风险或独立取证的理由。交付前的整段复核用 `pnpm verify:local`：它只跑 `scripts/verify/lib/targets-plan.mjs` 里 `LOCAL_GATES` 声明的本机门禁。`CI_GROUPS` 声明 Linux 分组，只有 `a-base` 与 `b-tooling` 两边都跑；本机侧在装有 Pi SDK/CLI 时补充真实 Pi 用例，真实 POSIX Worker 门禁在非 macOS / Linux 平台跳过。同一 HEAD 已有一轮 0 失败且 0 跳过（全部实际通过）就复用那份结果并记下来源，不因为「顺手再跑一遍」重跑第二遍。

完整验证安排在明确的集成批次或交付节点，不在每个中间单元重复执行。独立验收的范围覆盖该节点的交付要求，不能因为单元定向验证通过而省略。在集成分支上，先把它与 `main` 同步、解决冲突，再在同步后的头部跑完整验证与独立验收，并把该 commit 记成受验对象；之后 `main` 只接收这个受验形态。

## 完整验证与去重

`pnpm verify` 调用 `scripts/verify.sh`，执行计划中的所有非 MANUAL 门禁并包含全量 `pnpm test`；它属于与 CI 对等的整段复核，在没有 CI 结果时才需要，日常交付用上面的 `pnpm verify:local`。本机 `scripts/verify.sh` 的并发上限（6 个进程、6 条 native 车道、3 个浏览器）按空闲机器估算，机器同时在跑索引或别的 agent 时，时间预算型的门禁会假红；判红前先看 `uptime`，再单独复跑该门禁。`scripts/verify/b-tooling.sh` 是完整验证中全量测试的唯一执行入口，其他验收脚本保留领域定向测试。

同一轮完整验证已覆盖单测与各项启用的 gate。修复前后对照或快速定位失败时，单独复跑相关入口。

只有后续改动、验证失败或尚未解决的具体风险要求时，才扩大或重复验证，并记录原因。

## 验证开销的账

每次运行都把一行记进 `.verify/spend.jsonl`（HEAD、目标、总时长、逐门禁状态与耗时）。报告目录会被裁剪，账本不会，`pnpm verify:spend` 读它给出总时长、按目标与按门禁的聚合，以及「同一 HEAD 跑了几遍全量」。

`pnpm verify` 在开始前查账本：同一 HEAD 已经有一轮 0 失败且 0 跳过的全量就直接 `SKIP` 并退 0，只打印可复用的时长与来源。确实要重跑时设 `SPROUT_VERIFY_REPEAT=1`。`--only` 与 `pnpm verify:local` 不受这条限制。

判断范围之前先看这三个数字：要证明的行为、该门禁的自身耗时（账本可查）、以及这台机器的 `uptime`。满载机器上的时间预算型门禁会假红，那种红不是证据。

## 门禁自身写对了吗

一条门禁红了，先分清是产品错了还是门禁判错了。三类真实的判错，各自有固定写法。

- 等效果，不等中间信号。移除成员后不能只等对话框关闭，要等那个人真的从列表消失；对话框关闭只说明请求发出去了。
- 时间预算要覆盖被测进程自己的启动。期限小于 runner 落盘 `childPid` 的时间时，取消按设计落在未确认态，用例量到的是 node 启动耗时。`tests/worker-execution.test.ts` 的期限窗口是 5 秒，不要调回毫秒级。
- 语义收紧后要重新问「这条断言还排除得了什么」。把 hold 唤醒预算从 `<500ms` 改成 `<requestedHoldMs` 之后，能排除的只剩「只等 timer 的唤醒」，性能预算不再被覆盖，这一点要写在门禁说明里而不是让它默认成立。

失败定位不在全量里循环。改一处跑一次全量等于用七分钟换一行日志，定位阶段只跑那一个门禁。

执行恢复、取消授权和大输出重启续送由 CI 单测中的 SQLite fixture 覆盖。第一期归档记录保留当时的验收命令，可在验收对应的 Git 快照中查看。`al-execution-exit-custody` 验证真实 Worker 的 TERM、KILL 和 runner 缺席，`ak-execution-accept-fixes-2` 验证取消重放、大输出与重启续送。`x2-mcp-extension` 一次执行覆盖 Pi extension 加载、真实 Worker dispatcher 转发和唤醒对照。`z2-mcp-integration.sh` 转发到同一入口。

## Run 注意力专项

Run 注意力测试由 CI unit shards 执行，可用 `bash scripts/verify/run-attention.sh` 单独复跑。两个测试文件在 `scripts/verify/lib/test-targets.mjs` 的 ci target 闭包内：run-attention-domain、run-attention-integration。集成只经生产 scheduler 的 `advance()`，不直接调 sweep。协议桩使用虚拟时钟越过原 600000ms，取消则使用真实墙钟，分别记录 waiter、进程退出与下一轮启动时间；这些证据不代表付费模型或真实 60 分钟运行验收。

共享 schema、runtime 开关和取消路径变化还需完整类型/单元检查及受影响的 `o-turn-semantics` 门禁；租约超时回归由 CI 单测分片执行。Human 页面体验单列，SSR 或协议桩通过不记为 Human 确认。

## 证据复用与失效

验证记录注明覆盖的 commit、实际命令、退出码、日志或其他产物。验证未提交改动时，同时保存基准 commit、完整 diff 和必要的内容哈希，不要求先 commit 才能验证。仅创建 commit，不自动触发重跑；门禁或产物绑定 commit 时，按其实际要求重跑。

耗时区分 runner 执行时间、工具等待与工作流总时间，不能把后台启动命令返回的时间当作任务执行时间。

已有完整验证通过后，仅补说明、修链接或记录 Human 判定，不会自动使代码验证失效。保留原代码 commit 的验证证据，另记本次文档检查；不得写成本次 HEAD 已重新全量验证通过。

证据复用前，确认原受验 commit 与当前版本的关系、此后的完整 diff，以及运行环境和外部依赖是否仍符合原验证前提。对改变了受验行为、依赖、构建、数据库、环境或门禁的后续改动，按其影响重新验证。对绑定当前内容哈希或 commit 的产物，按对应门禁重新检查，不能仅因祖先关系成立就沿用。

Human 体验确认与技术验收分别记录。仅在文档中记录 Human 判定不触发完整技术验证。
