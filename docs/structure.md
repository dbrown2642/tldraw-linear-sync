# Code layout

| Path | Purpose |
|---|---|
| `src/bridge.mjs` | Sync engine: board connections, outbox, Linear polling and webhooks, health. |
| `src/sync-client.mjs` | tldraw live-sync client (protocol v8), written from the wire format. Uses no tldraw packages. |
| `src/linear.mjs`, `src/linear-oauth.mjs` | Linear GraphQL client, and OAuth with PKCE and token refresh. |
| `src/store.mjs` | The bridge's SQLite state, with versioned migrations. |
| `src/web.mjs` | The bridge's web server: the `/linear` page, the health check, and Linear's webhook. |
| `src/mcp.mjs`, `src/mcp-auth.mjs`, `src/mcp-http.mjs`, `src/export.mjs` | MCP tools, the OAuth server for MCP clients, their HTTP routes, and board export. |
| `src/bridge-hooks.mjs`, `src/linear-signin.mjs` | Run inside tldraw office's sign-in module. They recognize the bridge, log who opens each live connection, forward `/linear` and MCP requests to the bridge, and sign people in with Linear. |
| `deploy/` | Server setup script, systemd units, backup, and the production sign-in module. |
| `dev/` | Start scripts, development sign-in module, fake Linear, and end-to-end tests. |
| `docs/` | [deploy.md](deploy.md), [runbook.md](runbook.md), [mcp.md](mcp.md). |
| `test/fixtures/linear-schema.graphql` | Linear's GraphQL schema, from [Linear's SDK](https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql) (MIT). `npm run update-linear-schema` refreshes it. |

## Tests

The end-to-end tests need the setup in the last column running in another terminal.

| Command | What it covers | Needs running |
|---|---|---|
| `npm run check` | Type check, unit, fault and scenario tests, Linear schema validation | nothing |
| `npm run test:e2e` | Browser end-to-end | `npm run start:mock` |
| `npm run test:e2e:mcp` | MCP sign-in, tools, privacy between people, tokens | `npm run start:mock` |
| `npm run test:e2e:oauth` | Production setup end-to-end | `npm run start:oauth` |
| `npm run test:e2e:names` | Names two people see on each other's comments | `npm run start:oauth` |

CI runs every test except `test:e2e:names`, on every push and daily. It also runs `deploy/setup.sh` on a fresh Ubuntu 24.04 machine.
