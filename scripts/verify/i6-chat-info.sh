#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# I-P5a 会话读模型门禁：真实 SQLite + 真实领域入口（不 mock 领域层）。
# Risk → Test
# Crew lead 唯一事实来源是显式指定的 chat.lead_profile_id，不随首个 Agent 成员决定 →
#   断言 crew.leadProfileId 指向显式指定的 lead，Crew 显式成员包含 lead 与普通 worker 成员。
# 群里多个 Agent 被点名会扇出 run / 串到别人 → 人类点名叫三名 worker 只唤醒显式 lead：
#   只有 1 条 run、只有 lead 有 instance，会话读模型返回 lead 自己的活跃 run。
# 成员变更误改 lead / DM 读模型被带偏 → lead 保持不变；DM 的 ChatDetail 与 getChatInfo
#   字段集合写死断言（改造前形状），governance 能力保持不变。
# Info Hub run 列表无法按会话聚合 → 会话聚合给出会话、标题、去重 Agent 数与状态分布；
#   同一 Agent 的多条 run 只计 1 个 Agent；Crew 与 DM 分别聚合，DM 不被当成 Crew 关联。
verification_dir="$(mktemp -d "${TMPDIR:-/tmp}/sprout-i6-chat-info.XXXXXX")"
trap 'rm -rf "$verification_dir"' EXIT
export DATABASE_URL="$verification_dir/chat-info.sqlite"
export NODE_ENV=test
export NO_PROXY=localhost,127.0.0.1
export no_proxy="$NO_PROXY"
node --import tsx tests/fixtures/chat-info.ts
