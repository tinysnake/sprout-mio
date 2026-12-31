# Agent profiles：核心范围与决策记录

状态：讨论中。本文记录已确认的产品决定，不代表实现已经完成。分期以 core-scope.md 为准：一期为当前范围，二期明确要做，未来方向时间未定。

## 已确认的核心

### 人设与执行配置

- Agent profile 包含名称、职位、人设指令，以及默认的 harness、model、effort。
- 职位和工作描述说明这个 Agent 在团队里承担什么工作，可留空，供模型判断选人。它们不表示权限，也不影响谁能管理 Project；职位留空时界面不显示职位。
- 创建分身时直接使用 profile 的默认配置，不要求逐个分身另行选择。
- Profile 可用于不同 Project；各 Project 维护自己的 Agent 成员集合，支持添加和移除 Agent。Crew 成员显式加入，不随该集合自动同步。
- 从 Project 移除 Agent 时，它退出所在 Crew，与人类的既有 DM 归档、不可继续聊天。
- 同一 Agent 重新加入 Project 时，既有 DM 重新激活；不自动回到原 Crew，需另行显式加入。
- 一期 Agent 有活动 runs、持有租约、担任 Crew lead 或其 DM 仍有 assigned Tasks 时阻止移除；Human 先手动处理这些关联，再正常移除。
- 二期提供强制移除及自动善后：中止 runs、撤权，Crew lead 责任由 Human 接任、DM 未完成 Tasks 退回 proposed，确认撤权后释放租约；无法确认时保留占用。历史、施工记录、文件、进程及其他 Projects 不随之删除或改变。完整规则见 core-scope.md。

### 职位不是权限

- 职位（`jobTitle`，≤40 字）与工作描述（`description`，≤500 字）是 profile 给模型判断选人的建议，回答“这个 Agent 做什么事”，仍然不是权限。
- 权限等级是二期的项目级 Agent 权限设计，回答“这个 Agent 能做什么事”，本期不存在。
- lead（Crew）或 DM 的唯一 Agent 是具体对话里的负责人，回答“这段对话由谁组织”，与职位无关。
- 三者不互相推导：职位与描述不会授予权限，不决定 lead 指定、成员管理或租约申请；模型可将它们作为 Task 分配和 Crew 委派的选人建议。

### 配置更新

- 名称、职位、人设、harness、model 和 effort 都可以修改，修改后已有分身从下一轮运行开始使用新配置。
- model 和 effort 留空表示沿用 Project Pi profile 的默认值，界面以「使用默认」呈现，不引入额外的占位取值。
- 正在执行的一轮不受此次修改影响。
- 配置更新保留各分身的对话历史、身份和已持有租约，不重建分身。

### 分身身份

- 一个分身由 Agent profile × Chat 唯一确定，同一 profile 在一段对话中最多有一个分身。
- 同一对话中的多轮运行属于同一个分身，运行结束或服务重启不改变其身份。
- 不同对话中的分身是独立个体，不能共享或代用彼此的 Machine 租约。

### Agent status 与活动 run 信息

- Info Hub 分别展示 Agent 的 status（运行中、待机中、出错及具体错误），以及按 Chat 关联的正在运行的 agent-runs。
- 该 Agent 在某个 Chat 没有活动 run 时，不显示该 Chat 的运行条目；这不改变对话成员、分身身份或租约记录。
- 有活动 agent-run 时，status 为运行中；新 run 启动即按此规则显示，不设置 turn 数门槛。
- 所有相关 agent-runs 都已结束，且最后一个 run 报错时，status 为出错，展示该 run 的具体错误；都已结束且不满足此条件时为待机中。
- 上一轮错误保留在对应 run 的记录中，不阻止当前状态显示运行中。最近一轮 run 的结果不作为独立基本信息展示项。
- status 仅汇总当前 Project 内该 Agent 的全部 runs。Project 是 Sprout 信息和上下文硬边界，Sprout 不提供其他 Projects 的活动；同一 profile 在其他 Projects 的 runs 不影响当前 status，也不进入活动 run 列表。

### Pi 配置与认证来源

