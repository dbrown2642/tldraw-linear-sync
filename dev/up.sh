#!/bin/sh
# Run tldraw office (dev sign-in) and the bridge together. Ctrl-C stops both.
NODE="node"; command -v mise >/dev/null 2>&1 && NODE="mise exec -- node"
# MOCK_LINEAR=1 dev/up.sh  -> use the fake Linear in dev/mock-linear.mjs instead of the real one.
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "BRIDGE_SECRET=$(openssl rand -hex 24)" > .env; echo "created .env"; }
set -a; . ./.env; set +a
mkdir -p office-data
[ -f office-data/office-server.json ] || echo '{ "name": "dev", "auth": { "policy": "./auth.mjs" } }' > office-data/office-server.json
trap 'kill 0' INT TERM EXIT
if [ -n "$MOCK_LINEAR" ]; then
	$NODE dev/mock-linear.mjs &
	export LINEAR_API_URL=http://127.0.0.1:3399/graphql BRIDGE_DB=${BRIDGE_DB:-bridge-data/mock.sqlite}
fi
dev/serve.sh > office-data/server.log 2>&1 &
# Restart the bridge if it exits (it exits on purpose after an unexpected error).
( while true; do $NODE --no-warnings src/main.mjs; echo "bridge exited ($?); restarting in 2 s"; sleep 2; done ) &
wait
