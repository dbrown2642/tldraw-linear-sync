# tldraw office ↔ Linear comment sync

Copies comment threads between [tldraw office](https://office.tldraw.com) boards and Linear issues, in both directions. Also serves an MCP endpoint, so coding agents can read boards without the tldraw office app (see [Agents](#agents-mcp)).

tldraw office is tldraw's whiteboard app, with a server you host yourself. This project runs beside that server and hooks into its sign-in module; it includes one for Linear accounts (Sign in with Linear). The tldraw office server isn't included: `npm run fetch-office` downloads the pinned build from tldraw's releases. It is tldraw's software, under [tldraw's terms](https://office.tldraw.com/docs/license.md). This project isn't affiliated with or endorsed by tldraw.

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
  - tldraw office doesn't verify who wrote a comment; see [Comment authors](#comment-authors).
- **Not synced:** unlinked boards; resolved threads when a board is first linked; Linear comments made before the board was linked; edits, deletions, resolving, attachments.

## Comment authors

tldraw office doesn't verify who wrote a comment. Each comment carries an id that the browser or app picks for itself, and the server stores it unchecked. The bridge matches these ids to people: the page shown after signing in with Linear reports the browser's id, and for the desktop app the bridge goes by which signed-in person connected just before the id appeared. A comment from a matched id is posted from that person's own Linear account, if they allowed it when signing in, and their reactions are added as them.

So anyone who can comment on a board can post from a colleague's Linear account. They copy the colleague's id, which everyone on the board can see, into their own browser. Only signed-in people who can open the board can do this; on the included setup, that means members of your Linear workspace (not guests). Run the bridge only where everyone who signs in is trusted that far, such as a single team's workspace.

The bridge can't fix this itself, because it only sees comments after tldraw office has stored them. It needs tldraw office to set each comment's author from the sign-in that sent it.

## Status page

`/linear` shows the workspace connection, status, the signed-in person's Linear authorization, and the sync rules; to admins also linked boards, each person's granted scopes, waiting and failed comments, settings, and activity. `/linear/health` is for uptime monitoring. See [docs/runbook.md](docs/runbook.md).

## Agents (MCP)

`<origin>/mcp` is a remote MCP server. Connect Claude Code with:

```sh
claude mcp add --transport http tldraw-office https://office.example.com/mcp
```

On first use the browser opens: the person signs in to tldraw office (Sign in with Linear) and approves the agent. The agent then acts as that person, and tldraw office applies their own board access.

| Tool | What it does |
|---|---|
| `list_boards` | Boards the person can open, newest activity first. |
| `create_board` | An empty board, owned by the person. |
| `read_board` | A page's shapes and the board's comment threads, in the format of the tldraw office app's agent API (`getShapes`, `getComments`), with plain text added. Freehand drawing paths are left out unless asked for. |
| `export_board` | PNG or SVG from tldraw office's own export, run in a headless browser on the server. |
| `comment` | Reply to a thread, or start one on a shape or a point. Written as the person's agent (tldraw's `agent:<name>:<device>` author), and copied to Linear like any board comment. |

Shapes are read-only. People see and disconnect their agents under **Agents** on `/linear`.

How it works:
- **Sign-in:** [oidc-provider](https://github.com/panva/node-oidc-provider) (OAuth 2.1: PKCE, Client ID Metadata Documents and Dynamic Client Registration, resource-bound tokens, refresh-token rotation), stored in the bridge database. Consent requires a tldraw office sign-in. Codes go only to loopback addresses, an app's private URL scheme, or the exact addresses in `MCP_REDIRECT_URIS` (default: Claude's callback on claude.ai and claude.com).
- **MCP:** the official SDK (`@modelcontextprotocol/server`), stateless JSON over HTTP; clients on older protocol versions are served too.
- **Acting as the person:** the bridge calls tldraw office with its secret and `x-bridge-as: {"id": "<sign-in id>"}`; the sign-in module (`getUser`) answers with that person, under the name tldraw office already has for them. Only people of the configured sign-in provider who have signed in before can be named. The sign-in module recognizes the bridge by `BRIDGE_SECRET`. It also requires a local address, but behind a reverse proxy on the same machine every request is local, so the secret is the real protection: keep it out of logs and shared files.

## Running locally

Requires Node.js 22.13+ (`mise install`).

```sh
npm install
npx playwright install chromium  # for board exports and the end-to-end tests
npm run fetch-office  # pinned tldraw office build, checksum-verified
npm start             # real Linear: http://localhost:3333/linear, pick a test person, paste a Linear personal API key
npm run start:mock    # fake Linear, API key, development sign-in (separate data)
npm run start:oauth   # fake Linear, production setup: Sign in with Linear, app, webhook (separate data)
```

The first start creates `.env` with a random `BRIDGE_SECRET`. `.env.example` lists the other settings.

## Tests

```sh
npm run check            # type check; unit, fault and scenario tests; Linear schema validation
```

The end-to-end tests need a running stack (in another terminal) and `.env` loaded: `set -a; . ./.env; set +a`.

```sh
npm run test:e2e         # browser end-to-end; requires `npm run start:mock`
npm run test:e2e:mcp     # MCP: sign-in, tools, privacy between people, tokens; requires `npm run start:mock`
npm run test:e2e:oauth   # production path end-to-end; requires `npm run start:oauth`
npm run test:e2e:names   # names two people see on each other's comments; requires `npm run start:oauth`
```

Screenshots go to `captures/shots/`. CI (`.github/workflows/ci.yml`) runs all but `test:e2e:names` on every push and daily. It also runs `deploy/setup.sh` on a fresh Ubuntu 24.04 machine.

## Structure

| Path | Purpose |
|---|---|
| `src/bridge.mjs` | Sync engine: board connections, outbox, Linear polling and webhooks, health. |
| `src/sync-client.mjs` | tldraw live-sync client (protocol v8), written from the wire format; uses no tldraw packages. |
| `src/linear.mjs`, `src/linear-oauth.mjs` | Linear GraphQL client; OAuth with PKCE and token refresh. |
| `src/store.mjs` | The bridge's SQLite state, with versioned migrations. |
| `src/web.mjs` | The bridge's web server: the `/linear` status page, the health check and Linear's webhook (public at `/linear/health` and `/linear/webhook`). |
| `src/mcp.mjs`, `src/mcp-auth.mjs`, `src/mcp-http.mjs`, `src/export.mjs` | MCP tools, the OAuth server for MCP clients, their HTTP routes, board export. |
| `src/bridge-hooks.mjs`, `src/linear-signin.mjs` | Run inside tldraw office's sign-in module: bridge identity (and acting as a person for MCP), connection log, `/linear` and MCP proxy, Sign in with Linear. |
| `deploy/` | Server setup script, systemd units, backup, production sign-in module. |
| `dev/` | Running locally: start scripts, development sign-in module, fake Linear, end-to-end tests. |
| `docs/` | [deploy.md](docs/deploy.md), [runbook.md](docs/runbook.md). |
| `test/fixtures/linear-schema.graphql` | Linear's GraphQL schema, from [Linear's SDK](https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql) (MIT); `npm run update-linear-schema` refreshes it. |

## License

MIT; see [LICENSE](LICENSE). tldraw office and its server are tldraw's, under tldraw's own terms, and aren't part of this repository.
