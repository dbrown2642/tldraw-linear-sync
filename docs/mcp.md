# Agents (MCP)

The bridge serves a remote MCP server at `<origin>/mcp`. Connect Claude Code with:

```sh
claude mcp add --transport http tldraw-office https://office.example.com/mcp
```

On first use, a browser opens. The person signs in to tldraw office and approves the agent. The agent then acts as that person, with their board access.

The desktop app has its own agent API, but that works only on the same machine, while the app is open and signed in. This endpoint works from anywhere that can reach the server.

## Tools

| Tool | What it does |
|---|---|
| `list_boards` | Lists the boards the person can open, newest activity first. |
| `create_board` | Creates an empty board, owned by the person. |
| `read_board` | Returns an outline of a page: each shape's ID, type, color, bounds and text, top to bottom, plus the board's comment threads. Freehand drawings are listed separately. Given shape IDs or an area, it returns those shapes' full tldraw records instead, as the desktop app's `getShapes` does. |
| `export_board` | Returns a PNG or SVG from tldraw office's own export, run in a headless browser on the server. |
| `comment` | Replies to a thread, or starts one on a shape or a point. The comment appears as the person's agent and is copied to Linear like any other. |

Agents can't change or delete shapes. People see and disconnect their agents under **Agents** on `/linear`.

## Sign-in

[oidc-provider](https://github.com/panva/node-oidc-provider) runs an OAuth 2.1 server, with its data in the bridge database. It supports PKCE, Client ID Metadata Documents, Dynamic Client Registration, resource-bound tokens, and refresh-token rotation.

Approving an agent requires a tldraw office sign-in. Authorization codes go only to these places:
- loopback addresses on the person's own machine
- an app's private URL scheme
- the exact addresses in `MCP_REDIRECT_URIS`

The default for `MCP_REDIRECT_URIS` is Claude's callback on claude.ai and claude.com.

## MCP

The official SDK (`@modelcontextprotocol/server`) serves stateless JSON over HTTP. Clients on older protocol versions work too.

## Acting as the person

The bridge calls tldraw office with its secret and an `x-bridge-as` header naming the person's sign-in ID. The sign-in module's `getUser` returns that person, under the name tldraw office already has for them. The bridge can act only as people who have signed in before.

## The bridge secret

The sign-in module recognizes the bridge by `BRIDGE_SECRET`. It also requires a local address, but behind a reverse proxy on the same machine every request is local. So the secret is the only real check. Keep it out of logs and shared files.
