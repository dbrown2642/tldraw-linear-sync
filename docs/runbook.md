# Runbook

Operating tldraw office and the Linear bridge. Installation: [deploy.md](deploy.md).

## Detecting problems

- **Uptime monitor.** It checks `https://<server>/linear/health`. That returns 503 when any of the following holds:
  - Linear isn't connected.
  - Linear rejected the credentials: revoked, expired, or the app was uninstalled.
  - In the last hour, polling found comments the webhook didn't deliver.
  - Checking Linear or reaching tldraw office has failed for 3 minutes.
  - A linked board has been disconnected for 2 minutes.
  - A comment has waited more than 10 minutes.
  - A comment moved to Failed in the last 24 hours.
- **`/linear` status page.** "Health" shows "OK", or the problems in detail. It also shows the time of the last delivery in each direction. Every signed-in person sees the workspace connection, their own Linear authorization, their connected agents, and the sync rules. Admins also see linked boards, each person's granted scopes, waiting and failed comments, settings, and activity.
- **GitHub checks.**
  - On every push, and daily, CI runs the tests and validates the Linear queries against Linear's current schema. If the repository variable `WATCH_TLDRAW_RELEASES` is `true`, the daily run also fails when a newer tldraw office release is out.
  - GitHub emails the repository owner when a run fails.
  - GitHub disables scheduled runs after 60 days without commits, and emails a warning first.
- **Self-restart.** The bridge exits after an unexpected error, or when a job has run for 5 minutes. systemd restarts it within 2 seconds.

Comments that cannot be delivered wait in the bridge's outbox and are retried, with delays up to 10 minutes. A comment that still fails after 24 hours moves to **Failed** on the status page and stays there until someone clicks **Retry**. Restarts and downtime don't lose or duplicate comments. Each comment's ID on the other side is derived from the comment itself.

## When syncing stops

