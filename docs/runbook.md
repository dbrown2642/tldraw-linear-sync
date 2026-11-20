# Runbook: tldraw office ↔ Linear bridge

## How you'll know something's wrong

- **An alert email.** An uptime monitor checks `<server>/linear/health` every few minutes. The check fails when the bridge is down, can't reach Linear or tldraw office, can't open a linked board, or has any comment waiting more than 10 minutes. Setup is in [Alerts](#alerts).
- **The `/linear` page.** A green "Syncing normally" bar shows when the last comment went each way. A red bar lists what's wrong in plain words.
- **A failed daily check on GitHub.** Every day, CI re-tests the bridge against Linear's current API and checks for a newer tldraw office. GitHub emails the repo owner if either fails. GitHub turns scheduled checks off after 60 days without commits; it emails a warning first, and one click turns them back on.
- **The bridge restarts itself** when something unexpected happens or a job is stuck for 5 minutes. It picks up where it left off.

While it's broken, comments wait in the bridge's outbox and go through once the problem is fixed. If a comment still can't sync after a day of retrying, the bridge sets it aside under **Couldn't sync** on the settings page, with the error and a **Retry** button. That way one hopeless comment doesn't keep the alert red forever. What never syncs by design is listed in the README.

## Syncing stopped: what to do

Open `<server>/linear` first. The red bar says which case you're in.

| The page says | Do this |
|---|---|
| The page doesn't load, or says "The Linear bridge isn't running" | It normally restarts itself within seconds (systemd unit: `deploy/tldraw-linear-bridge.service`). If it doesn't: `sudo systemctl restart tldraw-linear-bridge` (locally: `npm start`). It catches up on its own. If it keeps stopping, run `journalctl -u tldraw-linear-bridge -n 200` and send the output to whoever maintains it. |
| "Linear rejected the key" | The key was revoked or expired, or its owner left. Click **Disconnect**, then connect again with a new key. Waiting comments go through afterwards. |
| "Can't check Linear …" | Linear is down or unreachable. Check [linearstatus.com](https://linearstatus.com). Nothing to do; it resumes on its own. |
| "Can't reach tldraw office" | tldraw office is down: `sudo systemctl status office-server`, and restart it if needed. |
| "Can't connect to board …" | Usually a tldraw office update changed something. See [Upgrading tldraw office](#upgrading-tldraw-office). If tldraw office wasn't updated, restart the bridge. |
| "A comment has been waiting …" | The **Waiting to sync** list shows each comment and why it's waiting. Click **Retry now**. If the same error keeps coming back, send it to the maintainer. |
| "… couldn't sync after a day of retrying" | Listed under **Couldn't sync** with the error. Fix the cause (often a deleted ticket, or a revoked key), then click **Retry these**. |
| All green, but a comment still didn't sync | Check that the board is linked: it should be listed under **Linked boards**. Threads only sync on linked boards, and a resolved thread doesn't come over. If it's linked and still missing, it's a bug: send the board link and roughly when the comment was made. |

## Alerts

Set up once, after the server is live:

1. Create a free monitor (UptimeRobot, Better Stack, or similar) of type **HTTP**, pointed at `https://<server>/linear/health`. Check every 5 minutes, and alert when the status isn't 200.
2. Send alerts to the people who should hear about it, by email. Don't send them to Linear: an alert that Linear is broken can't reach anyone through Linear.

The health URL is public, so it shows no board names, ticket names, or people.

## Shipping a fix

1. The fix goes into the GitHub repo with a test that reproduces the bug. CI runs every check.
2. On the server: `cd /opt/tldraw-linear-bridge && git pull && npm ci && sudo systemctl restart tldraw-linear-bridge`.
3. Open `/linear` and confirm the bar is green.

Restarts are safe: comments made in the meantime are picked up when the bridge starts again. To undo a bad release, run `git checkout <previous commit>` and restart.

## Upgrading tldraw office

The bridge relies on parts of tldraw office that aren't documented, so updates are pinned (`office-server.lock.json`) and never automatic. When the daily check says a new version is out:

1. Change `version`, `url` and `sha256` in `office-server.lock.json` to the new release. Each release has a `server-vX` tag, and its checksum is in `office-server.js.sha256`.
2. Run the end-to-end test against it: `rm vendor/office-server.js && npm run fetch-office && npm run start:mock`, then `npm run test:e2e` in another terminal.
3. If everything passes, deploy the new tldraw office and the lock file together. If something fails, stay on the old version and fix the bridge first. `docs/findings.md` describes what the bridge depends on.

## Backups

Back up nightly, together:
- tldraw office's data folder;
- the bridge's database. Copy it with SQLite's backup command, not `cp`, because recent changes can still be in its `-wal` file: `sqlite3 bridge-data/bridge.sqlite ".backup '/backups/bridge-$(date +%F).sqlite'"`. It holds the Linear key, so keep backups private.

**Restoring the bridge's database** from an older backup (or losing it entirely) is safe for comments made after 2026-11-20. Since then, each comment's id on the other side is derived from the comment itself, so re-syncing finds the copies that already exist rather than posting new ones. Tests cover this in both directions. Comments synced before that date used random ids and could be posted again after a restore.

## Known limits

- Removing a board's link from a ticket doesn't unlink the board. Paste it into another ticket, or put a ticket ID in the board's name.
- If a board is copied with its record ids intact (e.g. exported and imported again), the bridge treats the copy's comments as the original's.
- After the bridge's database is restored, a link in a ticket *description* counts as just seen, so it can win over a newer link pasted in a comment. Re-paste the link where you want it.
- Linear's limit is 2,500 requests an hour per person, shared with the person's other tools. The bridge uses about 10% of it and slows down on its own if the quota runs low. A Linear app connection (production) gets its own, separate quota.
