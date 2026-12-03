# Deploying

One server runs tldraw office, the bridge, and Caddy (HTTPS). People sign in with Linear. The examples use `office.example.com` and the Linear workspace `example`. Substitute your own.

## 1. Server

A server running **Ubuntu 24.04 LTS** with 2 GB of memory and a fixed public IP address. Its firewall allows TCP 22, 80 and 443 only. Turn on your provider's automatic snapshots if it has them.

For example, on Amazon Lightsail:
1. Create a Linux/Unix instance on the 2 GB plan, in the region closest to the team.
2. **Networking → Attach static IP.**
3. **Networking → IPv4 firewall:** allow TCP 22, 80 and 443 only.
4. **Snapshots → Enable automatic snapshots.**

## 2. DNS

Create an `A` record for `office.example.com` pointing to the static IP. Check it with `dig +short office.example.com`.

## 3. Linear application

Create it at <https://linear.app/settings/api/applications/new>. This may require a Linear workspace admin.

| Field | Value |
|---|---|
| Name | `tldraw office`. Linear shows app posts as "<i>author</i> (via tldraw office)". |
| Callback URLs | `https://office.example.com/login/callback` and `https://office.example.com/linear/oauth/callback` |
| Webhooks | Enabled. URL `https://office.example.com/linear/webhook`. Events: **Comments**, **Emoji reactions**, **Issues**, **Issue attachments**, and **OAuth authorization events**. |

With the Comments event, replies made in Linear reach the board within seconds (otherwise within 20 seconds). With Emoji reactions, reactions do too (otherwise within 2 minutes). With Issues and Issue attachments, a pasted board link takes effect within seconds (otherwise within a minute). OAuth authorization events report the app being uninstalled.

Record the **client ID**, **client secret**, and **webhook signing secret**.

The first callback URL is for signing in to tldraw office. The second is for connecting the bridge.

Scopes:
- The bridge requests `read`, `comments:create` and `issues:create`.
- Sign-in requests `read` and `write`. The bridge then posts each person's comments and reactions from their own Linear account.

Linear has no narrower scope for reactions. A `write` token can change anything the person can change in Linear. The bridge stores each person's Linear tokens in its database, in `/var/lib/tldraw-linear-bridge`. Only the bridge's system user can read that folder. tldraw office doesn't keep the tokens.

## 4. tldraw license key

A tldraw office server needs a license key. Without one it's read-only: people can open and export boards, but no one can edit them, and comments from Linear can't reach boards. [Request a free 90-day key](https://office.tldraw.com/license). For a longer one, contact sales@tldraw.com.

## 5. Install

Copy the committed code to the server, then run the setup script. Don't copy your working folder, which can contain local data and keys. From your clone of this repository:

```sh
git archive --format=tar.gz -o ../tldraw-linear-sync.tar.gz HEAD
cd ..
scp tldraw-linear-sync.tar.gz ubuntu@office.example.com:
ssh ubuntu@office.example.com
mkdir -p tldraw-linear-sync && tar -xzf tldraw-linear-sync.tar.gz -C tldraw-linear-sync && cd tldraw-linear-sync
# The leading space keeps the command, with its secrets, out of the shell history.
 sudo DOMAIN=office.example.com LINEAR_WORKSPACE=example \
     LINEAR_CLIENT_ID=… LINEAR_CLIENT_SECRET=… LINEAR_WEBHOOK_SECRET=… \
     ADMIN_EMAILS=you@example.com LICENSE_KEY=… deploy/setup.sh
```

`LINEAR_WORKSPACE` is the part after `linear.app/` in your workspace's URL. Only members of that workspace can sign in. Linear guest accounts can't.

`ADMIN_EMAILS` is required. These people become tldraw office admins. They own every board, and only they can change the Linear connection.

`LICENSE_KEY` is saved in tldraw office's data folder, so later runs don't need it. To replace the key, run the script again with the new one, or add it in the app: on the server's home screen, open the ⋮ menu next to the workspace name and choose **License key…**. tldraw office refuses a key that has expired or ends sooner than the current one.

The script installs Node.js 22 and Caddy, the pinned tldraw office build, the bridge, systemd services, and a nightly backup. It ends by checking that each part is running. Run it again to upgrade. It keeps data and settings.

## 6. Connect Linear

1. Open `https://office.example.com/linear`, and sign in with Linear.
2. Click **Connect Linear**, and approve the app.

Health shows "OK" within a minute.

## 7. Alerts

1. Create an HTTP monitor (UptimeRobot, Better Stack, or similar) for `https://office.example.com/linear/health`, every 5 minutes. It returns 200 when healthy and 503 otherwise.
2. Send alerts by email to the people responsible for the server.

## 8. People

People open `https://office.example.com` in a browser. In the desktop app, they choose **Join server** and enter the same address. They sign in with Linear.

In tldraw office, people appear under their Linear username, as on their Linear comments. Signing in sets the browser's display name to it.

## 9. Agents (MCP)

Nothing to set up. `https://office.example.com/mcp` works once the server is installed. `/linear` shows each person the command to connect Claude Code.

Sign-in codes go only to these places:
- the person's own machine
- an app's private URL scheme
- the exact addresses in `MCP_REDIRECT_URIS` in `/etc/tldraw-office.env`

The default for `MCP_REDIRECT_URIS` is Claude's callback for its web and desktop connectors: `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`.

## Locations on the server

| What | Where |
|---|---|
| Code, pinned tldraw office build | `/opt/tldraw-linear-bridge` |
| Headless Chromium for board exports | `/opt/tldraw-browsers` |
| Settings and secrets | `/etc/tldraw-office.env`. Readable by root and the `tldraw` group. |
| tldraw office data | `/var/lib/tldraw-office` |
| Bridge data (includes Linear credentials) | `/var/lib/tldraw-linear-bridge` |
| Nightly backups, 14 kept | `/var/backups/tldraw` |
| Services | `tldraw-office` (user `tldraw`), `tldraw-linear-bridge` (user `tldraw-bridge`), `caddy`, `tldraw-backup.timer` |
| Logs | `journalctl -u tldraw-office`, `journalctl -u tldraw-linear-bridge` |

Operating it, and what to do when syncing stops: [runbook.md](runbook.md).
