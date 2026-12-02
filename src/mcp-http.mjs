// HTTP routes for agents, served by the bridge behind tldraw office's sign-in module (which
// forwards them; see bridge-hooks.mjs):
//   /mcp                                        the MCP endpoint (bearer token)
//   /.well-known/oauth-protected-resource[/mcp] where to get a token (RFC 9728)
//   /.well-known/oauth-authorization-server     the sign-in server's metadata (RFC 8414)
//   /oauth/*                                    the sign-in server (mcp-auth.mjs)
//   /oauth/interaction/<uid>                    the consent page (signed-in person)
import { requireBearerAuth } from '@modelcontextprotocol/server'
import { SCOPE, createAuthServer } from './mcp-auth.mjs'
import { createMcp } from './mcp.mjs'

// Per address, so nobody can use up everyone's allowance.
const REGISTRATIONS_PER_HOUR = 30

export const isAgentPath = (path) =>
	path === '/mcp' || path.startsWith('/oauth/') || path.startsWith('/.well-known/oauth-') || path === '/.well-known/openid-configuration'

/**
 * @param {{ bridge: import('./bridge.mjs').Bridge, redirectUris?: string[], exportBoard?: any,
 *   readBody: (req: import('node:http').IncomingMessage) => Promise<string> }} options
 */
export function agentRoutes({ bridge, redirectUris = [], exportBoard = undefined, readBody }) {
	/** @type {null | { auth: ReturnType<typeof createAuthServer>, handler: any, gate: (r: Request) => Promise<any> }} */
	let parts = null
	// The public origin is known once the bridge has reached tldraw office.
	const ready = () => {
		if (parts || !bridge.origin) return parts
		const auth = createAuthServer({ store: bridge.store, issuer: bridge.origin, redirectUris })
		const { handler } = createMcp({ office: bridge.office, bridge, publicOrigin: () => bridge.origin, exportBoard })
		const gate = requireBearerAuth({
			verifier: { verifyAccessToken: auth.verifyAccessToken },
			requiredScopes: [SCOPE],
			resourceMetadataUrl: `${bridge.origin}/.well-known/oauth-protected-resource/mcp`,
			expectedResource: new URL(auth.mcpUrl),
		})
		parts = { auth, handler, gate }
		return parts
	}
	/** @type {Map<string, number[]>} registration times per client address, last hour */
	const registrations = new Map()

	/**
	 * Answers agent paths; false for anything else.
	 * @param {import('node:http').IncomingMessage} req
	 * @param {import('node:http').ServerResponse} res
	 */
	async function handle(req, res, url) {
		if (!isAgentPath(url.pathname)) return false
		const send = (status, body, type = 'application/json') => {
			res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
			res.end(body)
		}
		const p = ready()
		if (!p) {
			send(503, JSON.stringify({ error: 'temporarily_unavailable', error_description: 'starting up' }))
			return true
		}

		if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname === '/.well-known/oauth-protected-resource/mcp') {
			res.setHeader('access-control-allow-origin', '*')
			send(200, JSON.stringify({ resource: p.auth.mcpUrl, authorization_servers: [bridge.origin], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'tldraw office' }))
			return true
		}

		if (url.pathname === '/mcp') {
			// Browsers on other sites must not reach this with someone's token (MCP transport rules).
			const origin = req.headers.origin
			if (origin && origin !== bridge.origin) {
				send(403, JSON.stringify({ error: 'forbidden', error_description: 'cross-origin request' }))
				return true
			}
			const headers = new Headers()
			for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !k.startsWith('x-bridge') && k !== 'x-office-person' && k !== 'x-agent-ip' && k !== 'host') headers.set(k, v)
			const body = ['GET', 'HEAD', 'DELETE'].includes(req.method ?? 'GET') ? undefined : await readBody(req)
			const request = new Request(`${bridge.origin}/mcp${url.search}`, { method: req.method, headers, body })
			const auth = await p.gate(request)
			await pipe(res, auth instanceof Response ? auth : await p.handler.fetch(request, { authInfo: auth }))
			return true
		}

		if (url.pathname.startsWith('/oauth/interaction/')) {
			let person
			try {
				person = JSON.parse(String(req.headers['x-office-person']))
			} catch {}
			if (!person?.id) {
				send(403, 'Sign in first.', 'text/plain')
				return true
			}
			const form = req.method === 'POST' ? new URLSearchParams(await readBody(req)) : null
			const shown = await p.auth.interaction(req, res, person, form)
			if (shown) send(shown.status, shown.html, 'text/html; charset=utf-8')
			return true
		}

		if (url.pathname === '/oauth/register' && req.method === 'POST') {
			const hourAgo = Date.now() - 3600_000
			for (const [ip, times] of registrations) {
				while (times.length && times[0] < hourAgo) times.shift()
				if (!times.length) registrations.delete(ip)
			}
			const ip = String(req.headers['x-agent-ip'] ?? req.socket.remoteAddress ?? '')
			const times = registrations.get(ip) ?? []
			if (times.length >= REGISTRATIONS_PER_HOUR) {
				send(429, JSON.stringify({ error: 'temporarily_unavailable', error_description: 'too many registrations; try again later' }))
				return true
			}
			times.push(Date.now())
			registrations.set(ip, times)
		}
		await p.auth.callback(req, res)
		return true
	}

	return { handle, ready }
}

/** Send a web-standard Response through a Node response. */
async function pipe(res, response) {
	const headers = {}
	response.headers.forEach((v, k) => (headers[k] = v))
	res.writeHead(response.status, headers)
	if (response.body) for await (const chunk of response.body) res.write(chunk)
	res.end()
}
