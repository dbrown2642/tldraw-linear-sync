# tldraw office ↔ Linear comments

Comments on tldraw office boards show up on Linear tickets, so people get Linear's notifications. Replies in Linear come back to the board.

## Using it

1. **Connect Linear, once per server.** Open `<your tldraw office address>/linear`, e.g. http://localhost:3333/linear. Paste a Linear personal API key and click Connect. Whoever connects can disconnect later.
2. **Link a board** by pasting its link (Share → Copy link) into the Linear ticket: the description, a comment, or the ticket's links. The ticket gets a card for the board, and the board's open threads come over. A ticket ID in the board's name (`ENG-123 Ingestion flow`) also works. Invite-only boards can only be linked by someone who can open them.
3. **Comment as usual.**
   - **Board → Linear:**
     - Each new thread on a linked board becomes a comment on the ticket, under the author's name, with a link back to the spot on the board.
     - Replies nest under it.
     - @mentions of people with a Linear account become real Linear mentions.
     - The board's owner is cc'd when someone else starts a thread.
   - **Linear → board:**
     - Replies in Linear land in the board thread.
     - A new top-level comment on the ticket becomes a new thread, pinned just above-left of the board's content.

What doesn't sync, by design:
- boards that aren't linked;
- resolved threads (when a board is first linked);
- older Linear comments: comments made on the ticket before the board was linked stay in Linear;
- edits, deletes, reactions, resolving threads and attachments.

The `/linear` page shows whether syncing is healthy, when the last comment went each way, linked boards, anything waiting to sync, and recent activity. Waiting comments retry on their own and are never dropped. `/linear/health` is for an uptime monitor. When something breaks, see [docs/runbook.md](docs/runbook.md).

## Running it (local)

Needs Node 22.13+ (`mise install`).

```sh
npm install
npm run fetch-office # the pinned tldraw office build (office-server.lock.json), checksum-verified
npm start            # tldraw office on :3333 + the bridge; open http://localhost:3333/linear
npm run start:mock   # same, but against a fake Linear (dev/mock-linear.mjs, key: lin_api_mock)
npm run check        # type check + unit, fault and scenario tests (no servers needed)
npm run test:e2e     # end-to-end test; needs `npm run start:mock` running
```

CI (`.github/workflows/ci.yml`) runs all of it on every push and once a day. The daily run also re-checks the Linear queries against Linear's current schema, and flags a new tldraw office release.

The dev sign-in page lets you sign in as yourself (name + work email) or as a test person. Use your work email so Linear can match you.

## How it fits together

- **`src/bridge-hooks.mjs`** goes into tldraw office's sign-in module (`auth.mjs`). It does three things:
  - signs the bridge in, for local requests carrying `BRIDGE_SECRET`;
  - records who opens each live connection, so the bridge can tell who wrote a comment (tldraw stamps comments with a per-device id);
  - serves `/linear` behind tldraw office's own sign-in.
- **`src/main.mjs`** is the bridge. It keeps a live-sync connection to each linked board using our own client (`src/sync-client.mjs`, no tldraw-licensed code), polls Linear every 10 s, and keeps its state in `bridge-data/bridge.sqlite`. That state includes an outbox, so restarts don't lose or duplicate comments.

Phase 0 research: [docs/findings.md](docs/findings.md).

## Not done yet (production)

- Microsoft Entra sign-in. It replaces `dev/auth.mjs` and keeps the bridge hooks.
- HTTPS (Caddy) on the Lightsail server.
- A Linear webhook instead of polling.
- A Linear OAuth app, so comments show as "Alice (via tldraw)" instead of being posted by the connecting person with the author's name in bold.
