#!/bin/sh
# Start the pinned office server with the dev sign-in module and bridge hooks.
# OFFICE_DATA picks the data folder (default office-data; the fake-Linear setup uses its own).
NODE="node"; command -v mise >/dev/null 2>&1 && NODE="mise exec -- node"
cd "$(dirname "$0")/.."
DATA=${OFFICE_DATA:-office-data}
mkdir -p "$DATA"
[ -f "$DATA/office-server.json" ] || echo '{ "name": "dev", "auth": { "policy": "./auth.mjs" } }' > "$DATA/office-server.json"
cp dev/auth.mjs src/bridge-hooks.mjs "$DATA/"
set -a; . ./.env; set +a
OFFICE_DATA_DIR="$PWD/$DATA" HOST=127.0.0.1 ORIGIN=http://localhost:3333 LOG_FORMAT=json exec $NODE vendor/office-server.js serve "./$DATA"
