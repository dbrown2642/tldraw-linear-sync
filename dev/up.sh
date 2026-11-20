#!/bin/sh
# Run tldraw office (dev sign-in) and the bridge together. Ctrl-C stops both.
#   dev/up.sh                -> real Linear, data in office-data/ and bridge-data/bridge.sqlite
#   MOCK_LINEAR=1 dev/up.sh  -> fake Linear (dev/mock-linear.mjs), with completely separate data
#                               (office-data-mock/, bridge-data/mock.sqlite), so tests can't touch
#                               anything real.
NODE="node"; command -v mise >/dev/null 2>&1 && NODE="mise exec -- node"
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "BRIDGE_SECRET=$(openssl rand -hex 24)" > .env; echo "created .env"; }
set -a; . ./.env; set +a
trap 'kill 0' INT TERM EXIT
if [ -n "$MOCK_LINEAR" ]; then
	$NODE dev/mock-linear.mjs &
	export LINEAR_API_URL=http://127.0.0.1:3399/graphql BRIDGE_DB=bridge-data/mock.sqlite OFFICE_DATA=office-data-mock
fi
export OFFICE_DATA=${OFFICE_DATA:-office-data}
dev/serve.sh > "$OFFICE_DATA.log" 2>&1 &
# Restart the bridge if it exits (it exits on purpose after an unexpected error).
( while true; do $NODE --no-warnings src/main.mjs; echo "bridge exited ($?); restarting in 2 s"; sleep 2; done ) &
wait
