#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# search:index overwrites a tracked file, including its generation timestamp.
check_search_index() (
  guides=data/article-chat-guides.json
  mkdir -p .cache
  backup=$(mktemp -d .cache/check.XXXXXXXX)
  if [[ -f "$guides" ]]; then
    cp -p "$guides" "$backup/original"
    trap 'mv "$backup/original" "$guides" && rmdir "$backup"' EXIT
  else
    trap 'rm -f "$guides" && rmdir "$backup"' EXIT
  fi
  pnpm search:index
)

check_search_index
# Scan the working tree's actual data, including the restored guides.
pnpm privacy:check
pnpm lint
pnpm typecheck
pnpm test

if [[ "${RUN_CHAT_EVAL:-}" == 1 ]]; then
  pnpm eval:chat --limit 30 --output .cache/chat-eval.json
else
  echo '跳过 eval:chat：缺少 RUN_CHAT_EVAL=1（需本地聊天服务，可能产生 API 费用）'
fi
