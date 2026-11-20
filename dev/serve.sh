#!/bin/sh
# Start the pinned tldraw office server with a sign-in module and the bridge hooks.
#   OFFICE_DATA  data folder (default office-data)
#   AUTH_MODULE  sign-in module (default dev/auth.mjs: pick a test person or enter an email)
NODE="node"; command -v mise >/dev/null 2>&1 && NODE="mise exec -- node"
cd "$(dirname "$0")/.." || exit 1
DATA=${OFFICE_DATA:-office-data}
mkdir -p "$DATA"
[ -f "$DATA/office-server.json" ] || echo '{ "name": "dev", "auth": { "policy": "./auth.mjs" } }' > "$DATA/office-server.json"
cp "${AUTH_MODULE:-dev/auth.mjs}" "$DATA/auth.mjs"
cp src/bridge-hooks.mjs src/linear-signin.mjs src/linear-oauth.mjs "$DATA/"
set -a; . ./.env; set +a
OFFICE_DATA_DIR="$PWD/$DATA" HOST=127.0.0.1 ORIGIN=http://localhost:3333 LOG_FORMAT=json exec $NODE vendor/office-server.js serve "./$DATA"
