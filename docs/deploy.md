# Deploying

One server runs tldraw office, the bridge, and Caddy (HTTPS). People sign in with Linear. The examples use `office.example.com` and Linear workspace `example`; substitute your own.

## 1. Server

Amazon Lightsail, Linux/Unix, **Ubuntu 24.04 LTS**, 2 GB plan.

1. Create the instance in the region closest to the team.
2. **Networking → Attach static IP.**
3. **Networking → IPv4 firewall:** allow TCP 22, 80 and 443. Remove other rules.
4. **Snapshots → Enable automatic snapshots.**

## 2. DNS

Create an `A` record for `office.example.com` pointing to the static IP. Check it with `dig +short office.example.com`.

## 3. Linear application

Create it at <https://linear.app/settings/api/applications/new>. This may require a Linear workspace admin.

| Field | Value |
|---|---|
| Name | `tldraw office` (shown in Linear as "<i>author</i> (via tldraw office)") |
| Callback URLs | `https://office.example.com/login/callback` and `https://office.example.com/linear/oauth/callback` |
| Webhooks | Enabled. URL `https://office.example.com/linear/webhook`. Events: **Comments**, **Issues**, **Issue attachments**, and **OAuth authorization events**. |

Comments brings replies made in Linear to the board within seconds. Issues and Issue attachments let a pasted board link take effect within seconds; without them it takes up to a minute. OAuth authorization events report the app being uninstalled.

Record the **client ID**, **client secret**, and **webhook signing secret**.

The first callback URL is for signing in to tldraw office. The second is for connecting the bridge. The bridge requests the scopes `read`, `comments:create` and `issues:create`. Sign-in requests `read` only.

## 4. Install

Copy the repository to the server and run the setup script:

```sh
scp -r tldraw-linear-sync ubuntu@office.example.com:
ssh ubuntu@office.example.com
cd tldraw-linear-sync
sudo DOMAIN=office.example.com LINEAR_WORKSPACE=example \
     LINEAR_CLIENT_ID=… LINEAR_CLIENT_SECRET=… LINEAR_WEBHOOK_SECRET=… \
     ADMIN_EMAILS=you@example.com deploy/setup.sh
```

`LINEAR_WORKSPACE` is the part after `linear.app/` in your workspace's URL. Only members of that workspace can sign in; Linear guest accounts cannot. `ADMIN_EMAILS` (required) become tldraw office admins: they own every board, and only they can change the Linear connection.

The script installs Node.js 22 and Caddy, the pinned tldraw office build, the bridge, systemd services, and a nightly backup. It ends by checking that each part is running. Run it again to upgrade; data and settings are kept.

## 5. Connect Linear

1. Open `https://office.example.com/linear`, and sign in with Linear.
2. Click **Connect Linear**, and approve the app.

The status shows "Healthy" within a minute.

## 6. Alerts

1. Create an HTTP monitor (UptimeRobot, Better Stack, or similar) for `https://office.example.com/linear/health`, every 5 minutes. It returns 200 when healthy and 503 otherwise.
2. Send alerts by email to the people responsible for the server.

## 7. People

People open `https://office.example.com` in a browser, or in the desktop app choose **Join server** and enter the same address. They sign in with Linear.

## Locations on the server

| What | Where |
|---|---|
| Code, pinned tldraw office build | `/opt/tldraw-linear-bridge` |
| Settings and secrets | `/etc/tldraw-office.env` (readable by root and the `tldraw` group) |
| tldraw office data | `/var/lib/tldraw-office` |
| Bridge data (includes Linear credentials) | `/var/lib/tldraw-linear-bridge` |
| Nightly backups, 14 kept | `/var/backups/tldraw` |
| Services | `tldraw-office` (user `tldraw`), `tldraw-linear-bridge` (user `tldraw-bridge`), `caddy`, `tldraw-backup.timer` |
| Logs | `journalctl -u tldraw-office`, `journalctl -u tldraw-linear-bridge` |

Operating it, and what to do when syncing stops: [runbook.md](runbook.md).
