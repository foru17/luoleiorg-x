#!/usr/bin/env bash
set -euo pipefail

fail() {
  echo "FAIL $*" >&2
  exit 1
}

command -v gitleaks >/dev/null 2>&1 || fail '缺少 gitleaks，无法验证拦截'
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/.cache"
tmp=$(mktemp -d "$root/.cache/secret-hook.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT

# Keep the fixture and its index independent even when invoked from a Git hook.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
cd "$tmp"
git init -q --template=
mkdir -p .git/hooks
cp "$root/.githooks/pre-commit" .git/hooks/pre-commit

node --input-type=module > candidate.txt <<'JS'
import { randomInt } from "node:crypto";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const suffix = Array.from({ length: 36 }, () => alphabet[randomInt(alphabet.length)]);
console.log(["gh", "p_", ...suffix].join(""));
JS
git add -- candidate.txt
result=0
.git/hooks/pre-commit >scan.log 2>&1 || result=$?
[[ "$result" == 1 ]] || fail "假 token 未触发预期的拦截，退出码 $result"
echo "PASS 假 GitHub token 被拦截（退出码 $result）"

# Leave the fake token untracked to verify that only staged changes are scanned.
git rm -q --cached -- candidate.txt
echo 'ordinary text' > safe.txt
git add -- safe.txt
.git/hooks/pre-commit >scan.log 2>&1 || fail "无害文件被拒绝，退出码 $?"
echo 'PASS 无害文件放行（退出码 0）'
