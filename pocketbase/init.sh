#!/usr/bin/env bash
# PocketBase 初始化（Ubuntu/Linux）：建超管 + 把 users 设为仅邮箱登录。
#
# 集合与 schema（conversations / secrets / verifications / users.crypto_salt）
# 由 pb_migrations/ 在 `pocketbase serve` 时自动应用，本脚本不再重复创建。
# 幂等，可重复执行。用法：./init.sh <PB_URL> <ADMIN_EMAIL> <ADMIN_PASSWORD>
set -euo pipefail

PB_URL="${1:-http://127.0.0.1:8090}"
ADMIN_EMAIL="${2:-admin@example.com}"
ADMIN_PASS="${3:-}"

if [ -z "$ADMIN_PASS" ]; then
  echo "用法: $0 <PB_URL> <ADMIN_EMAIL> <ADMIN_PASSWORD>" >&2
  exit 1
fi

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PB_BIN="$DIR/pocketbase"

# 1. 超管（已存在会报错，忽略）
"$PB_BIN" admin create "$ADMIN_EMAIL" "$ADMIN_PASS" --dir "$DIR/pb_data" 2>/dev/null \
  || echo "· 超管已存在，跳过"

# 2. 登录取 token（同时验证服务与迁移状态）
TOKEN=$(curl -sf -X POST "$PB_URL/api/admins/auth-with-password" \
  -H 'Content-Type: application/json' \
  -d "{\"identity\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASS\"}" \
  | grep -o '"token":"[^"]*"' | cut -d'"' -f4)
if [ -z "$TOKEN" ]; then
  echo "超管登录失败，服务是否已启动？($PB_URL)" >&2
  exit 1
fi

api() { curl -s -H "Authorization: $TOKEN" -H 'Content-Type: application/json' "$@"; }

# 3. users：只允许邮箱登录（username 是 PB 内置字段，格式受限，不参与登录）
api -X PATCH "$PB_URL/api/collections/users" \
  -d '{"options":{"allowEmailAuth":true,"allowUsernameAuth":false,"requireEmail":true,"onlyVerified":false,"minPasswordLength":8}}' >/dev/null
echo "✓ users 已设为仅邮箱登录"

# 4. 确认迁移已应用（conversations 集合存在且为 file cipher）
CONV=$(api "$PB_URL/api/collections/conversations" || true)
if echo "$CONV" | grep -q '"type": "file"'; then
  echo "✓ conversations 为 file cipher（迁移已应用）"
else
  echo "！conversations 迁移未应用，重启一次 pocketbase serve 即可" >&2
fi

echo
echo "初始化完成：$PB_URL"
