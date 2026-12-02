// Unit tests for the MCP endpoint's pieces: its sign-in storage, redirect policy, acting as a
// person, and the board readers. The whole flow is in dev/e2e-mcp.mjs. Run: npm test
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { bridgeHooks } from '../src/bridge-hooks.mjs'
import { redirectAllowed, sqliteAdapter } from '../src/mcp-auth.mjs'
import { agentName, boardIdFrom, mentionsIn, outline, overlaps, pageBoundsOf, readableShape, readableThreads, shapesOnPage } from '../src/mcp.mjs'
import { openStore } from '../src/store.mjs'

const tempDir = () => mkdtempSync(join(tmpdir(), 'mcp-test-'))

describe('sign-in storage (oidc-provider adapter)', () => {
	const setup = () => {
		let t = 1_000_000
		const store = openStore(join(tempDir(), 'bridge.sqlite'))
		const adapter = sqliteAdapter(store.db, () => t)
		return { adapter, tick: (ms) => (t += ms) }
	}
	it('stores, finds and expires records', async () => {
		const { adapter, tick } = setup()
		const codes = adapter('AuthorizationCode')
		await codes.upsert('c1', { accountId: 'linear:a@x', grantId: 'g1' }, 60)
		assert.equal((await codes.find('c1'))?.accountId, 'linear:a@x')
		tick(61_000)
		assert.equal(await codes.find('c1'), undefined)
	})
	it('lets a code be used once, even by two requests at once', async () => {
		const { adapter } = setup()
		const codes = adapter('AuthorizationCode')
		await codes.upsert('c1', { grantId: 'g1' }, 60)
		const results = await Promise.allSettled([codes.consume('c1'), codes.consume('c1')])
		assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
		assert.ok((await codes.find('c1'))?.consumed)
	})
	it('keeps models apart and revokes everything from a grant', async () => {
		const { adapter } = setup()
		await adapter('AccessToken').upsert('x', { grantId: 'g1' }, 3600)
		await adapter('RefreshToken').upsert('x', { grantId: 'g1' }, 3600)
		await adapter('RefreshToken').upsert('y', { grantId: 'g2' }, 3600)
		await adapter('AccessToken').revokeByGrantId('g1')
		assert.equal(await adapter('AccessToken').find('x'), undefined)
		assert.equal(await adapter('RefreshToken').find('x'), undefined)
		assert.ok(await adapter('RefreshToken').find('y'))
	})
	it('finds sessions by uid', async () => {
		const { adapter } = setup()
		await adapter('Session').upsert('s1', { uid: 'u1', accountId: 'a' }, 600)
		assert.equal((await adapter('Session').findByUid('u1'))?.accountId, 'a')
	})
})

describe('redirectAllowed', () => {
	const hosts = ['https://claude.ai/api/mcp/auth_callback']
	it('allows loopback http (the person’s own machine)', () => {
		for (const u of ['http://localhost:5555/callback', 'http://127.0.0.1:1/cb', 'http://[::1]:8080/cb']) assert.ok(redirectAllowed(u, hosts), u)
	})
	it('allows an app’s own URL scheme', () => {
		for (const u of ['cursor://anysphere.cursor-mcp/oauth/callback', 'vscode://vscode.github-authentication/did-authenticate', 'com.example.app:/cb']) assert.ok(redirectAllowed(u, hosts), u)
	})
	it('allows https only to listed addresses, exactly', () => {
		assert.ok(redirectAllowed('https://claude.ai/api/mcp/auth_callback', hosts))
		for (const u of ['https://claude.ai/other/page', 'https://claude.ai/api/mcp/auth_callback/x', 'https://claude.ai/api/mcp/auth_callback?next=x', 'https://claude.ai:8443/api/mcp/auth_callback']) assert.ok(!redirectAllowed(u, hosts), u)
		assert.ok(!redirectAllowed('https://evil.example/cb', hosts))
		assert.ok(!redirectAllowed('https://claude.ai.evil.example/cb', hosts))
	})
	it('refuses http to other hosts, plain schemes and junk', () => {
		for (const u of ['http://evil.example/cb', 'http://localhost.evil.example/cb', 'javascript:alert(1)', 'data:text/html,x', 'blob:https://x.test/1', 'file:///etc/passwd', 'not a url', '']) assert.ok(!redirectAllowed(u, hosts), u)
	})
})

