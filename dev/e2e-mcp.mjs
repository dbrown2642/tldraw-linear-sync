// End-to-end test of the MCP endpoint, the way an MCP client uses it: discovery from the 401,
// client registration (DCR), sign-in + consent in the browser (here: plain HTTP with a cookie jar),
// token exchange with PKCE, tool calls, privacy between people, refresh rotation, disconnecting.
// Needs `npm run start:mock` (dev sign-in) running.
import { createHash, randomBytes } from 'node:crypto'

const ORIGIN = 'http://localhost:3333'
const bridgeHeaders = { 'x-bridge-secret': process.env.BRIDGE_SECRET ?? '' }
const REDIRECT = 'http://127.0.0.1:53682/callback'
const check = (ok, what, detail) => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${ok || detail === undefined ? '' : `  (${JSON.stringify(detail).slice(0, 300)})`}`)
	if (!ok) process.exitCode = 1
}
const b64url = (buf) => Buffer.from(buf).toString('base64url')

/** A browser: a cookie jar and manual redirects. */
function browser() {
	const jar = new Map()
	const go = async (url, init = {}) => {
		const res = await fetch(new URL(url, ORIGIN), { ...init, redirect: 'manual', headers: { ...init.headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } })
		for (const c of res.headers.getSetCookie()) {
			const [kv] = c.split(';')
			const i = kv.indexOf('=')
			if (/max-age=0|expires=thu, 01 jan 1970/i.test(c)) jar.delete(kv.slice(0, i))
			else jar.set(kv.slice(0, i), kv.slice(i + 1))
		}
		return res
	}
	return { go, jar }
}

async function signInDev(b, who) {
	const res = await b.go('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `who=${encodeURIComponent(who)}&returnTo=/` })
	return res.status < 400
}

/** The OAuth dance a client does, ending with tokens. Returns { tokens, consentHtml } or { error }. */
async function connect(b, { clientId, redirect = REDIRECT, approve = true, origin = ORIGIN }) {
	const verifier = b64url(randomBytes(32))
	const challenge = b64url(createHash('sha256').update(verifier).digest())
	const state = b64url(randomBytes(8))
	const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'boards', resource: `${ORIGIN}/mcp` })
	let res = await b.go(`/oauth/authorize?${q}`)
	let consentHtml = null
	for (let hops = 0; hops < 12; hops++) {
		const loc = res.headers.get('location')
		if (res.status >= 300 && res.status < 400 && loc) {
			if (loc.startsWith(redirect)) {
				const back = new URL(loc)
				if (back.searchParams.get('error')) return { error: back.searchParams.get('error'), consentHtml }
				if (back.searchParams.get('state') !== state) return { error: 'state mismatch' }
				const tokenRes = await fetch(`${ORIGIN}/oauth/token`, {
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded' },
					body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
				})
				return { tokens: await tokenRes.json(), consentHtml }
			}
			res = await b.go(loc)
			continue
		}
		if ((res.headers.get('content-type') ?? '').includes('text/html')) {
			consentHtml = await res.text()
			if (consentHtml.includes('name="decision"')) framing ??= { xfo: res.headers.get('x-frame-options'), csp: res.headers.get('content-security-policy') }
			if (res.status !== 200) return { error: `refused with HTTP ${res.status}`, consentHtml }
			const action = res.url || null
			if (!consentHtml.includes('name="decision"')) return { error: 'no consent form', consentHtml }
			res = await b.go(action ?? '', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin }, body: `decision=${approve ? 'approve' : 'deny'}` })
			continue
		}
		return { error: `stopped at HTTP ${res.status}`, body: await res.text(), consentHtml }
	}
	return { error: 'too many redirects' }
}

/** Framing headers on the first consent page seen. */
let framing = null

/** A minimal MCP client (2025-era stateless JSON over HTTP, as most clients speak today). */
function mcp(accessToken) {
	let id = 0
	const call = async (method, params = {}) => {
		const res = await fetch(`${ORIGIN}/mcp`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}`, 'mcp-protocol-version': '2025-06-18' },
			body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
		})
		const text = await res.text()
		const body = text.startsWith('event:') || text.startsWith('data:') ? JSON.parse(text.split('\n').find((l) => l.startsWith('data:')).slice(5)) : text ? JSON.parse(text) : null
		return { status: res.status, body }
	}
	const tool = async (name, args) => {
		const r = await call('tools/call', { name, arguments: args })
		const result = r.body?.result
		const text = result?.content?.find((c) => c.type === 'text')?.text
		let data = null
		try {
			data = text ? JSON.parse(text) : null
		} catch {}
		return { isError: Boolean(result?.isError), data, text, result, raw: r }
	}
	return { call, tool }
}

