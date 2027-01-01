#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# I-P5a 项目级移除门禁：真实 SQLite + 真实域入口（不 mock 领域层）。
# Risk → Test
# 新契约：新建 Project 不自动建 Crew；Project 小助理仍固定为 project.leadProfileId，不可人工改任/清空，
#   小助理不能项目级移除、不能强制移除；Crew lead 唯一事实来源是 chat.lead_profile_id，
#   现任 lead 不能直接移出 Crew，也不能绕开 owner_duties 做项目级移除 → 断言 blocked/conflict/conflict，
#   成员行、Crew lead、project_member 与诊断事件全部不变；数据库触发器拒绝把 project lead 改任给 worker。
# 改任 Crew lead 后可移除旧 worker → 通过领域入口 setCrewLead 改任给仍在 Crew 的小助理，旧 worker 普通成员身份可正常移除。
# 移除有活跃 run 的 Agent → 种入 queued run/pending 输入时整次移除被拒（d10 拒绝优先），
#   run 仍 queued、pending 输入仍 pending、成员行仍在，且不写诊断事件
#   （人类消息在 Crew 只唤醒本 Crew 的 lead，不再冒领成 worker 的 run）。
# 移除后普通 Crew 成员列表还留着这个人（显式 chat_member ∩ project_member）→ 无在途时移除成功，
#   Crew chat_member 行物理消失，DM 成员行保留（d14）。
# pending 输入一直挂着 → 未下发的输入转 cancelled/membership_revoked，delivered 输入不被改写（d11）。
# 重复移除报错或留副作用 → 第二次移除成功且所有表快照不变；拼错 profile id 仍是 not_found。
# 移除后历史读不到或还能发言 → Crew/DM 的历史消息、instance、run、输入（含取消事实）仍可读，
#   有效成员视图不再包含它；以它身份发言在 Crew 两个对话为 not_found、旧 DM 为 forbidden，
#   且不落消息行。
# Crew 成员不随移除消失 → 显式创建的 Crew 成员精确等于 Human + 显式指定的小助理 lead + 仍在项目的
#   worker 成员（旧 worker/沉默成员不会被派生进 Crew）。
# 移除后旧 DM 仍接受 Human 消息（A02）→ DM 归档，Human 发言在写入前得到 conflict，
#   不落消息、不排队必败 run；重新加入 Project 后既有 DM 取消归档并恢复可用。
# 项目级移除成为越权入口 → 非创建者调用返回 not_found 且不产生副作用。
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-i5-project-removal.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/project-removal.sqlite"
export NODE_ENV=test
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
node --import tsx tests/fixtures/project-removal.ts
