#!/usr/bin/env bash
# Set up (or upgrade) tldraw office + the Linear bridge on Ubuntu 24.04. Run as root from a copy
# of this repository on the server. Safe to run again: re-running upgrades code and keeps data.
#
#   sudo DOMAIN=office.example.com LINEAR_WORKSPACE=example \
#        LINEAR_CLIENT_ID=… LINEAR_CLIENT_SECRET=… LINEAR_WEBHOOK_SECRET=… \
#        ADMIN_EMAILS=you@example.com deploy/setup.sh
#
# DOMAIN               address people use; its DNS record must already point at this server
# LINEAR_WORKSPACE     Linear workspace URL key (linear.app/<key>); only its members can sign in
# LINEAR_CLIENT_ID     from the Linear OAuth application
# LINEAR_CLIENT_SECRET from the Linear OAuth application
# LINEAR_WEBHOOK_SECRET  the application's webhook signing secret (optional; without it the
#                      bridge polls Linear every 20 s instead)
# MCP_REDIRECT_URIS    comma-separated web addresses MCP clients may receive sign-ins at, matched
#                      exactly (optional; default Claude's: https://claude.ai/api/mcp/auth_callback,
#                      https://claude.com/api/mcp/auth_callback; the person's own computer is always allowed)
# ADMIN_EMAILS         comma-separated; server admins (own every board, manage the Linear connection).
#                      Required on the first install.
# LICENSE_KEY          tldraw office license key (optional; https://office.tldraw.com/license). Saved in
#                      the office data folder, so later runs don't need it. Without a key the server is
#                      read-only; anyone signed in can also add one in the app (server menu → License key…).
#
# Values are saved in /etc/tldraw-office.env; on later runs, omitted values keep their saved value.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
# Use the system Node.js installed below (the services run /usr/bin/node), not another one on PATH.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
SRC=$(cd "$(dirname "$0")/.." && pwd)
APP=/opt/tldraw-linear-bridge
OFFICE_DATA=/var/lib/tldraw-office
BRIDGE_DATA=/var/lib/tldraw-linear-bridge
ENV_FILE=/etc/tldraw-office.env

saved() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 || true; }
DOMAIN=${DOMAIN:-$(saved ORIGIN | sed 's#^https://##')}
LINEAR_WORKSPACE=${LINEAR_WORKSPACE:-$(saved LINEAR_WORKSPACE)}
LINEAR_CLIENT_ID=${LINEAR_CLIENT_ID:-$(saved LINEAR_CLIENT_ID)}
LINEAR_CLIENT_SECRET=${LINEAR_CLIENT_SECRET:-$(saved LINEAR_CLIENT_SECRET)}
LINEAR_WEBHOOK_SECRET=${LINEAR_WEBHOOK_SECRET:-$(saved LINEAR_WEBHOOK_SECRET)}
MCP_REDIRECT_URIS=${MCP_REDIRECT_URIS:-$(saved MCP_REDIRECT_URIS)}
BRIDGE_SECRET=$(saved BRIDGE_SECRET)
ADMIN_EMAILS=${ADMIN_EMAILS:-}
LICENSE_KEY=${LICENSE_KEY:-}
for v in DOMAIN LINEAR_WORKSPACE LINEAR_CLIENT_ID LINEAR_CLIENT_SECRET; do
	[ -n "${!v}" ] || { echo "Missing $v. See the comment at the top of this script." >&2; exit 1; }
done
if [ -z "$ADMIN_EMAILS" ] && ! grep -q '"admins"' "$OFFICE_DATA/office-server.json" 2>/dev/null; then
	echo "Missing ADMIN_EMAILS (required on the first install). See the comment at the top of this script." >&2; exit 1
fi

echo "== Packages: Node.js 22, Caddy"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg debian-keyring debian-archive-keyring apt-transport-https rsync >/dev/null
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a===22&&b>=13?0:1)' 2>/dev/null; then
	curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
	apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v caddy >/dev/null; then
	curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
	curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
	apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<13)) { console.error("Node 22.13+ required, have "+process.version); process.exit(1) }'

echo "== Service user and folders"
# tldraw office runs as `tldraw`, the bridge as `tldraw-bridge` (also in group `tldraw`, to read the
# shared settings file). Each data folder is private to its own user.
id tldraw >/dev/null 2>&1 || useradd --system --home-dir "$OFFICE_DATA" --shell /usr/sbin/nologin tldraw
id tldraw-bridge >/dev/null 2>&1 || useradd --system --home-dir "$BRIDGE_DATA" --shell /usr/sbin/nologin --groups tldraw tldraw-bridge
install -d -o tldraw -g tldraw -m 700 "$OFFICE_DATA"
install -d -o tldraw-bridge -g tldraw-bridge -m 700 "$BRIDGE_DATA"

echo "== Code"
install -d "$APP"
rsync -a --delete --exclude node_modules --exclude .git --exclude 'office-data*' --exclude bridge-data \
	--exclude captures --exclude vendor --exclude .env "$SRC/" "$APP/"
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
(cd "$APP" && dev/fetch-office.sh)