// ---------------------------------------------------------------------------------------------

// Discovery, as a client does it from nothing.
const unauth = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
const challenge = unauth.headers.get('www-authenticate') ?? ''
check(unauth.status === 401 && challenge.includes('resource_metadata="http://localhost:3333/.well-known/oauth-protected-resource/mcp"'), '/mcp without a token answers 401 pointing to its metadata', challenge)
const prm = await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()
check(prm.resource === `${ORIGIN}/mcp` && prm.authorization_servers?.[0] === ORIGIN, 'protected resource metadata names /mcp and the sign-in server', prm)
const as = await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json()
check(as.code_challenge_methods_supported?.join() === 'S256' && as.client_id_metadata_document_supported === true && Boolean(as.registration_endpoint), 'sign-in server: PKCE S256, client metadata documents, registration', as)
check(as.response_types_supported?.join() === 'code', 'only the code flow is offered', as.response_types_supported)

// Register a client (DCR), as Claude Code does.
const reg = await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude Code (test)', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) })).json()
check(Boolean(reg.client_id) && !reg.client_secret, 'a client can register (public, no secret)', reg)

// Not signed in: the consent page sends you to sign in first.
const anon = browser()
const anonAttempt = await connect(anon, { clientId: reg.client_id })
check(anonAttempt.error?.includes('302') || anonAttempt.error === 'stopped at HTTP 200' || anonAttempt.error === 'no consent form' || anonAttempt.consentHtml?.includes('Sign in'), 'without signing in to tldraw office, no consent page and no token', anonAttempt.error)

// Alice signs in and approves.
const alice = browser()
check(await signInDev(alice, 'alice@example.test'), 'Alice signs in to tldraw office')
const aliceConn = await connect(alice, { clientId: reg.client_id })
check(aliceConn.consentHtml?.includes('Connect Claude Code (test) to tldraw office?') && aliceConn.consentHtml.includes('Alice Test'), 'Alice sees a consent page naming the app and her', aliceConn.consentHtml?.slice(0, 200))
check(aliceConn.consentHtml?.includes('http://127.0.0.1:53682'), 'the consent page says where the browser returns', null)
const at = aliceConn.tokens
check(Boolean(at?.access_token && at.refresh_token) && at.token_type?.toLowerCase() === 'bearer', 'approving gives an access token and a refresh token', at ?? aliceConn)

check(framing?.xfo === 'DENY' && framing.csp === "frame-ancestors 'none'", 'other sites can’t frame the consent page', framing)

// Consent posted from another site is refused.
{
	const b = browser()
	await signInDev(b, 'alice@example.test')
	const r = await connect(b, { clientId: reg.client_id, origin: 'https://evil.example' })
	check(Boolean(r.error) && !r.tokens, 'a consent form posted from another site is refused', r.error)
}

// A client that wants the sign-in sent to an unknown web host is refused.
{
	const evil = await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Evil', redirect_uris: ['https://evil.example/cb'], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }) })).json()
	if (evil.client_id) {
		const b = browser()
		await signInDev(b, 'alice@example.test')
		const r = await connect(b, { clientId: evil.client_id, redirect: 'https://evil.example/cb' })
		check(!r.tokens && Boolean(r.consentHtml?.includes('can’t be connected')), 'a client sending sign-ins to an unknown website is refused', r)
	} else check(true, 'a client sending sign-ins to an unknown website is refused (at registration)')
}