describe('acting as a person (bridgeHooks getUser)', () => {
	const setup = () => {
		const dataDir = tempDir()
		const db = new DatabaseSync(join(dataDir, 'server.sqlite'))
		db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE sessions (token_hash TEXT, kind TEXT, provider TEXT, user_id TEXT, name TEXT, created_at INTEGER, expires_at INTEGER, granted_by TEXT);`)
		db.prepare('INSERT INTO users VALUES (?, ?)').run('linear:dana@x.test', 'dana-old')
		db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('h', 'web', 'linear', 'dana@x.test', 'dana', 2, 9e15, null)
		db.prepare('INSERT INTO users VALUES (?, ?)').run('linear:eve@x.test', 'eve')
		db.close()
		const hooks = bridgeHooks({ dataDir, secret: 's3cret', provider: 'linear' })
		const ask = (headers, ip = '127.0.0.1') => hooks.getUser({ request: new Request('http://office/api/boards', { headers }), ip })
		return { ask }
	}
	const as = (id) => ({ 'x-bridge-secret': 's3cret', 'x-bridge-as': JSON.stringify({ id }) })
	it('acts as a signed-in person, under their latest sign-in name', () => {
		assert.deepEqual(setup().ask(as('linear:dana@x.test')), { provider: 'linear', userId: 'dana@x.test', name: 'dana' })
	})
	it('falls back to the name tldraw office kept', () => assert.equal(setup().ask(as('linear:eve@x.test'))?.name, 'eve'))
	it('refuses someone who never signed in', () => assert.equal(setup().ask(as('linear:nobody@x.test')), null))
	it('refuses another sign-in provider, and the bridge’s own id', () => {
		const { ask } = setup()
		assert.equal(ask(as('dev:dana@x.test')), null)
		assert.equal(ask(as('linear:linear-bridge')), null)
	})
	it('needs the secret, from this machine', () => {
		const { ask } = setup()
		assert.equal(ask({ ...as('linear:dana@x.test'), 'x-bridge-secret': 'wrong' }), null)
		assert.equal(ask(as('linear:dana@x.test'), '203.0.113.9'), null)
		assert.equal(ask({ 'x-bridge-as': JSON.stringify({ id: 'linear:dana@x.test' }) }), null)
	})
	it('without x-bridge-as, is the bridge', () => assert.equal(setup().ask({ 'x-bridge-secret': 's3cret' })?.userId, 'linear-bridge'))
})

describe('board readers', () => {
	it('parses board ids and links', () => {
		assert.equal(boardIdFrom('j2k3towoalkrgaweczl2eqop5y'), 'j2k3towoalkrgaweczl2eqop5y')
		assert.equal(boardIdFrom('https://office.example/f/abc123?d=v1.2.3.4'), 'abc123')
		assert.equal(boardIdFrom('https://office.example/f/abc123'), 'abc123')
		assert.equal(boardIdFrom('../../etc'), null)
		assert.equal(boardIdFrom(''), null)
	})
	it('names agents without colons', () => {
		assert.equal(agentName('Claude Code'), 'Claude Code')
		assert.equal(agentName('evil:name\nx'), 'evil name x')
		assert.equal(agentName(''), 'Agent')
	})
	const records = [
		{ id: 'page:a', typeName: 'page' },
		{ id: 'page:b', typeName: 'page' },
		{ id: 'shape:frame', typeName: 'shape', parentId: 'page:a' },
		{ id: 'shape:in', typeName: 'shape', parentId: 'shape:frame' },
		{ id: 'shape:other', typeName: 'shape', parentId: 'page:b' },
	]
	it('finds shapes on a page, including inside frames', () => {
		assert.deepEqual(shapesOnPage(records, 'page:a').map((s) => s.id), ['shape:frame', 'shape:in'])
	})
	it('adds plain text and leaves out drawing paths unless asked', () => {
		const draw = { id: 'shape:d', typeName: 'shape', type: 'draw', props: { segments: [{ path: 'AAAA' }], richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] } } }
		const out = readableShape(draw)
		assert.equal(out.text, 'hi')
		assert.match(out.props.segments, /1 freehand segment/)
		assert.deepEqual(readableShape(draw, { drawingPaths: true }).props.segments, [{ path: 'AAAA' }])
		assert.deepEqual(draw.props.segments, [{ path: 'AAAA' }], 'the record itself is unchanged')
	})
	it('returns live threads with their comments in order, as text', async () => {
		const body = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
		const threads = await readableThreads(
			[
				{ id: 't1', typeName: 'comment-thread', pageId: 'page:a', anchor: { type: 'point', x: 1, y: 2 }, createdAt: 1, resolved: null, isDeleted: false },
				{ id: 't2', typeName: 'comment-thread', pageId: 'page:a', createdAt: 2, isDeleted: true },
				{ id: 'c2', typeName: 'comment', threadId: 't1', authorId: 'u', createdAt: 5, body: body('second'), isDeleted: false },
				{ id: 'c1', typeName: 'comment', threadId: 't1', authorId: 'u', createdAt: 3, body: body('first'), isDeleted: false },
				{ id: 'c3', typeName: 'comment', threadId: 't1', authorId: 'u', createdAt: 4, body: body('gone'), isDeleted: true },
				{ id: 'r1', typeName: 'comment-reaction', commentId: 'c1', userId: 'u', emoji: '👍' },
			],
			async () => 'Dana'
		)
		assert.equal(threads.length, 1)
		assert.deepEqual(threads[0].comments.map((c) => [c.text, c.author]), [['first', 'Dana'], ['second', 'Dana']])
		assert.deepEqual(threads[0].comments[0].reactions, [{ emoji: '👍', userId: 'u' }])
	})
})

describe('outline', () => {
	const rt = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
	const records = [
		{ id: 'page:a', typeName: 'page' },
		{ id: 'shape:frame', typeName: 'shape', type: 'frame', parentId: 'page:a', x: 100, y: 1000, props: { w: 400, h: 300, name: 'Flow' } },
		{ id: 'shape:box', typeName: 'shape', type: 'geo', parentId: 'shape:frame', x: 10, y: 20, props: { geo: 'rectangle', w: 50, h: 40, richText: rt('Step 1'), color: 'red', dash: 'draw' } },
		{ id: 'shape:note', typeName: 'shape', type: 'note', parentId: 'page:a', x: 0, y: 0, props: { scale: 1, growY: 10, richText: rt('Goal') } },
		{ id: 'shape:arrow', typeName: 'shape', type: 'arrow', parentId: 'page:a', x: 5, y: 500, props: { richText: rt('') } },
		{ id: 'shape:img', typeName: 'shape', type: 'image', parentId: 'page:a', x: 0, y: 2000, props: { w: 10, h: 10, assetId: 'asset:1' } },
		{ id: 'asset:1', typeName: 'asset', props: { name: 'screenshot.png' } },
		{ id: 'binding:1', typeName: 'binding', type: 'arrow', fromId: 'shape:arrow', toId: 'shape:note', props: { terminal: 'start' } },
		{ id: 'binding:2', typeName: 'binding', type: 'arrow', fromId: 'shape:arrow', toId: 'shape:box', props: { terminal: 'end' } },
	]
	it('places shapes on the page through their parents', () => {
		const b = pageBoundsOf(records)
		assert.deepEqual(b.get('shape:box'), { x: 110, y: 1020, w: 50, h: 40 })
		assert.deepEqual(b.get('shape:note'), { x: 0, y: 0, w: 200, h: 210 })
		assert.deepEqual(b.get('shape:arrow'), { x: 5, y: 500 })
	})
	it('lists shapes top to bottom with text, arrow ends and image names, without styles', () => {
		const o = outline(records, shapesOnPage(records, 'page:a'))
		assert.deepEqual(o.map((s) => s.id), ['shape:note', 'shape:arrow', 'shape:frame', 'shape:box', 'shape:img'])
		assert.deepEqual(o[3], { id: 'shape:box', type: 'geo', parentId: 'shape:frame', bounds: { x: 110, y: 1020, w: 50, h: 40 }, geo: 'rectangle', color: 'red', text: 'Step 1' })
		assert.equal(o[2].text, 'Flow')
		assert.deepEqual([o[1].start, o[1].end], ['shape:note', 'shape:box'])
		assert.equal(o[1].text, undefined)
		assert.equal(o[4].asset, 'screenshot.png')
	})
	it('lists a group before its children when they start at the same place', () => {
		const recs = [
			{ id: 'page:a', typeName: 'page' },
			{ id: 'shape:child', typeName: 'shape', type: 'text', parentId: 'shape:group', x: 0, y: 0, props: {} },
			{ id: 'shape:group', typeName: 'shape', type: 'group', parentId: 'page:a', x: 10, y: 10, props: {} },
		]
		assert.deepEqual(outline(recs, shapesOnPage(recs, 'page:a')).map((s) => s.id), ['shape:group', 'shape:child'])
	})
	it('uses tldraw office’s measured bounds when given', () => {
		const o = outline(records, shapesOnPage(records, 'page:a'), { 'shape:arrow': { x: 5, y: 500, w: 300, h: 40 } })
		assert.deepEqual(o.find((s) => s.id === 'shape:arrow').bounds, { x: 5, y: 500, w: 300, h: 40 })
		assert.deepEqual(o.find((s) => s.id === 'shape:box').bounds, { x: 110, y: 1020, w: 50, h: 40 }, 'others fall back to estimates')
	})
	it('tells which shapes overlap an area', () => {
		const area = { x: 100, y: 1000, w: 100, h: 100 }
		assert.ok(overlaps({ x: 110, y: 1020, w: 50, h: 40 }, area))
		assert.ok(overlaps({ x: 150, y: 1050 }, area))
		assert.ok(!overlaps({ x: 0, y: 0, w: 50, h: 50 }, area))
	})
})

describe('mentionsIn', () => {
	it('lists each mentioned person once, with id and name', () => {
		const doc = { type: 'doc', content: [{ type: 'paragraph', content: [
			{ type: 'mention', attrs: { id: 'linear:bob@x.test', label: 'bob' } }, { type: 'text', text: ' and ' },
			{ type: 'mention', attrs: { id: 'linear:carol@x.test', label: 'carol' } }, { type: 'mention', attrs: { id: 'linear:bob@x.test', label: 'bob' } },
		] }] }
		assert.deepEqual(mentionsIn(doc), [{ id: 'linear:bob@x.test', label: 'bob' }, { id: 'linear:carol@x.test', label: 'carol' }])
		assert.deepEqual(mentionsIn(undefined), [])
	})
})
