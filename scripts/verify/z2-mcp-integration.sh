#!/usr/bin/env bash
set -euo pipefail
exec bash "$(dirname "$0")/x2-mcp-extension.sh" "$@"