// Another page on an allowed site (Claude's) is refused: only the exact callback address is allowed.
{
	const odd = await (await fetch(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Odd', redirect_uris: ['https://claude.ai/some/page'], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }) })).json()
	if (odd.client_id) {
		const b = browser()
		await signInDev(b, 'alice@example.test')
		const r = await connect(b, { clientId: odd.client_id, redirect: 'https://claude.ai/some/page' })
		check(!r.tokens && Boolean(r.consentHtml?.includes('can’t be connected')), 'a client sending sign-ins to another page on claude.ai is refused', r)
	} else check(true, 'a client sending sign-ins to another page on claude.ai is refused (at registration)')
}

const a = mcp(at.access_token)
const init = await a.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
check(init.status === 200 && init.body?.result?.serverInfo?.name === 'tldraw-office', 'initialize (2025-era client) works', init)
const tools = (await a.call('tools/list')).body?.result?.tools?.map((t) => t.name) ?? []
check(['list_boards', 'create_board', 'read_board', 'comment'].every((t) => tools.includes(t)), 'tools are listed', tools)

// Create a board: owned by Alice.
const made = await a.tool('create_board', { name: 'MCP e2e board' })
check(!made.isError && Boolean(made.data?.id) && made.data.url === `${ORIGIN}/f/${made.data.id}`, 'create_board makes a board and returns its link', made)
const boardId = made.data.id
const access = await (await fetch(`${ORIGIN}/api/boards/${boardId}/access`, { headers: bridgeHeaders })).json()
check(access.access?.find((g) => g.role === 'owner')?.userId === 'dev:alice@example.test', 'the board is owned by Alice, not the bridge', access)

const listed = await a.tool('list_boards', { query: 'mcp e2e' })
check(listed.data?.boards?.some((b) => b.id === boardId), 'list_boards finds it', listed.data)

// Comment: a new thread, then a reply.
const c1 = await a.tool('comment', { board: made.data.url, text: 'First thought from the agent' })
check(!c1.isError && Boolean(c1.data?.threadId), 'comment starts a thread (board given as a link)', c1)
const c2 = await a.tool('comment', { board: boardId, threadId: c1.data?.threadId, text: 'And a reply' })
check(!c2.isError && c2.data?.threadId === c1.data?.threadId, 'comment replies to a thread', c2)

const read = await a.tool('read_board', { board: boardId })
const thread = read.data?.comments?.threads?.find((t) => t.id === c1.data?.threadId)
check(read.data?.page?.id === 'page:page' && Array.isArray(read.data?.shapes) && read.data.pages?.length === 1, 'read_board returns the page and its shapes', read.data)
check(thread?.comments?.map((c) => c.text).join('|') === 'First thought from the agent|And a reply', 'read_board returns the thread with both comments as text', thread)
check(thread?.comments?.[0]?.authorId?.startsWith('agent:Claude Code (test)'), 'the comments are written in tldraw’s agent form', thread?.comments?.[0])
check(thread?.comments?.[0]?.author === 'Claude Code (test) for Alice Test (agent)', 'they name the agent and the person (no device of hers known yet)', thread?.comments?.[0])

// Export: tldraw office's own export, as an image the agent can look at.
const empty = await a.tool('export_board', { board: boardId })
check(empty.isError && /empty/.test(empty.text ?? ''), 'export_board on an empty page says so', empty.text)
{
	// Give the board a shape (a note) through live sync, as Alice, then export it.
	const { SyncClient } = await import('../src/sync-client.mjs')
	const asAlice = { ...bridgeHeaders, 'x-bridge-as': JSON.stringify({ id: 'dev:alice@example.test' }) }
	const info = await (await fetch(`${ORIGIN}/api/boards/${boardId}`, { headers: asAlice })).json()
	const sc = new SyncClient({ origin: ORIGIN, boardId, schema: info.schema.serialized, headers: asAlice })
	await sc.connect()
	// As the app writes a note (captured from tldraw office 1.25.0).
	const note = { x: 100, y: 100, rotation: 0, isLocked: false, opacity: 1, meta: {}, id: 'shape:e2enote', type: 'note', parentId: 'page:page', index: 'a1', typeName: 'shape',
		props: { color: 'yellow', richText: { type: 'doc', attrs: { dir: 'auto' }, content: [{ type: 'paragraph', attrs: { dir: 'auto' }, content: [{ type: 'text', text: 'Exported note' }] }] },
			size: 'm', font: 'draw', align: 'middle', verticalAlign: 'middle', labelColor: 'black', growY: 0, fontSizeAdjustment: 1, url: '', scale: 1, textLastEditedBy: null } }
	const put = await sc.put([note])
	sc.close()
	check(put.action !== 'discard', 'a note is added to the board (test setup)', put)
}
const shapes = (await a.tool('read_board', { board: boardId })).data?.shapes ?? []
check(shapes.some((s) => s.id === 'shape:e2enote' && s.text === 'Exported note'), 'read_board shows the note with its text', shapes)
const outlined = (await a.tool('read_board', { board: boardId })).data
check(outlined?.pageBounds?.w > 0 && !outlined.boundsNote, 'the outline’s bounds come from tldraw office’s editor', outlined?.boundsNote ?? outlined?.pageBounds)
const noteInOutline = outlined?.shapes?.find((s) => s.id === 'shape:e2enote')
check(noteInOutline?.bounds?.w === 200 && noteInOutline.bounds.h >= 200, 'shapes have measured width and height', noteInOutline)
const full = await a.tool('read_board', { board: boardId, shapeIds: ['shape:e2enote'] })
check(Array.isArray(full.data?.comments?.threads) && full.data.comments.threads.length === 0, 'reading one shape leaves out threads that aren’t on it', full.data?.comments)
check(full.data?.shapes?.length === 1 && full.data.shapes[0].props?.color === 'yellow' && full.data.shapes[0].bounds?.x === 100, 'read_board with shapeIds gives the full record', full.data)
const area = await a.tool('read_board', { board: boardId, bounds: { x: 0, y: 0, w: 50, h: 50 } })
check(area.data?.shapes?.length === 0, 'read_board with bounds gives only the shapes in that area', area.data)
const part = await a.tool('export_board', { board: boardId, bounds: { x: 100, y: 100, w: 100, h: 100 }, size: 'small' })
check(part.result?.content?.some((c) => c.type === 'image') && /area x 100, y 100, w 100, h 100/.test(part.text ?? ''), 'export_board exports an area and says what it covers', part.text)
const capped = await a.tool('export_board', { board: boardId, size: 'small' })
const cappedImg = Buffer.from(capped.result?.content?.find((c) => c.type === 'image')?.data ?? '', 'base64')
const [w, h] = cappedImg.length > 24 ? [cappedImg.readUInt32BE(16), cappedImg.readUInt32BE(20)] : [0, 0]
check(Math.max(w, h) <= 800 && Math.max(w, h) > 700 && (capped.text ?? '').includes(`image ${w}×${h} px`), 'size small keeps the image within 800 px, and the stated size is the real one', { w, h, text: capped.text })
const nothing = await a.tool('export_board', { board: boardId, bounds: { x: 5000, y: 5000, w: 10, h: 10 } })
check(nothing.isError && /Nothing is drawn/.test(nothing.text ?? ''), 'exporting an empty area says so', nothing.text)
const png = await a.tool('export_board', { board: boardId })
const img = png.result?.content?.find((c) => c.type === 'image')
const pngBytes = img ? Buffer.from(img.data, 'base64') : Buffer.alloc(0)
check(img?.mimeType === 'image/png' && pngBytes.subarray(1, 4).toString() === 'PNG' && pngBytes.length > 2000, 'export_board returns a PNG', { text: png.text, isError: png.isError, bytes: pngBytes.length })
if (process.env.EXPORT_OUT && pngBytes.length) (await import('node:fs')).writeFileSync(process.env.EXPORT_OUT, pngBytes)
const svg = await a.tool('export_board', { board: boardId, format: 'svg' })
const svgText = svg.result?.content?.find((c) => c.type === 'resource')?.resource?.text ?? ''
check(svgText.startsWith('<svg') && svgText.includes('Exported note'), 'export_board returns an SVG with the note’s text', svgText.slice(0, 120))

// Privacy: Alice makes the board private; Bob's agent can't see or read it.
await fetch(`${ORIGIN}/api/boards/${boardId}/access`, { method: 'PUT', headers: { ...bridgeHeaders, 'x-bridge-as': JSON.stringify({ id: 'dev:alice@example.test' }), 'content-type': 'application/json' }, body: JSON.stringify({ userId: '*', role: 'none' }) })
const bob = browser()
await signInDev(bob, 'bob@example.test')
const bobConn = await connect(bob, { clientId: reg.client_id })
const bm = mcp(bobConn.tokens?.access_token)
const bobList = await bm.tool('list_boards', {})
check(!bobList.isError && !bobList.data?.boards?.some((b) => b.id === boardId), 'Bob’s agent doesn’t list Alice’s private board', bobList.data)
const bobRead = await bm.tool('read_board', { board: boardId })
check(bobRead.isError && /no access/i.test(bobRead.text ?? ''), 'Bob’s agent can’t read it', bobRead.text)
check((await bm.tool('export_board', { board: boardId })).isError, 'Bob’s agent can’t export it')
const bobComment = await bm.tool('comment', { board: boardId, text: 'sneaky' })
check(bobComment.isError, 'Bob’s agent can’t comment on it', bobComment.text)
check(!(await a.tool('read_board', { board: boardId })).isError, 'Alice’s agent still can')

// Tokens: a bad one is refused; refresh rotates; a reused refresh token is refused.
check((await mcp('nope').call('tools/list')).status === 401, 'a made-up token is refused')
const refresh = async (rt) => (await fetch(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, client_id: reg.client_id, resource: `${ORIGIN}/mcp` }) })).json()
const r1 = await refresh(at.refresh_token)
check(Boolean(r1.access_token) && r1.refresh_token !== at.refresh_token, 'refreshing gives a new access token and a new refresh token', r1)
check(!(await mcp(r1.access_token).tool('list_boards', {})).isError, 'the refreshed token works')
const reused = await refresh(at.refresh_token)
check(reused.error === 'invalid_grant', 'reusing an old refresh token is refused', reused)
check((await mcp(r1.access_token).call('tools/list')).status === 401, '...and ends that whole connection (stolen-token protection)')

