// Bridge hooks for a tldraw office sign-in module (auth.mjs). Any sign-in module can use them:
//
//   import { bridgeHooks } from './bridge-hooks.mjs'
//   const bridge = bridgeHooks()
//   export default {
//     getUser: (ctx) => bridge.getUser(ctx) ?? yourGetUser(ctx),
//     middleware: async (ctx) => (await bridge.middleware(ctx)) ?? yourMiddleware(ctx),
//   }
//
// They do four things:
// 1. Sign the bridge in: local requests carrying the shared secret.
// 2. Remember which signed-in person opened each live-sync connection, so the bridge can
//    tell who wrote a comment (tldraw stamps comments with a per-device id, not the sign-in).
// 3. Serve the bridge's settings page at /linear, behind tldraw office's own sign-in.
// 4. Forward agent requests (/mcp and its OAuth sign-in) to the bridge, and let the bridge act as
//    the person who connected the agent (getUser with x-bridge-as).
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Public endpoints are reachable without signing in: never buffer more than this.
// Linear webhook payloads and settings forms are far smaller.
const MAX_BODY_BYTES = 256 * 1024
class TooLarge extends Error {}
async function readLimited(request, limit) {
	if (Number(request.headers.get('content-length') ?? 0) > limit) throw new TooLarge()
	const chunks = []
	let size = 0
	for await (const chunk of request.body ?? []) {
		size += chunk.byteLength
		if (size > limit) throw new TooLarge()
		chunks.push(chunk)
	}
	return Buffer.concat(chunks).toString('utf8')
}

const isLocal = (ip) => ip === '127.0.0.1' || ip === '::1' || ip.startsWith('::ffff:127.')

/** The bridge's pages have buttons (approve an agent, disconnect): no other site may frame them. */
function noFraming(headers) {
	if (!headers.get('content-type')?.startsWith('text/html')) return headers
	headers.set('x-frame-options', 'DENY')
	headers.set('content-security-policy', "frame-ancestors 'none'")
	return headers
}

/** The query string without a session token (`?token=`), which the bridge must never see. */
function withoutToken(url) {
	const search = new URLSearchParams(url.search)
	search.delete('token')
	const qs = search.toString()
	return qs ? `?${qs}` : ''
}
const CONNECTION_LOG_MS = 10 * 60 * 1000