| Status on `/linear` | Action |
|---|---|
| Page shows "Linear sync is unavailable: the bridge process is not running." | `sudo systemctl status tldraw-linear-bridge`. If it isn't restarting, run `journalctl -u tldraw-linear-bridge -n 200` and open an issue in this project's GitHub repository with the relevant part. Remove names and comment text first. |
| "Linear rejected the credentials" | Click **Disconnect**, then **Connect Linear**. This happens when the app is uninstalled or its access revoked, or after restoring an older backup. It also happens after 30 days without a token refresh, for example while the server was off. |
| "Checking Linear … has failed" | Linear is unreachable from the server. Check <https://linearstatus.com> and the server's network. Syncing resumes on its own. |
| "Polling found Linear comments that the webhook did not deliver" | In the Linear app's settings, check that the webhook URL is `https://<server>/linear/webhook`, the Comments event is selected, and the signing secret matches `LINEAR_WEBHOOK_SECRET` in `/etc/tldraw-office.env`. |
| "Reaching tldraw office has failed" | Run `sudo systemctl status tldraw-office`, then `sudo systemctl restart tldraw-office`. |
| "Not connected to board …" | If you upgraded tldraw office recently, roll back. See [Upgrading tldraw office](#upgrading-tldraw-office). Otherwise restart the bridge. |
| "The oldest waiting comment has waited …" | The **Waiting** table lists each comment and its last error. Click **Retry now**. If the error persists, open an issue with the error message. |
| "… moved to Failed" | The **Failed** table lists the errors. Resolve the cause, such as a deleted issue or revoked access. Then click **Retry failed and waiting comments**. |
| Someone's comments appear as "<name> (via tldraw office)", or their board reactions don't reach Linear | **People** on `/linear` lists each person's granted scopes. Comments need `write` or `comments:create`. Reactions need `write`. The person signs out, signs in again, and approves. The Activity log notes when Linear refused someone's permission. |
| Health OK, but a comment did not sync | Check **Linked boards**. Only linked boards sync, and resolved threads are not copied when a board is first linked. If the board is linked, report the board link and the time of the comment. |

## Shipping a fix

1. The fix lands in the repository with a test that reproduces the problem, and CI passes.
2. Copy the committed code to the server (`git archive`, as in [deploy.md](deploy.md#5-install)), then run `sudo deploy/setup.sh` from it. Saved settings are reused.
3. Check that `/linear` shows Health "OK".

To roll back, run `setup.sh` from the previous version.

## Upgrading tldraw office

The bridge depends on undocumented parts of tldraw office: its live-sync protocol, comment records, and sign-in module. So `office-server.lock.json` pins the version, and nothing updates it automatically.

1. Set `version`, `url` and `sha256` in `office-server.lock.json` to the new release. The URL has the form `…/releases/download/server-v<version>/office-server.js`, and the checksum is in the release's `office-server.js.sha256`.
2. Push. CI runs every test against the new build.
3. If CI passes, deploy (see [Shipping a fix](#shipping-a-fix)). If not, keep the old version until the bridge is fixed.

From 1.26.0 on, tldraw office is read-only without a license key. `deploy/setup.sh` prints the key's status, and a warning when the server has none. Check the key's last day with `sudo -u tldraw node /opt/tldraw-linear-bridge/vendor/office-server.js license status /var/lib/tldraw-office`. The app shows a notice 30 days before it runs out.

Upgrade the desktop app at around the same time. tldraw notes that the app can't open files that use features its version doesn't have.

## Backups

`tldraw-backup.timer` runs `deploy/backup.sh` daily at 04:00 server time. The script:
- stops both services, for a few seconds of downtime
- archives `/var/lib/tldraw-office` and `/var/lib/tldraw-linear-bridge` to `/var/backups/tldraw/tldraw-<date>.tgz`
- starts the services again
- keeps 14 archives

Archives contain Linear credentials, so the folder is readable by root only. Server snapshots from your hosting provider, if enabled, back up the whole server separately.

To restore:
1. `sudo systemctl stop tldraw-linear-bridge tldraw-office`
2. `sudo tar -C /var/lib -xzf /var/backups/tldraw/tldraw-<date>.tgz`
3. `sudo systemctl start tldraw-office tldraw-linear-bridge`
4. If `/linear` shows "Linear rejected the credentials", click **Disconnect** and **Connect Linear**. Linear replaces the refresh token on every refresh, about once a day. A backup older than a day usually holds a replaced token.

Board edits made after the backup are lost. Comments made after the backup are synced again without duplicates.

## Agents (MCP)

- **An agent can't connect.** The consent page names the reason. "This app can't be connected" means the client wants the sign-in sent to a web address not in `MCP_REDIRECT_URIS`. The page names the address. Add it to the comma-separated `MCP_REDIRECT_URIS` in `/etc/tldraw-office.env`, then run `sudo deploy/setup.sh` again. Errors appear in the bridge log as `Agent request … failed`.
- **Cut off an agent.** The person clicks **Disconnect** under Agents on `/linear`. That deletes its grant and every token from it at once. Reusing an old refresh token also ends the whole connection automatically.
- **`export_board` fails with "the browser didn't start".** Run `deploy/setup.sh` again. It installs Chromium into `/opt/tldraw-browsers`.
- **The sign-in server's data.** Registered clients, grants and tokens live in the bridge database's `oauth` table, and the backup includes them. The signing keys are the `mcp_oauth_keys` setting. Deleting it signs every agent out.

## Known limitations

- tldraw office doesn't verify who wrote a comment. A signed-in person can post from a colleague's Linear account by copying the colleague's device ID. See [Limitations](../README.md#limitations).
- An invite-only board links only through a link pasted by someone who can open it. Linear doesn't report who edits a description, so for these boards a link in a description doesn't count. Paste it in a comment or the issue's links, or put the issue identifier in the board name.
- Removing a board's link from an issue does not unlink the board. Paste the link into another issue, or put an issue identifier in the board name.
- A board copied with its record IDs intact counts as the original. Exporting and importing a board does this.
- After a restore, a link in an issue description counts as pasted at restore time. It can then take precedence over a link pasted in a comment more recently.
- Linear allows 2,500 requests per hour per person for API keys, and 5,000 for an app. Without the webhook, the bridge uses about 280 per hour. It checks comments every 20 seconds, board links every minute, reactions every 2 minutes, and people every 10 minutes. With the webhook, it uses about 100 per hour. Each new comment on a synced issue adds one request, and so does each delivery that contains a board link.
- When fewer than a quarter of Linear's requests remain, the board-link and people checks pause. Comment checks and sending continue.
- `read_board` and `comment` load the whole board over live sync for each call. On very large boards that takes a few seconds.
- `export_board` loads tldraw office's web app in a headless browser. It uses about 300 MB while it runs, and runs one at a time. `read_board` does the same to measure shapes, once per change to the board.
- An agent's comment shows as "<agent> (<person>'s agent)" when the bridge knows one of the person's browsers, else "<agent> for <person> (agent)". In Linear it is posted by the app under that name.
- From board to Linear, comments keep paragraphs, line breaks, lists, bold, italic, code, links and mentions. From Linear to board, they keep paragraphs, line breaks and mentions. Other formatting becomes plain text.
