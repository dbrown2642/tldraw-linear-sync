# Deploying

One server runs tldraw office, the bridge, and Caddy (HTTPS). People sign in with Linear. The examples use `office.example.com` and Linear workspace `example`; substitute your own.

## 1. Server

A server running **Ubuntu 24.04 LTS** with 2 GB of memory and a fixed public IP address. Its firewall allows TCP 22, 80 and 443 only. Turn on your provider's automatic snapshots if it has them.

On Amazon Lightsail, for example: a Linux/Unix instance on the 2 GB plan in the region closest to the team, then **Networking → Attach static IP**, the **IPv4 firewall** rules above, and **Snapshots → Enable automatic snapshots**.

## 2. DNS

Create an `A` record for `office.example.com` pointing to the static IP. Check it with `dig +short office.example.com`.

## 3. Linear application

Create it at <https://linear.app/settings/api/applications/new>. This may require a Linear workspace admin.

| Field | Value |
|---|---|
| Name | `tldraw office` (shown in Linear as "<i>author</i> (via tldraw office)") |
| Callback URLs | `https://office.example.com/login/callback` and `https://office.example.com/linear/oauth/callback` |
| Webhooks | Enabled. URL `https://office.example.com/linear/webhook`. Events: **Comments**, **Emoji reactions**, **Issues**, **Issue attachments**, and **OAuth authorization events**. |

With the Comments event, replies made in Linear reach the board within seconds (otherwise within 20 seconds). With Emoji reactions, reactions do too (otherwise within 2 minutes). With Issues and Issue attachments, a pasted board link takes effect within seconds (otherwise within a minute). OAuth authorization events report the app being uninstalled.

Record the **client ID**, **client secret**, and **webhook signing secret**.

The first callback URL is for signing in to tldraw office. The second is for connecting the bridge. The bridge requests the scopes `read`, `comments:create` and `issues:create`. Sign-in requests `read` and `write`: each person's comments and reactions are then posted by their own Linear account. Linear has no narrower scope for reactions; `write` lets the token change anything the person can change in Linear. The bridge stores each person's Linear tokens in its database (`/var/lib/tldraw-linear-bridge`, readable only by the bridge's user); tldraw office does not keep them.

## 4. Install

Copy the committed code to the server (not the working folder: it can contain local data and keys), then run the setup script. From your clone of this repository:

```sh
git archive --format=tar.gz -o ../tldraw-linear-sync.tar.gz HEAD
cd ..
scp tldraw-linear-sync.tar.gz ubuntu@office.example.com:
ssh ubuntu@office.example.com
mkdir -p tldraw-linear-sync && tar -xzf tldraw-linear-sync.tar.gz -C tldraw-linear-sync && cd tldraw-linear-sync
# The leading space keeps the command, with its secrets, out of the shell history.
 sudo DOMAIN=office.example.com LINEAR_WORKSPACE=example \
     LINEAR_CLIENT_ID=… LINEAR_CLIENT_SECRET=… LINEAR_WEBHOOK_SECRET=… \
     ADMIN_EMAILS=you@example.com deploy/setup.sh
```

`LINEAR_WORKSPACE` is the part after `linear.app/` in your workspace's URL. Only members of that workspace can sign in; Linear guest accounts cannot. `ADMIN_EMAILS` (required) become tldraw office admins: they own every board, and only they can change the Linear connection.

The script installs Node.js 22 and Caddy, the pinned tldraw office build, the bridge, systemd services, and a nightly backup. It ends by checking that each part is running. Run it again to upgrade; data and settings are kept.

## 5. Connect Linear

1. Open `https://office.example.com/linear`, and sign in with Linear.
2. Click **Connect Linear**, and approve the app.

Health shows "OK" within a minute.

## 6. Alerts

1. Create an HTTP monitor (UptimeRobot, Better Stack, or similar) for `https://office.example.com/linear/health`, every 5 minutes. It returns 200 when healthy and 503 otherwise.
2. Send alerts by email to the people responsible for the server.

## 7. People

People open `https://office.example.com` in a browser, or in the desktop app choose **Join server** and enter the same address. They sign in with Linear. In tldraw office they appear under their Linear username, as on their Linear comments; signing in sets the browser's display name to it.

## 8. Agents (MCP)

Nothing to set up: `https://office.example.com/mcp` works once the server is installed. `/linear` shows each person the command to connect Claude Code. Sign-in codes are sent only to the person's own machine, an app's private URL scheme, or the exact addresses in `MCP_REDIRECT_URIS` in `/etc/tldraw-office.env` (default `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`, for Claude's web and desktop connectors).

## Locations on the server

| What | Where |
|---|---|
| Code, pinned tldraw office build | `/opt/tldraw-linear-bridge` |
| Headless Chromium for board exports | `/opt/tldraw-browsers` |
| Settings and secrets | `/etc/tldraw-office.env` (readable by root and the `tldraw` group) |
| tldraw office data | `/var/lib/tldraw-office` |
| Bridge data (includes Linear credentials) | `/var/lib/tldraw-linear-bridge` |
| Nightly backups, 14 kept | `/var/backups/tldraw` |
| Services | `tldraw-office` (user `tldraw`), `tldraw-linear-bridge` (user `tldraw-bridge`), `caddy`, `tldraw-backup.timer` |
| Logs | `journalctl -u tldraw-office`, `journalctl -u tldraw-linear-bridge` |

Operating it, and what to do when syncing stops: [runbook.md](runbook.md).
