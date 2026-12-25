#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# I-P5a 项目级移除门禁：真实 SQLite + 真实域入口（不 mock 领域层）。
# Risk → Test
# Stage 4：项目自动唯一小助理固定为 Crew lead，project.leadProfileId 不可人工改任/清空，
#   小助理不能项目级移除、不能强制移除、不能移出 Crew → 分别断言 blocked/conflict/conflict，
#   成员行、Crew lead、project_member 与诊断事件全部不变；数据库触发器拒绝改任给 worker。
# 旧 worker 被误当成负责人 → 普通成员身份仍可正常移除；旧历史坏数据（raw chat.lead_profile_id
#   指向旧 worker）用显式 SQLite 更新模拟，此时由 owner_duties 阻断；恢复 raw lead 后旧 worker 可移除。
# 移除有活跃 run 的 Agent 留下无人接的输入 → 普通 worker 种入 queued run/pending 输入时整次移除被拒
#   （d10 拒绝优先），run 仍 queued、pending 输入仍 pending、成员行仍在，且不写诊断事件
#   （人类消息在 Crew 只唤醒固定小助理 lead，不再冒领成 worker 的 run）。
# 移除后普通 Crew 成员列表还留着这个人（显式 chat_member ∩ project_member）→ 无在途时移除成功，
#   Crew chat_member 行物理消失，DM 成员行保留（d14）。
# pending 输入一直挂着 → 未下发的输入转 cancelled/membership_revoked，delivered 输入不被改写（d11）。
# 重复移除报错或留副作用 → 第二次移除成功且所有表快照不变；拼错 profile id 仍是 not_found。
# 移除后历史读不到或还能发言 → Crew/DM 的历史消息、instance、run、输入（含取消事实）仍可读，
#   有效成员视图不再包含它；以它身份发言在 Crew 两个对话为 not_found、旧 DM 为 forbidden，
#   且不落消息行。
# Crew 成员不随移除消失 → 默认 Crew 显式成员精确等于 Human + 固定小助理 lead + 仍在项目的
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