// A token's resource is checked: the MCP endpoint refuses one made for elsewhere.
const wrongResource = await (async () => {
	const b = browser()
	await signInDev(b, 'carol@example.test')
	const verifier = b64url(randomBytes(32))
	const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', scope: 'boards', resource: 'https://elsewhere.example/mcp' })
	const res = await b.go(`/oauth/authorize?${q}`)
	return res.headers.get('location') ?? ''
})()
check(/error=invalid_target/.test(wrongResource), 'a token for another resource can’t be requested', wrongResource)

// Acting as people never changes how tldraw office names them.
const { people } = await (await fetch(`${ORIGIN}/api/people`, { headers: bridgeHeaders })).json()
check(people.find((p) => p.id === 'dev:alice@example.test')?.name === 'Alice Test' && people.find((p) => p.id === 'dev:bob@example.test')?.name === 'Bob Test', 'people keep their names', people)

// /linear lists your agents; only you can disconnect yours, and that ends its access at once.
const bobPage = await (await bob.go('/linear')).text()
const grantId = /name="grantId" value="([^"]+)"/.exec(bobPage)?.[1]
check(bobPage.includes('Claude Code (test)') && Boolean(grantId) && bobPage.includes('claude mcp add --transport http tldraw-office http://localhost:3333/mcp'), '/linear shows how to connect, and lists Bob’s agent')
const form = (b, id) => b.go('/linear/agents/disconnect', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN }, body: `grantId=${encodeURIComponent(id ?? '')}` })
await form(alice, grantId)
check(!(await bm.tool('list_boards', {})).isError, 'Alice can’t disconnect Bob’s agent')
await form(bob, grantId)
check((await bm.call('tools/list')).status === 401, 'Bob disconnecting his agent ends its access at once')
check(!(await (await bob.go('/linear')).text()).includes('name="grantId"'), '...and it’s gone from his list')

console.log(process.exitCode ? '\nSome checks FAILED' : '\nAll checks passed')
