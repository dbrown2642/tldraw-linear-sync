# tldraw office ↔ Linear comment sync

Syncs comment threads between [tldraw office](https://office.tldraw.com) boards and Linear issues, in both directions.

tldraw office is tldraw's whiteboard app, with a server you host yourself. This project adds a bridge service that runs beside that server.

## What it does

- Copies comments, replies, @mentions and reactions between a board and its linked Linear issue.
- Adds Sign in with Linear to tldraw office.
- Lets coding agents read and comment on boards over MCP, from any machine.

## Requirements

- An Ubuntu 24.04 server with a domain name. The setup script installs tldraw office on it, from tldraw's releases. tldraw office is tldraw's software, under [tldraw's terms](https://office.tldraw.com/docs/license.md).
- Node.js 22.13 or later.
- A Linear workspace where you can create an OAuth app.

## Setup

Follow [docs/deploy.md](docs/deploy.md) to install it on a server. [docs/runbook.md](docs/runbook.md) covers running it.

To connect a coding agent, such as Claude Code:

```sh
claude mcp add --transport http tldraw-office https://office.example.com/mcp
```

On first use, a browser opens. You sign in and approve the agent. It then acts as you, with your board access. [docs/mcp.md](docs/mcp.md) lists the agent's tools.

## How syncing works

**Linking.** A board is linked to an issue in either of two ways:
- Someone who can open the board pastes its link into the issue. The most recent link wins.
- The board's name contains the issue's identifier, such as `ENG-123`. This wins over pasted links.

The issue then shows a link card for the board.

**Board to Linear.** Each thread becomes a comment on the issue, with a link back to the board. Replies are nested under it. @mentions become Linear mentions, and the board owner is mentioned on threads others start.

**Linear to board.** Replies to a synced thread appear in the board thread. Other comments on the issue stay in Linear, unless an admin turns on copying them.

**Authors.** A comment is posted from its author's own Linear account, if they allowed it when signing in. Otherwise the bridge's Linear app posts it under their name and picture.

**Reactions** on synced comments are copied both ways, as the person who reacted.

## Limitations

**Comment authors aren't verified.** tldraw office takes a comment's author from the browser, without checking it. Someone who can comment on a board can copy a colleague's browser ID and post as them, on the board and in Linear. With Sign in with Linear, only members of your Linear workspace can do this. Use the bridge only within a team whose members trust each other.

**Not synced:**
- boards that aren't linked to an issue
- threads already resolved when a board is first linked
- Linear comments from before the board was linked
- edits, deletions, resolving, and attachments

## Development

```sh
npm install
npx playwright install chromium
npm run fetch-office
npm run start:mock
```

This runs tldraw office and the bridge against a fake Linear. Open http://localhost:3333, pick a test person, and go to `/linear`. Paste `lin_api_mock` as the API key. Then create a board named `ENG-1 test` and add a comment. http://127.0.0.1:3399/_mock/comments shows what the fake Linear received.

Other setups:
- `npm start` uses your real Linear workspace, with a personal API key.
- `npm run start:oauth` uses the fake Linear, set up as in production.

Tests:

```sh
npm run check      # type check and all non-browser tests
npm run test:e2e   # browser tests, with `npm run start:mock` running
```

The end-to-end tests read `.env`, which the first start creates. Load it first with `set -a; . ./.env; set +a`. [docs/structure.md](docs/structure.md) lists the other test suites and explains the code layout.

## License

MIT. See [LICENSE](LICENSE). This project isn't affiliated with or endorsed by tldraw.
