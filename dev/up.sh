#!/bin/sh
# Run tldraw office and the bridge together on this machine. Ctrl-C stops both.
#   dev/up.sh                real Linear (API key). Data: office-data/, bridge-data/bridge.sqlite
#   MOCK_LINEAR=1 dev/up.sh  fake Linear, API key, dev sign-in. Data: office-data-mock/, bridge-data/mock.sqlite
#   MOCK_OAUTH=1 dev/up.sh   fake Linear, production setup: Sign in with Linear, Connect Linear, webhooks.
#                            Data: office-data-oauth/, bridge-data/oauth.sqlite
# The fake-Linear modes use their own data, so tests never touch the real setup.
NODE="node"; command -v mise >/dev/null 2>&1 && NODE="mise exec -- node"
cd "$(dirname "$0")/.." || exit 1
[ -f .env ] || { echo "BRIDGE_SECRET=$(openssl rand -hex 24)" > .env; echo "created .env"; }
set -a; . ./.env; set +a
trap 'kill 0' INT TERM EXIT
if [ -n "$MOCK_LINEAR" ] || [ -n "$MOCK_OAUTH" ]; then
	export LINEAR_API_URL=http://127.0.0.1:3399/graphql
	if [ -n "$MOCK_OAUTH" ]; then
		export OFFICE_DATA=office-data-oauth BRIDGE_DB=bridge-data/oauth.sqlite AUTH_MODULE=deploy/auth.mjs \
			LINEAR_CLIENT_ID=mock-client LINEAR_CLIENT_SECRET=mock-secret LINEAR_WORKSPACE=acme \
			LINEAR_AUTHORIZE_URL=http://127.0.0.1:3399/oauth/authorize LINEAR_TOKEN_URL=http://127.0.0.1:3399/oauth/token \
			LINEAR_WEBHOOK_SECRET=mock-webhook-secret MOCK_WEBHOOK_SECRET=mock-webhook-secret \
			MOCK_WEBHOOK_URL=http://127.0.0.1:3333/linear/webhook MOCK_TOKEN_TTL=320
	else
		export OFFICE_DATA=office-data-mock BRIDGE_DB=bridge-data/mock.sqlite
	fi
	$NODE dev/mock-linear.mjs &
fi
export OFFICE_DATA=${OFFICE_DATA:-office-data}
dev/serve.sh > "$OFFICE_DATA.log" 2>&1 &
# Restart the bridge if it exits (it exits on purpose after an unexpected error).
( while true; do $NODE --no-warnings src/main.mjs; echo "bridge exited ($?); restarting in 2 s"; sleep 2; done ) &
wait
