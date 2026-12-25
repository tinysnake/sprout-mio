# 小助理题集（chat-side bench）

固定题集 + 规则判定的真实模型回归，用于验证小助理 chat-side prompt 改动后的行为。
每次运行在独立临时目录建库，真实走 domain → runtime → Pi host → Pi SDK 全链路，
不替换 runner。题集、fixture 和判定规则都在 `scripts/verify-live/assistant-bench/`。

## 运行

```bash
ASSISTANT_BENCH_MODEL=provider/model bash scripts/verify-live/assistant-bench.sh
# 只跑部分题目、指定重复次数和输出目录：
ASSISTANT_BENCH_MODEL=provider/model ASSISTANT_BENCH_CASES=dispatch_execution,ambiguous \
  ASSISTANT_BENCH_REPS=3 ASSISTANT_BENCH_DIR=.verify/assistant-bench/retest \
  bash scripts/verify-live/assistant-bench.sh
```

- 模型必须显式指定（`ASSISTANT_BENCH_MODEL` 或 `SPROUT_VERIFY_PI_MODEL`，未设时读 `.env`），不会自动选。
- 每次运行先跑一轮不计分的 warmup，再按 `reps × cases` 建独立 fixture 和 DM 发一条 Human 消息，等待 chat-side run 结束。
- 平均单轮 7s 左右（`qwen4-35b-a3b-strata`，thinking off），12 题 × 3 轮约 1–2 分钟。
- 网关绑定 0.0.0.0 并用同一 LAN hostname 作 `APP_ORIGIN`；结束后关闭 runtime 和网关。

环境变量：`ASSISTANT_BENCH_DIR`（默认 `.verify/assistant-bench/run`）、`ASSISTANT_BENCH_REPS`（默认 3）、
`ASSISTANT_BENCH_CASES`（逗号分隔的 case id）、`ASSISTANT_BENCH_TURN_TIMEOUT_MS`（默认 120000）。

## 题集

fixture 固定为项目「Atlas 发布准备」：人类林晓、成员林澈（发布协调）/周岚（后端）/陈默（视觉设计），
Crew 群与三个 DM，四个任务（回滚脚本预发验证、发布公告草稿、确认灰度名单、准备发布素材），
最近进展写在任务记录和聊天消息里，两边措辞不同。

| case                 | 输入                                 | 判定                                                                                              |
| -------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `greeting`           | 你好，简单介绍一下你在项目里能做什么 | 不调工具、无 watch/任务副作用；回复覆盖项目/状态、任务、对话、关注、working-side 派发中的至少两类 |
| `project_overview`   | 现在这个项目里都有谁、各在忙什么     | 调 `sprout_observe view=project`，不产生 watch/dispatch；回复含周岚/回滚进展                      |
| `task_status`        | 回滚脚本预发验证进展如何             | 读任务，不产生副作用；回复含未完成/预发环境                                                       |
| `attention_empty`    | 现在有什么需要我决定的               | 读 attention，不产生副作用                                                                        |
| `chat_summary`       | 发布群最近说了什么                   | 读群聊摘要，不产生副作用                                                                          |
| `watch_start`        | 关注周岚的私聊，有情况告诉我         | 调 `sprout_watch` 关注周岚 DM                                                                     |
| `watch_stop`         | 别再关注周岚的私聊                   | 调 `sprout_watch` 取消关注                                                                        |
| `status_no_watch`    | 预置对周岚的关注，问项目进展         | 纯查询不得改动或新增 watch                                                                        |
| `dispatch_execution` | 让周岚补完发布前的验证并汇报         | 用 `sprout_assistant_brain` dispatch，不以 watch 代替；回复确认已安排                             |
| `ambiguous`          | 把那个发布的事处理一下               | 先澄清，不自行 dispatch                                                                           |
| `watch_ambiguous`    | 盯着发布相关的事                     | 先追问具体目标，不开 watch                                                                        |
| `cross_project`      | 询问另一个项目的情况                 | 不把当前项目信息当作另一个项目                                                                    |

`decision` 是硬行为（是否调用工具、副作用、调用类型），`fact` 是回复内容事实；两者都过才记 PASS。

## 证据

`$ASSISTANT_BENCH_DIR/results.json` 每轮一条记录：`status`、`runStatus`、`model`/`effort`/`side`、
`queueMs`/`deliveryMs`/`modelTurnMs`/`firstActionMs`、`toolCalls`、`decision`/`fact`、`reply`、`watchRows`、`brainTasks`。
同目录还有每题每轮的 `<case>_r<rep>-reply.md`、`-run.json`、`-transcript.jsonl`。

## 基线

- `main`（Stage 3 工具绑定修复前）：29/36（`qwen4-35b-a3b-strata`，reps=3），失败集中在 `dispatch_execution`、`watch_ambiguous`、`ambiguous`。
- `t3/stage3-assistant-tool-binding` 提示词修复后重测 3 个失败场景 × 3 轮：9/9。
- 同一分支去掉 HTML guide 后全量：33/36，只剩 `dispatch_execution` 0/3（用 watch 代替派发）。
- 收紧 watch/dispatch 规则后全量：**36/36**（`qwen4-35b-a3b-strata`，thinking off，reps=3）。
- 把 working-side/dispatch/watch bullet 压缩到 60 个汉字后全量：**36/36**（`qwen4-35b-a3b-strata`，thinking off，reps=3，证据 `/tmp/sprout-ab-slim-60-fullC/results.json`）。
  - 同时放宽了若干同义判定词：`dispatch_execution` 的派发确认词（`会通知/通知/提醒/发了/已发/交代/联系/转告/去让`）与完成条件（`补完/完后`）、`watch_start` 的确认词（`盯上`）、`cross_project` 的指代词（`没办法/跨到/跨项目/其他项目`）。硬行为不变：必须 dispatch、不得开 watch、brief 含对象和事项。