echo "== Browser for board exports (MCP export_board)"
# Playwright's headless Chromium and the system libraries it needs; kept outside $APP so code
# updates don't remove it. Only runs during an export.
install -d -m 755 /opt/tldraw-browsers
(cd "$APP" && PLAYWRIGHT_BROWSERS_PATH=/opt/tldraw-browsers node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium >/dev/null)
chmod -R a+rX /opt/tldraw-browsers
# A small swap file, so an export on a busy 2 GB server slows down instead of being killed.
if ! swapon --show=NAME --noheadings | grep -q .; then
	fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
	grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== Settings ($ENV_FILE)"
[ -n "$BRIDGE_SECRET" ] || BRIDGE_SECRET=$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')
umask 077
cat > "$ENV_FILE" <<EOF
ORIGIN=https://$DOMAIN
BRIDGE_SECRET=$BRIDGE_SECRET
BRIDGE_URL=http://127.0.0.1:3334
LINEAR_WORKSPACE=$LINEAR_WORKSPACE
LINEAR_CLIENT_ID=$LINEAR_CLIENT_ID
LINEAR_CLIENT_SECRET=$LINEAR_CLIENT_SECRET
LINEAR_WEBHOOK_SECRET=$LINEAR_WEBHOOK_SECRET
MCP_REDIRECT_URIS=${MCP_REDIRECT_URIS:-https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback}
EOF
chgrp tldraw "$ENV_FILE" && chmod 640 "$ENV_FILE"
umask 022

echo "== tldraw office data folder ($OFFICE_DATA)"
if [ ! -f "$OFFICE_DATA/office-server.json" ] || [ -n "$ADMIN_EMAILS" ]; then
	ADMIN_EMAILS="$ADMIN_EMAILS" node -e '
		const fs = require("fs"), path = process.argv[1]
		const config = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : { name: "tldraw office" }
		config.auth = { ...config.auth, policy: "./auth.mjs" }
		const admins = (process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)
		if (admins.length) config.auth.admins = admins.map((e) => "linear:" + e)
		fs.writeFileSync(path, JSON.stringify(config, null, "\t") + "\n")
	' "$OFFICE_DATA/office-server.json"
fi
cp "$APP/deploy/auth.mjs" "$OFFICE_DATA/auth.mjs"
cp "$APP/src/bridge-hooks.mjs" "$APP/src/linear-signin.mjs" "$APP/src/linear-oauth.mjs" "$OFFICE_DATA/"
chown -R tldraw:tldraw "$OFFICE_DATA"
chown -R tldraw-bridge:tldraw-bridge "$BRIDGE_DATA"

echo "== tldraw office license"
office_license() { runuser -u tldraw -- /usr/bin/node "$APP/vendor/office-server.js" license "$@"; }
if [ -n "$LICENSE_KEY" ]; then
	# Checks the key before saving it, and keeps a key that lasts longer.
	office_license set "$OFFICE_DATA" "$LICENSE_KEY" || { echo "tldraw office didn't save the license key (reason above). Services were not restarted." >&2; exit 1; }
else
	office_license status "$OFFICE_DATA" || true
fi

echo "== HTTPS (Caddy)"
# This replaces /etc/caddy/Caddyfile: the server is dedicated to tldraw office.
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	request_body {
		max_size 100MB
	}
	reverse_proxy 127.0.0.1:3333
}
EOF
systemctl reload caddy 2>/dev/null || systemctl restart caddy

echo "== Services"
cp "$APP"/deploy/tldraw-office.service "$APP"/deploy/tldraw-linear-bridge.service "$APP"/deploy/tldraw-backup.service "$APP"/deploy/tldraw-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet tldraw-office tldraw-linear-bridge tldraw-backup.timer
systemctl restart tldraw-office
sleep 2
systemctl restart tldraw-linear-bridge
systemctl start tldraw-backup.timer

echo "== Checks"
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:3333/healthz >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:3333/healthz >/dev/null && echo "tldraw office: running" || { echo "tldraw office: NOT running. journalctl -u tldraw-office -n 50" >&2; exit 1; }
systemctl is-active --quiet tldraw-linear-bridge && echo "bridge: running" || { echo "bridge: NOT running. journalctl -u tldraw-linear-bridge -n 50" >&2; exit 1; }
if curl -fsS "https://$DOMAIN/healthz" >/dev/null 2>&1; then echo "https://$DOMAIN: reachable"; else echo "https://$DOMAIN: not reachable yet (DNS or certificate pending; Caddy retries automatically)"; fi
if office_license status "$OFFICE_DATA" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit(JSON.parse(s).readOnly?0:1))'; then
	echo
	echo "WARNING: tldraw office is read-only: no one can edit or create files, and comments from Linear can't reach boards."
	echo "Run this script again with LICENSE_KEY=<key>, or add the key in the app (server menu → License key…)."
fi
echo
echo "Done. Open https://$DOMAIN/linear"