- 宿主全局 Pi agent 目录（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）只提供全局安装的 Pi SDK 与版本，以及宿主自身使用；不作为 Project 运行配置来源。
- 每个 Project 仍使用独立的 Pi profile 目录（`SPROUT_PI_DATA_DIR/projects/<projectId>/profile`）保存 `settings.json`、profile packages/extensions 与 profile prompts；Project 运行只从这里读取默认设置、Pi 扩展与 prompts。
- 当前账号的 provider 目录（`SPROUT_PI_DATA_DIR/users/<userId>/provider`，目录 0700、文件 0600）保存 `auth.json`、`models.json` 与 `models-store.json`。Provider 登录凭据、自定义 Provider 与模型目录按账号隔离，在所有 Project 中共享；旧 Project profile 中的 `auth.json`/`models.json` 直接忽略，不做迁移或双读。
- Project extension 只从该 Project profile 的 packages/local 路径解析，并只加载与 Project 已确认安装记录匹配的包；不读取宿主全局 packages 或宿主 settings。已确认包声明的 skills 同样作为项目技能来源。账号级自定义 Provider 保留宿主 SDK 内置 Provider ID；其余 ID 均可作为自定义 Provider。
- 宿主 extensions、themes、context files 不继承，宿主 prompts 也不继承；prompts 只使用 Project profile 的 prompts（若存在）。技能来源按 Project 隔离：Project profile `skills/` 管理技能覆盖，已确认安装的 Project profile extension package 通过 `package.json` 的 `pi.skills` 声明贡献项目级技能，两者始终加载；随后加载工作区 `.agents/skills`；per-Project `globalSkillsEnabled` 默认关闭，打开后只额外加载宿主 agent 目录 `skills/`（`~/.pi/agent/skills`，支持 `PI_CODING_AGENT_DIR`）与 `~/.agents/skills`，不加载宿主 Pi packages、宿主 settings 中的 packages 或任意配置路径。Project 设置页的 ZIP/npx 安装是简单安装器，不保留修订历史、不建安装表、不做容器隔离。旧快照重开按当前有效技能重新解析，不重放陈旧路径。
- 模型目录与模型测试按当前账号 provider 目录读取和缓存，边界只需登录会话，不要求 Project 授权；Agent profile 与 `/agents` 详情因此可以在没有 Project 上下文时列出并测试模型。
- 会话与摘要快照记录当轮 Project profile 目录与账号 provider 目录；读取旧快照缺少 provider 字段时按 Project 所有者回退到当前账号 provider 目录，缺少 profile 字段时按 `projectId` 回退到当前 Project profile。
- `/agents` 页面的「模型供应商」区块提供当前账号 provider 的登录/退出与认证管理：认证只写入账号 provider 的 `auth.json`，在所有 Project 共享，不读取或修改宿主 `auth.json`；支持 API key 与 OAuth 交互提示/事件、浏览器回调捕获及手工授权码回退，并可取消清理会话。浏览器只看到掩码或非敏感元数据，原始密钥与令牌不返回、不记日志。
- 同一区块支持添加、编辑与删除第三方自定义 provider：API 类型覆盖 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Gemini；配置写入账号 provider 的 `models.json`，API key 写入同一账号的 `auth.json`，账号级模型目录、模型测试与 Project runner 的凭据/模型文件都按账号 provider 读取，Project runner 的默认设置仍按 Project profile 读取；保留预置 provider 与模型 ID/URL/重复项校验。支持通过各协议模型列表接口自动获取并筛选模型、批量选择与逐模型调整参数（包括从模型列表读取上下文窗口、最大输出、reasoning 与 `supported_reasoning_levels` 映射为 `thinkingLevelMap`，以及逐模型编辑思考档位），无需逐个手工添加；内置 Provider 账户列表支持名称/ID 子序列 fuzzy 搜索。不提供宿主 Pi 配置导入界面，也不改变宿主环境变量凭据的回退语义。
- Project 配置隔离不改变各对话分身的独立身份、历史和租约归属。

### 本地与远端工具

- 宿主本地工具面只保留只读能力：文件读取、内容搜索、目录列举、只读 Git 查询与时间；不向 Agent 提供宿主 shell、文件编辑或写入工具。web 访问等能力由 Project 安装的 Pi extension 提供。
- Sprout extension 另提供明确指定 Machine 的远端操作工具。
- 两套工具并存，由 Agent 选择使用；不将原有工具自动重定向到 Machine。
- Agent 可以通过 Project 的宿主侧仓库入口分析分支、源码和历史等，无需 Machine 租约，也无需先创建 Task。宿主副本与 Machine 现场分别识别，回答依据的来源和版本不能混用。
- 需要读取或操作 Machine 现场时，包括机器相关的环境排查和任务中的只读确认，仍使用远端工具并取得对应租约；DM 中可以直接申请，Task 不是租约申请的前提。
- 远端 Machine 操作必须核验分身所属 Project、Machine 是否加入该 Project，以及分身在该 Project × Machine 上的持有租约。其他 Project 的租约不授予本项目操作权。
- Project 硬隔离限定在 Sprout 数据、上下文和授权层。宿主侧始终保持只读；即使持有租约，写入与命令执行也只发生在目标 Machine，不回流到宿主。不承诺由 Sprout 提供操作系统层面的项目隔离；Machine 内部由 Project organization 负责。

### 远端工作

- Harness 运行在 Machine 之外，通过 harness 扩展或 MCP tools 操作 sprout-worker 提供的 Machine 能力。
- Machine 不要求安装 agent harness。
- 第一版只接入 Pi，通过 Pi extension 打通对话、分身和远端 Machine 操作。
- 其他 harness 及其 MCP tools 接入属于未来方向，实施时间未定，不承诺二期。

## Agent 运行侧

Agent 默认只有工作侧（working-side）。工作侧沿用 profile 的 model、effort 与工作上下文。对话侧（chat-side）是可选配置，有自己的模型、思考强度、工具授权与会话。每个 run 持久化 `side`，取值为 `chat` 或 `working`，调度、宿主与 gateway 使用该值。

Profile 创建时选择不可变的 `purpose`。默认 `worker`，预设 `assistant` 开启对话侧，并在 Human 所有的 Project DM 中保留小助手功能。现有设置的 model、effort 对应对话侧，`workingModel`、`workingEffort` 对应工作侧配置。普通 Agent 只配置工作侧模型与思考强度；小助理同时配置工作侧和对话侧，工作侧在前。对话侧模型留空时沿用工作侧配置，输入框 placeholder 显示「与工作模型相同」。Agent 的名称、职位和人设两侧共享。工具注册、交办与通知边界见[原生助理契约](assistant-core.md)。

## 未来方向：模型用量与成本

- 保留按 run 和 Chat 的 token 用量与费用记录、查询能力的建设意图；实施时间未定，不纳入一期，也不承诺二期。
- 费用估算口径、价格来源及呈现方式留待后续设计。
