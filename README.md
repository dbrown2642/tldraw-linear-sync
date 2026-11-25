# tldraw office ↔ Linear comment sync

Copies comment threads between tldraw office boards and Linear issues, in both directions.

## Behavior

- **Linking.** A board is linked to an issue when either:
  - its link is pasted into the issue (description, comment, or links) by someone who can open the board; the most recently pasted link applies;
  - its name contains the issue identifier (`ENG-123`); this takes precedence.

  The issue then shows a link card for the board (subtitle "tldraw board"). The card's title follows the board's name; when the board is deleted, the card is marked "(deleted)".
- **Board to Linear.**
  - Each thread becomes a comment on the issue, with a link to the thread's location on the board.
  - Replies are nested under it.
  - @mentions of people with a Linear account become Linear mentions.
  - The board owner is mentioned (cc) on new threads started by others.
  - When a board is linked, its unresolved threads are copied without sending mention notifications.
- **Linear to board.**
  - Replies to a synced thread are added to the board thread.
  - Top-level comments on the issue stay in Linear, unless an admin turns on "Copy new top-level comments on a linked issue to the board" on `/linear`. Then each becomes a thread pinned above and to the left of the board's content.
- **Reactions, both ways.** On synced comments, a reaction is added and removed on the other side as the person who reacted. Board to Linear needs the person's sign-in to include Linear's `write` scope; without it their board reactions stay on the board. Reactions with custom workspace emoji are not copied to the board.
- **Authors.**
  - Connected as the Linear app, a comment is posted by its author's own Linear account if they allowed it when signing in with Linear; they are then subscribed to the issue. Otherwise the app posts it as "<Linear display name> (via <app>)" with their Linear picture. If Linear later refuses a person's permission (revoked or expired), their comments are posted by the app until they sign in again.
  - Connected with an API key, they are posted as the key's owner, with the author's name in bold.
- **Not synced:** unlinked boards; resolved threads when a board is first linked; Linear comments made before the board was linked; edits, deletions, resolving, attachments.

`/linear` shows the workspace connection, status, the signed-in person's Linear authorization, and the sync rules; to admins also linked boards, each person's granted scopes, waiting and failed comments, settings, and activity. `/linear/health` is for uptime monitoring. See [docs/runbook.md](docs/runbook.md).

## Running locally

Requires Node.js 22.13+ (`mise install`).

```sh
npm install
npm run fetch-office  # pinned tldraw office build, checksum-verified
npm start             # real Linear (API key), development sign-in: http://localhost:3333/linear
npm run start:mock    # fake Linear, API key, development sign-in (separate data)
npm run start:oauth   # fake Linear, production setup: Sign in with Linear, app, webhook (separate data)
```

## Tests

```sh
npm run check            # type check; unit, fault and scenario tests; Linear schema validation
npm run test:e2e         # browser end-to-end; requires `npm run start:mock`
npm run test:e2e:oauth   # production path end-to-end; requires `npm run start:oauth`
```

CI (`.github/workflows/ci.yml`) runs all of these on every push and daily. It also runs `deploy/setup.sh` on a fresh Ubuntu 24.04 machine.

## Structure

| Path | Purpose |
|---|---|
| `src/bridge.mjs` | Sync engine: board connections, outbox, Linear polling and webhooks, health. |
| `src/sync-client.mjs` | tldraw live-sync client (protocol v8); no tldraw-licensed code. |
| `src/linear.mjs`, `src/linear-oauth.mjs` | Linear GraphQL client; OAuth with PKCE and token refresh. |
| `src/store.mjs` | The bridge's SQLite state, with versioned migrations. |
| `src/web.mjs` | `/linear` status page, `/health`, `/webhook`. |
| `src/bridge-hooks.mjs`, `src/linear-signin.mjs` | Run inside tldraw office's sign-in module: bridge identity, connection log, `/linear` proxy, Sign in with Linear. |
| `deploy/` | Server setup script, systemd units, backup, production sign-in module. |
| `docs/` | [deploy.md](docs/deploy.md), [runbook.md](docs/runbook.md), [findings.md](docs/findings.md) (tldraw office internals). |
