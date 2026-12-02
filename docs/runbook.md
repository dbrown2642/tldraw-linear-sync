# Runbook

Operating tldraw office and the Linear bridge. Installation: [deploy.md](deploy.md).

## Detecting problems

- **Uptime monitor.** It checks `https://<server>/linear/health`, which returns 503 when any of the following holds:
  - Linear is not connected;
  - Linear rejected the credentials (revoked, expired, app uninstalled);
  - polling found comments the webhook did not deliver (in the last hour);
  - checking Linear or reaching tldraw office has failed for 3 minutes;
  - a linked board has been disconnected for 2 minutes;
  - a comment has waited more than 10 minutes;
  - a comment moved to Failed in the last 24 hours.
- **`/linear` status page.** "Health" shows "OK", or the problems in detail. It also shows the time of the last delivery in each direction.
- **GitHub checks.**
  - On every push, and daily, CI runs the tests, validates the Linear queries against Linear's current schema, and reports a newer tldraw office release.
  - GitHub emails the repository owner when a run fails.
  - GitHub disables scheduled runs after 60 days without commits, and emails a warning first.
- **Self-restart.** The bridge exits after an unexpected error, or when a job has run for 5 minutes. systemd restarts it within 2 seconds.

Comments that cannot be delivered wait in the bridge's outbox and are retried, with delays up to 10 minutes. A comment that still fails after 24 hours moves to **Failed** on the status page and stays there until someone clicks **Retry**. Restarts and downtime don't lose or duplicate comments: each comment's id on the other side is derived from the comment itself.

## When syncing stops