export function bridgeHooks({
	dataDir = process.env.OFFICE_DATA_DIR ?? process.cwd(),
	secret = process.env.BRIDGE_SECRET,
	bridgeUrl = process.env.BRIDGE_URL ?? 'http://127.0.0.1:3334',
	provider = 'bridge',
	identity = { userId: 'linear-bridge', name: 'Linear' },
	signInPath = '/login',
} = {}) {
	const secretBuf = secret ? Buffer.from(secret) : null
	const secretOk = (value) => {
		if (!secretBuf || !value) return false
		const got = Buffer.from(value)
		return got.length === secretBuf.length && timingSafeEqual(got, secretBuf)
	}
	const isBridge = (request, ip) => isLocal(ip) && secretOk(request.headers.get('x-bridge-secret'))
	const bridgePerson = { provider, ...identity }

	let serverDb = null
	// tldraw office writes this database; wait out its brief locks instead of failing a sign-in.
	const openServerDb = () => {
		const db = new DatabaseSync(join(dataDir, 'server.sqlite'), { readOnly: true })
		db.exec('PRAGMA busy_timeout = 2000')
		return db
	}
	const sessionPerson = (token) => {
		serverDb ??= openServerDb()
		const hash = createHash('sha256').update(token).digest('base64url')
		const row = serverDb
			.prepare('SELECT provider, user_id, name FROM sessions WHERE token_hash = ? AND expires_at > ?')
			.get(hash, Date.now())
		return row ? { id: `${row.provider}:${row.user_id}`, name: row.name } : null
	}
	const personOf = (request, url) => {
		const token =
			/^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ??
			url.searchParams.get('token') ??
			/(?:^|;\s*)tldraw_session=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1]
		if (!token) return null
		try {
			return sessionPerson(decodeURIComponent(token))
		} catch (e) {
			console.error('[bridge-hooks] session lookup failed', e)
			return null
		}
	}

	const connections = [] // { boardId, person, at }
	const logConnection = (entry) => {
		const cutoff = Date.now() - CONNECTION_LOG_MS
		while (connections.length && connections[0].at < cutoff) connections.shift()
		connections.push(entry)
	}

	/** Server admins from office-server.json (`auth.admins`), re-read so edits apply without a restart. */
	const isAdmin = (personId) => {
		try {
			const config = JSON.parse(readFileSync(join(dataDir, 'office-server.json'), 'utf8'))
			const admins = config?.auth?.admins ?? []
			return { any: admins.length > 0, me: admins.includes(personId) }
		} catch {
			return { any: false, me: false }
		}
	}

	async function proxyToBridge(request, url, person, path = url.pathname) {
		const admin = person ? isAdmin(person.id) : { any: false, me: false }
		const headers = new Headers({ 'x-bridge-secret': secret ?? '' })
		if (person) headers.set('x-office-person', JSON.stringify({ ...person, admin: admin.me, adminsExist: admin.any }))
		for (const h of ['content-type', 'linear-signature', 'linear-timestamp', 'linear-delivery', 'linear-event']) {
			const v = request.headers.get(h)
			if (v) headers.set(h, v)
		}
		try {
			const res = await fetch(bridgeUrl + path + withoutToken(url), {
				method: request.method,
				headers,
				body: ['GET', 'HEAD'].includes(request.method) ? undefined : await readLimited(request, MAX_BODY_BYTES),
				redirect: 'manual',
				signal: AbortSignal.timeout(20_000),
			})
			const out = new Headers(res.headers)
			for (const h of ['content-length', 'transfer-encoding', 'connection', 'keep-alive']) out.delete(h)
			return new Response(res.body, { status: res.status, headers: noFraming(out) })
		} catch (e) {
			if (e instanceof TooLarge) return new Response('Request body too large.', { status: 413 })
			return new Response('Linear sync is unavailable: the bridge process is not running.', {
				status: 503,
				headers: { 'content-type': 'text/plain; charset=utf-8' },
			})
		}
	}

	/**
	 * Forward an agent request (MCP and its sign-in server) to the bridge with its headers, minus
	 * the tldraw session cookie and anything only the bridge may set.
	 */
	async function proxyAgent(request, url, person, ip) {
		const headers = new Headers()
		for (const [k, v] of request.headers) {
			if (['host', 'connection', 'content-length', 'transfer-encoding', 'x-office-person', 'x-bridge-as'].includes(k) || k.startsWith('x-forwarded-') || k === 'x-bridge-secret') continue
			if (k === 'cookie') {
				const rest = v.split(/;\s*/).filter((c) => !c.startsWith('tldraw_session=')).join('; ')
				if (rest) headers.set('cookie', rest)
				continue
			}
			headers.set(k, v)
		}
		headers.set('x-bridge-secret', secret ?? '')
		headers.set('x-forwarded-host', url.host)
		headers.set('x-forwarded-proto', url.protocol.slice(0, -1))
		// Who is asking, for per-address limits. Behind a local reverse proxy (Caddy) that's the
		// address it reports; Caddy replaces any X-Forwarded-For a client sends.
		const forwarded = request.headers.get('x-forwarded-for')?.split(',').pop()?.trim()
		headers.set('x-agent-ip', (isLocal(ip) && forwarded) || ip)
		if (person) {
			const admin = isAdmin(person.id)
			headers.set('x-office-person', JSON.stringify({ ...person, admin: admin.me, adminsExist: admin.any }))
		}
		try {
			const res = await fetch(bridgeUrl + url.pathname + withoutToken(url), {
				method: request.method,
				headers,
				body: ['GET', 'HEAD'].includes(request.method) ? undefined : await readLimited(request, MAX_BODY_BYTES),
				redirect: 'manual',
				signal: AbortSignal.timeout(url.pathname === '/mcp' ? 120_000 : 20_000),
			})
			const out = new Headers()
			for (const [k, v] of res.headers) if (!['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie'].includes(k)) out.set(k, v)
			for (const c of res.headers.getSetCookie()) out.append('set-cookie', c)
			return new Response(res.body, { status: res.status, headers: noFraming(out) })
		} catch (e) {
			if (e instanceof TooLarge) return new Response('Request body too large.', { status: 413 })
			return Response.json({ error: 'temporarily_unavailable', error_description: 'the bridge process is not running' }, { status: 503 })
		}
	}

	return {
		/**
		 * Give the bridge a person's Linear tokens (from signing in), so their comments are posted as
		 * them. Only the bridge stores them.
		 */
		async saveLinearTokens(person, tokens) {
			const res = await fetch(`${bridgeUrl}/person-token`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-bridge-secret': secret ?? '' },
				body: JSON.stringify({ email: person.email, name: person.name, tokens }),
				signal: AbortSignal.timeout(5_000),
			})
			if (!res.ok) throw new Error(`the bridge answered ${res.status}`)
		},
		/**
		 * Returns the bridge's identity for its own requests, else null. With `x-bridge-as`, the
		 * bridge acts as a signed-in person (for an agent that person connected through /mcp), so
		 * tldraw office applies that person's own board access. Only people of this module's sign-in
		 * provider who have signed in before can be named, and under the name tldraw office already
		 * has for them (a sign-in with a different name would rename them).
		 */
		getUser({ request, ip }) {
			if (!isBridge(request, ip)) return null
			const as = request.headers.get('x-bridge-as')
			if (!as) return bridgePerson
			try {
				const { id } = JSON.parse(as)
				const sep = typeof id === 'string' ? id.indexOf(':') : -1
				if (sep < 1 || id.slice(0, sep) !== provider || id.slice(sep + 1) === identity.userId) return null
				serverDb ??= openServerDb()
				// Their latest sign-in's name, else the name tldraw office has kept for them.
				const row =
					serverDb.prepare('SELECT name FROM sessions WHERE provider = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1').get(provider, id.slice(sep + 1)) ??
					serverDb.prepare('SELECT name FROM users WHERE id = ?').get(id)
				return row ? { provider, userId: id.slice(sep + 1), name: String(row.name ?? '') } : null
			} catch (e) {
				console.error('[bridge-hooks] acting as a person failed', e)
				return null
			}
		},
		/** Returns a Response for paths it owns, else null (and never reads the body then). */
		async middleware({ request, ip }) {
			const url = new URL(request.url)
			if (url.pathname.startsWith('/connect/')) {
				// Log every connection, including ones without a sign-in (person: null, e.g. a share
				// link): the bridge must know when it can't tell who a new device belongs to.
				if (!isBridge(request, ip)) logConnection({ boardId: url.pathname.split('/')[2], person: personOf(request, url), at: Date.now() })
				return null
			}
			if (url.pathname === '/_bridge/whoami') {
				if (!isBridge(request, ip)) return new Response('forbidden', { status: 403 })
				return Response.json({ id: `${provider}:${identity.userId}`, name: identity.name })
			}
			if (url.pathname === '/_bridge/connections') {
				if (!isBridge(request, ip)) return new Response('forbidden', { status: 403 })
				const board = url.searchParams.get('board')
				const since = Number(url.searchParams.get('since') ?? 0)
				return Response.json(connections.filter((c) => (!board || c.boardId === board) && c.at >= since))
			}
			// Agents (MCP) and the sign-in server for them. Public; the bridge checks tokens. The consent
			// page needs a signed-in person, and its form must come from this site. These are the paths of
			// isAgentPath in mcp-http.mjs, which this file can't import: it runs inside tldraw office,
			// without the bridge's dependencies.
			if (url.pathname === '/mcp' || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth-') || url.pathname === '/.well-known/openid-configuration') {
				if (!url.pathname.startsWith('/oauth/interaction/')) return proxyAgent(request, url, null, ip)
				const person = personOf(request, url)
				if (!person) return Response.redirect(`${url.origin}${signInPath}?returnTo=${encodeURIComponent(url.pathname)}`, 302)
				if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('origin') !== url.origin) {
					return new Response('Forbidden: cross-origin request.', { status: 403 })
				}
				return proxyAgent(request, url, person, ip)
			}
			// Public, for Linear: webhook deliveries. The bridge checks their signature.
			if (url.pathname === '/linear/webhook' && request.method === 'POST') return proxyToBridge(request, url, null, '/webhook')
			// Public, for an uptime monitor: is syncing healthy? No names or details.
			if (url.pathname === '/linear/health' && request.method === 'GET') {
				const res = await proxyToBridge(request, url, null, '/health')
				return res.status === 503 && res.headers.get('content-type')?.startsWith('text/plain')
					? Response.json({ ok: false, problems: ['The bridge process is not running.'] }, { status: 503 })
					: res
			}
			// Public, for Linear: the picture beside comments agents wrote.
			if (url.pathname === '/linear/agent-icon.png' && request.method === 'GET') return proxyToBridge(request, url, null, '/agent-icon.png')
			if (url.pathname === '/linear' || url.pathname.startsWith('/linear/')) {
				const person = personOf(request, url)
				if (!person) return Response.redirect(`${url.origin}${signInPath}?returnTo=${encodeURIComponent(url.pathname)}`, 302)
				// Changes must come from the settings page itself, not from another site's form.
				if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('origin') !== url.origin) {
					return new Response('Forbidden: cross-origin request.', { status: 403 })
				}
				return proxyToBridge(request, url, person)
			}
			return null
		},
	}
}
