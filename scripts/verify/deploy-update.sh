#!/usr/bin/env bash
# 自更新演练：在临时运行根目录里跑下载、激活、失败回滚，不碰真实实例。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
exec bash scripts/deploy/rehearse-update.sh