| Status on `/linear` | Action |
|---|---|
| Page shows "Linear sync is unavailable: the bridge process is not running." | `sudo systemctl status tldraw-linear-bridge`. If it isn't restarting, run `journalctl -u tldraw-linear-bridge -n 200` and send the output to the maintainer. |
| "Linear rejected the credentials" | Click **Disconnect**, then **Connect Linear**. Happens when the app is uninstalled or its access revoked, after more than 30 days without a token refresh (e.g. the server was off), or after restoring an older backup. |
| "Checking Linear … has failed" | Linear is unreachable from the server. Check <https://linearstatus.com> and the server's network. Syncing resumes on its own. |
| "Polling found Linear comments that the webhook did not deliver" | In the Linear app's settings, check that the webhook URL is `https://<server>/linear/webhook`, the Comments event is selected, and the signing secret matches `LINEAR_WEBHOOK_SECRET` in `/etc/tldraw-office.env`. |
| "Reaching tldraw office has failed" | `sudo systemctl status tldraw-office`; `sudo systemctl restart tldraw-office`. |
| "Not connected to board …" | If tldraw office was just upgraded, roll back (see [Upgrading tldraw office](#upgrading-tldraw-office)). Otherwise restart the bridge. |
| "The oldest waiting comment has waited …" | The **Waiting** table lists each comment and its last error. Click **Retry now**. If the error persists, send it to the maintainer. |
| "… moved to Failed" | The **Failed** table lists the errors. Resolve the cause (e.g. a deleted issue, revoked access), then click **Retry failed and waiting comments**. |
| Someone's comments appear as "<name> (via tldraw office)", or their board reactions don't reach Linear | **People** on `/linear` lists each person's granted scopes; comments need `write` or `comments:create`, reactions `write`. They sign out and sign in again, and approve. The Activity log notes when Linear refused someone's permission. |
| Health OK, but a comment did not sync | Check **Linked boards**. Only linked boards sync, and resolved threads are not copied when a board is first linked. If the board is linked, report the board link and the time of the comment. |

## Shipping a fix

1. The fix lands in the repository with a test that reproduces the problem, and CI passes.
2. Copy the committed code to the server (`git archive`, as in [deploy.md](deploy.md#4-install)), then run `sudo deploy/setup.sh` from it. Saved settings are reused.
3. Check that `/linear` shows Health "OK".

To roll back, run `setup.sh` from the previous version.

## Upgrading tldraw office

The bridge depends on undocumented parts of tldraw office (see [findings.md](findings.md)), so the version is pinned in `office-server.lock.json` and never updated automatically.

1. Set `version`, `url` and `sha256` in `office-server.lock.json` to the new release. The URL has the form `…/releases/download/server-v<version>/office-server.js`, and the checksum is in the release's `office-server.js.sha256`.
2. Push. CI runs every test against the new build.
3. If CI passes, deploy (see [Shipping a fix](#shipping-a-fix)). If not, keep the old version until the bridge is fixed.

Upgrade the desktop app at around the same time. tldraw notes that the app can't open files that use features its version doesn't have.

## Backups

`tldraw-backup.timer` runs `deploy/backup.sh` daily at 04:00 server time. The script:
- stops both services, archives `/var/lib/tldraw-office` and `/var/lib/tldraw-linear-bridge` to `/var/backups/tldraw/tldraw-<date>.tgz`, and starts the services again (a few seconds of downtime);
- keeps 14 archives.

Archives contain Linear credentials, so the folder is readable by root only. Lightsail's automatic snapshots back up the whole server separately.

To restore:
1. `sudo systemctl stop tldraw-linear-bridge tldraw-office`
2. `sudo tar -C /var/lib -xzf /var/backups/tldraw/tldraw-<date>.tgz`
3. `sudo systemctl start tldraw-office tldraw-linear-bridge`
4. If `/linear` shows "Linear rejected the credentials", click **Disconnect** and **Connect Linear**. Linear replaces the refresh token on every refresh (about daily), so the one in a backup older than a day has usually been replaced.

Board edits made after the backup are lost. Comments made after the backup are synced again without duplicates, as long as they were made after 2026-11-20; comments synced before that date used random ids, so they can be posted again.

## Agents (MCP)

- **An agent can't connect.** The consent page names the reason. "This app can't be connected" means the client wants the sign-in sent to a web address not in `MCP_REDIRECT_URIS`; the page names the address. Add it there and re-run `deploy/setup.sh`. Errors appear in the bridge log as `Agent request … failed`.
- **Cut off an agent.** The person clicks **Disconnect** under Agents on `/linear`. That deletes its grant and every token from it at once. Reusing an old refresh token also ends the whole connection automatically.
- **`export_board` fails with "the browser didn't start".** Re-run `deploy/setup.sh`; it installs Chromium into `/opt/tldraw-browsers`.
- **The sign-in server's data** (registered clients, grants, tokens) is in the bridge database's `oauth` table and is backed up with it. Its signing keys are the `mcp_oauth_keys` setting; deleting it signs every agent out.

## Known limitations

- tldraw office does not verify who wrote a comment: the browser sets the author (a device id). The page shown after signing in reports the browser's device id to the bridge and sets the browser's display name to the person's Linear username. The desktop app keeps its own preferences, so for it the bridge matches the device to a sign-in by timing (when exactly one signed-in person connects to the board just before the device appears). A signed-in person who deliberately copies a colleague's device id can make a board comment appear as theirs, on the board and, if the colleague allowed posting as themselves, from the colleague's own Linear account.
- Removing a board's link from an issue does not unlink the board. Paste the link into another issue, or put an issue identifier in the board name.
- A board copied with its record ids intact (for example exported and imported again) is treated as the original.
- After a restore, a link in an issue description counts as pasted at restore time, so it can take precedence over a link pasted in a comment more recently.
- Linear allows 2,500 requests per hour per person for API keys, and 5,000 for an app. The bridge uses about 250 per hour (comments every 20 s, board links every minute, people every 10 minutes). With the webhook configured, it uses about 100 per hour, plus one request per new comment on a synced issue and one per delivery that contains a board link. When fewer than a quarter remain, the board-link and people checks pause; comment checks and sending continue.
- `read_board` and `comment` load the whole board over live sync for each call; on very large boards that takes a few seconds. `export_board` loads tldraw office's web app in a headless browser (about 300 MB while it runs, one export at a time).
- An agent's comment shows as "<agent> (<person>'s agent)" when the bridge knows one of the person's browsers, else "<agent> for <person> (agent)". In Linear it is posted by the app under that name.
- Rich text is converted between tldraw and Markdown for paragraphs, line breaks, lists, bold, italic, code, links and mentions. Other formatting is sent as plain text.
