#!/bin/sh
set -eu

echo "[entrypoint] preparing config from environment..."
node /app/prepare_config.cjs

exec node /app/xiaomi_auto_login.cjs --config /app/data/config.json "$@"
