// Bridge hooks for a tldraw office sign-in module (auth.mjs). Any sign-in module can use them:
//
//   import { bridgeHooks } from './bridge-hooks.mjs'
//   const bridge = bridgeHooks()
//   export default {
//     getUser: (ctx) => bridge.getUser(ctx) ?? yourGetUser(ctx),
//     middleware: async (ctx) => (await bridge.middleware(ctx)) ?? yourMiddleware(ctx),
//   }
//
// They do three things:
// 1. Sign the bridge in: local requests carrying the shared secret.
// 2. Remember which signed-in person opened each live-sync connection, so the bridge can
//    tell who wrote a comment (tldraw stamps comments with a per-device id, not the sign-in).
// 3. Serve the bridge's settings page at /linear, behind tldraw office's own sign-in.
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
	const sessionPerson = (token) => {
		serverDb ??= new DatabaseSync(join(dataDir, 'server.sqlite'), { readOnly: true })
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
		// Never pass session tokens on: drop `?token=` from what the bridge sees.
		const search = new URLSearchParams(url.search)
		search.delete('token')
		const qs = search.toString()
		const admin = person ? isAdmin(person.id) : { any: false, me: false }
		const headers = new Headers({ 'x-bridge-secret': secret ?? '' })
		if (person) headers.set('x-office-person', JSON.stringify({ ...person, admin: admin.me, adminsExist: admin.any }))
		for (const h of ['content-type', 'linear-signature', 'linear-timestamp', 'linear-delivery', 'linear-event']) {
			const v = request.headers.get(h)
			if (v) headers.set(h, v)
		}
		try {
			const res = await fetch(bridgeUrl + path + (qs ? `?${qs}` : ''), {
				method: request.method,
				headers,
				body: ['GET', 'HEAD'].includes(request.method) ? undefined : await readLimited(request, MAX_BODY_BYTES),
				redirect: 'manual',
				signal: AbortSignal.timeout(20_000),
			})
			const out = new Headers(res.headers)
			for (const h of ['content-length', 'transfer-encoding', 'connection', 'keep-alive']) out.delete(h)
			return new Response(res.body, { status: res.status, headers: out })
		} catch (e) {
			if (e instanceof TooLarge) return new Response('Request body too large.', { status: 413 })
			return new Response('Linear sync is unavailable: the bridge process is not running.', {
				status: 503,
				headers: { 'content-type': 'text/plain; charset=utf-8' },
			})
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
		/** Returns the bridge's identity for its own requests, else null. */
		getUser({ request, ip }) {
			return isBridge(request, ip) ? bridgePerson : null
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
			// Public, for Linear: webhook deliveries. The bridge checks their signature.
			if (url.pathname === '/linear/webhook' && request.method === 'POST') return proxyToBridge(request, url, null, '/webhook')
			// Public, for an uptime monitor: is syncing healthy? No names or details.
			if (url.pathname === '/linear/health' && request.method === 'GET') {
				const res = await proxyToBridge(request, url, null, '/health')
				return res.status === 503 && res.headers.get('content-type')?.startsWith('text/plain')
					? Response.json({ ok: false, problems: ['The bridge process is not running.'] }, { status: 503 })
					: res
			}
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
