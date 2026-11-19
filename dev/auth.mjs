// @ts-check
// Dev-only sign-in module for Phase 0. NOT for production.
// - People sign in at /login by picking a fake test person (local requests only).
// - The bridge authenticates with header `x-bridge-secret` (local requests only),
//   compared against env BRIDGE_SECRET.
import { timingSafeEqual, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

const PEOPLE = [
	{ userId: 'alice@example.test', name: 'Alice Test' },
	{ userId: 'bob@example.test', name: 'Bob Test' },
	{ userId: 'carol@example.test', name: 'Carol Test' },
]
const PROVIDER = 'dev'
const BRIDGE = { provider: PROVIDER, userId: 'bridge@example.test', name: 'Linear Bridge' }

const isLocal = (ip) => ip === '127.0.0.1' || ip === '::1' || ip.startsWith('::ffff:127.')
const secret = process.env.BRIDGE_SECRET ? Buffer.from(process.env.BRIDGE_SECRET) : null
const secretOk = (value) => {
	if (!secret || !value) return false
	const got = Buffer.from(value)
	return got.length === secret.length && timingSafeEqual(got, secret)
}
const escape = (t) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const page = (returnTo) => `<!doctype html><title>Dev sign in</title>
<form method="post" style="max-width:320px;margin:15vh auto;font-family:system-ui">
<h1>Dev sign in</h1><input type="hidden" name="returnTo" value="${escape(returnTo)}">
${PEOPLE.map((p) => `<p><button name="who" value="${p.userId}">${escape(p.name)}</button></p>`).join('')}
</form>`

// --- Live-connection identity log (Phase 0 experiment) ---
// tldraw comment authorIds are per-device presence ids with no link to sign-in.
// On each /connect/ upgrade we resolve the session token to the signed-in person and
// remember storeId -> person, so the bridge can map presence -> person.
const DATA_DIR = process.env.OFFICE_DATA_DIR ?? process.cwd()
let serverDb = null
const sessionPerson = (token) => {
	serverDb ??= new DatabaseSync(join(DATA_DIR, 'server.sqlite'), { readOnly: true })
	const hash = createHash('sha256').update(token).digest('base64url')
	const row = serverDb.prepare('SELECT provider, user_id, name FROM sessions WHERE token_hash = ? AND expires_at > ?').get(hash, Date.now())
	return row ? { id: `${row.provider}:${row.user_id}`, name: row.name } : null
}
const tokenOf = (request, url) =>
	/^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ??
	url.searchParams.get('token') ??
	/(?:^|;\s*)tldraw_session=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1] ??
	null
const connections = new Map() // storeId -> { person, boardId, at }

/** @type {import('../office-data/auth-adapter.d.ts').AuthAdapter} */
export default {
	signInPath: '/login',
	getUser({ request, ip }) {
		if (!isLocal(ip)) return null
		if (secretOk(request.headers.get('x-bridge-secret'))) return BRIDGE
		return null
	},
	async middleware({ request, ip, signIn }) {
		const url = new URL(request.url)
		if (url.pathname.startsWith('/connect/')) {
			const storeId = url.searchParams.get('storeId')
			const token = tokenOf(request, url)
			let person = null
			try { person = token ? sessionPerson(decodeURIComponent(token)) : null } catch (e) { console.error('[auth] session lookup failed', e) }
			if (!person && isLocal(ip) && secretOk(request.headers.get('x-bridge-secret'))) person = { id: `${PROVIDER}:${BRIDGE.userId}`, name: BRIDGE.name }
			if (storeId && person) connections.set(storeId, { person, boardId: url.pathname.split('/')[2], at: Date.now() })
			return null
		}
		if (url.pathname === '/_bridge/connections') {
			if (!isLocal(ip) || !secretOk(request.headers.get('x-bridge-secret'))) return new Response('forbidden', { status: 403 })
			return Response.json(Object.fromEntries(connections))
		}
		if (url.pathname !== '/login') return null
		if (!isLocal(ip)) return new Response('forbidden', { status: 403 })
		if (request.method === 'GET') {
			return new Response(page(url.searchParams.get('returnTo') ?? '/'), {
				headers: { 'content-type': 'text/html; charset=utf-8' },
			})
		}
		const form = new URLSearchParams(await request.text())
		const person = PEOPLE.find((p) => p.userId === form.get('who'))
		if (!person) return new Response('unknown person', { status: 400 })
		return signIn({ provider: PROVIDER, ...person }, form.get('returnTo') ?? '/')
	},
}
