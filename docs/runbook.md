# Runbook: tldraw office ↔ Linear bridge

## How you'll know something's wrong

- **An alert email.** An uptime monitor checks `<server>/linear/health` every few minutes. The check fails when the bridge is down, can't reach Linear or tldraw office, can't open a linked board, or has any comment waiting more than 10 minutes. Setup is in [Alerts](#alerts).
- **The `/linear` page.** A green "Syncing normally" bar shows when the last comment went each way. A red bar lists what's wrong in plain words.
- **A failed daily check on GitHub.** Every day, CI re-tests the bridge against Linear's current API and checks for a newer tldraw office. GitHub emails the repo owner if either fails.

Nothing is lost while it's broken. Every comment waits in the bridge's outbox and goes through once the problem is fixed.

## Syncing stopped: what to do

Open `<server>/linear` first. The red bar says which case you're in.

| The page says | Do this |
|---|---|
| The page doesn't load, or says "The Linear bridge isn't running" | Restart it: `sudo systemctl restart tldraw-linear-bridge` (locally: `npm start`). It catches up on its own. If it keeps stopping, run `journalctl -u tldraw-linear-bridge -n 200` and send the output to whoever maintains it. |
| "Linear rejected the key" | The key was revoked or expired, or its owner left. Click **Disconnect**, then connect again with a new key. Waiting comments go through afterwards. |
| "Can't check Linear …" | Linear is down or unreachable. Check [linearstatus.com](https://linearstatus.com). Nothing to do; it resumes on its own. |
| "Can't reach tldraw office" | tldraw office is down: `sudo systemctl status office-server`, and restart it if needed. |
| "Can't connect to board …" | Usually a tldraw office update changed something. See [Upgrading tldraw office](#upgrading-tldraw-office). If tldraw office wasn't updated, restart the bridge. |
| "A comment has been waiting …" | The **Waiting to sync** list shows each comment and why it's waiting. Click **Retry now**. If the same error keeps coming back, send it to the maintainer. |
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

Back up these nightly, together:
- tldraw office's data folder;
- `bridge-data/bridge.sqlite`, which holds the Linear key, so keep backups private.

Restoring the bridge database from an older backup is safe: anything newer is treated as not yet synced and checked again. Comments that already reached the other side are recognised by their ids and not posted twice.
