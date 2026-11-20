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
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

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

	async function proxyToBridge(request, url, person) {
		const headers = new Headers({ 'x-bridge-secret': secret ?? '', 'x-office-person': JSON.stringify(person) })
		const type = request.headers.get('content-type')
		if (type) headers.set('content-type', type)
		try {
			const res = await fetch(bridgeUrl + url.pathname + url.search, {
				method: request.method,
				headers,
				body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.text(),
				redirect: 'manual',
			})
			const out = new Headers(res.headers)
			for (const h of ['content-length', 'transfer-encoding', 'connection', 'keep-alive']) out.delete(h)
			return new Response(res.body, { status: res.status, headers: out })
		} catch {
			return new Response(
				'<!doctype html><title>Linear</title><p style="font-family:system-ui;margin:15vh auto;max-width:420px">The Linear bridge isn\'t running. Ask whoever runs this server to start it.</p>',
				{ status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } }
			)
		}
	}

	return {
		/** Returns the bridge's identity for its own requests, else null. */
		getUser({ request, ip }) {
			return isBridge(request, ip) ? bridgePerson : null
		},
		/** Returns a Response for paths it owns, else null (and never reads the body then). */
		async middleware({ request, ip }) {
			const url = new URL(request.url)
			if (url.pathname.startsWith('/connect/')) {
				const person = isBridge(request, ip) ? null : personOf(request, url)
				if (person) logConnection({ boardId: url.pathname.split('/')[2], person, at: Date.now() })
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
			if (url.pathname === '/linear' || url.pathname.startsWith('/linear/')) {
				const person = personOf(request, url)
				if (!person) return Response.redirect(`${url.origin}${signInPath}?returnTo=${encodeURIComponent(url.pathname)}`, 302)
				return proxyToBridge(request, url, person)
			}
			return null
		},
	}
}
