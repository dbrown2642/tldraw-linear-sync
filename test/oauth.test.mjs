// Tests for the production pieces: webhook verification, app tokens, sign-in with Linear.
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { buildSchema, parse, validate } from 'graphql'
import { Linear } from '../src/linear.mjs'
import { PendingAuth } from '../src/linear-oauth.mjs'
import { afterSignIn, linearSignIn, safeReturnTo } from '../src/linear-signin.mjs'
import { verifyWebhook } from '../src/web.mjs'

const sign = (secret, body) => createHmac('sha256', secret).update(body).digest('hex')

describe('webhook verification', () => {
	const secret = 's3cret'
	const body = JSON.stringify({ type: 'Comment', action: 'create', webhookTimestamp: 1_000_000, data: { id: 'c1' } })
	it('accepts a correctly signed, recent delivery', () => {
		assert.equal(verifyWebhook(secret, body, { 'linear-signature': sign(secret, body) }, 1_000_000 + 5_000)?.data.id, 'c1')
	})
	it('refuses a wrong signature', () => assert.equal(verifyWebhook(secret, body, { 'linear-signature': sign('other', body) }, 1_000_000), null))
	it('refuses a modified body', () => assert.equal(verifyWebhook(secret, body.replace('c1', 'c2'), { 'linear-signature': sign(secret, body) }, 1_000_000), null))
	it('refuses an old delivery (replay)', () => assert.equal(verifyWebhook(secret, body, { 'linear-signature': sign(secret, body) }, 1_000_000 + 61_000), null))
	it('refuses a missing signature', () => assert.equal(verifyWebhook(secret, body, {}, 1_000_000), null))
})

describe('app tokens', () => {
	const ok = (data) => new Response(JSON.stringify({ data }), { status: 200 })
	it('refreshes shortly before expiry, once even when called in parallel, and saves the new pair', async () => {
		let refreshes = 0
		const saved = []
		const credential = {
			tokens: { accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() + 60_000, scope: 'read' },
			refresh: async (rt) => {
				refreshes++
				assert.equal(rt, 'r1')
				await new Promise((r) => setTimeout(r, 20))
				return { accessToken: 'new', refreshToken: 'r2', expiresAt: Date.now() + 86_400_000, scope: 'read' }
			},
			onRefresh: (t) => saved.push(t),
		}
		const auth = []
		globalThis.fetch = async (_url, init) => {
			auth.push(init.headers.authorization)
			return ok({ teams: { nodes: [], pageInfo: {} } })
		}
		const l = new Linear(credential, { url: 'http://x' })
		await Promise.all([l.teams(), l.teams(), l.teams()])
		assert.equal(refreshes, 1)
		assert.deepEqual(saved.map((t) => t.refreshToken), ['r2'])
		assert.ok(auth.every((a) => a === 'Bearer new'))
	})
	it('on 401, refreshes once and retries', async () => {
		let calls = 0
		globalThis.fetch = async (_url, init) => {
			calls++
			if (init.headers.authorization === 'Bearer stale') return new Response('{}', { status: 401 })
			return ok({ teams: { nodes: [], pageInfo: {} } })
		}
		const credential = {
			tokens: { accessToken: 'stale', refreshToken: 'r', expiresAt: Date.now() + 86_400_000, scope: '' },
			refresh: async () => ({ accessToken: 'fresh', refreshToken: 'r2', expiresAt: Date.now() + 86_400_000, scope: '' }),
			onRefresh: () => {},
		}
		await new Linear(credential, { url: 'http://x' }).teams()
		assert.equal(calls, 2)
	})
	it('reports an expired or revoked refresh token as an authentication error (reconnect needed)', async () => {
		globalThis.fetch = async () => new Response('{}', { status: 200 })
		const credential = {
			tokens: { accessToken: 'a', refreshToken: 'dead', expiresAt: Date.now() - 1, scope: '' },
			refresh: async () => {
				const e = new Error('invalid_grant')
				e.status = 401
				throw e
			},
			onRefresh: () => {},
		}
		await assert.rejects(new Linear(credential, { url: 'http://x' }).teams(), (e) => e.isAuth === true && /Reconnect Linear/.test(e.message))
	})
	it('sends createAsUser only when connected as an app', async () => {
		const inputs = []
		globalThis.fetch = async (_url, init) => {
			inputs.push(JSON.parse(init.body).variables.input)
			return ok({ commentCreate: { comment: {} } })
		}
		await new Linear('lin_api_x', { url: 'http://x' }).createComment({ id: '1', issueId: 'i', body: 'b', createAsUser: 'Alice' })
		const app = { tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 86_400_000, scope: '' }, refresh: async () => ({}), onRefresh: () => {} }
		await new Linear(app, { url: 'http://x' }).createComment({ id: '2', issueId: 'i', body: 'b', createAsUser: 'Alice' })
		assert.equal(inputs[0].createAsUser, undefined)
		assert.equal(inputs[1].createAsUser, 'Alice')
	})
})

describe('pending authorizations', () => {
	it('work once', () => {
		const p = new PendingAuth()
		const { state } = p.start({ personId: 'a' })
		assert.equal(p.take(state)?.personId, 'a')
		assert.equal(p.take(state), null)
	})
	it('expire', () => {
		const p = new PendingAuth(-1)
		const { state } = p.start({})
		assert.equal(p.take(state), null)
	})
})

describe('sign in with Linear', () => {
	const env = { LINEAR_CLIENT_ID: 'id', LINEAR_CLIENT_SECRET: 'secret', LINEAR_TOKEN_URL: 'http://x/token', LINEAR_AUTHORIZE_URL: 'http://x/authorize' }
	const flow = async (orgKey, { active = true } = {}) => {
		globalThis.fetch = async (url) =>
			String(url).endsWith('/token')
				? new Response(JSON.stringify({ access_token: 't', expires_in: 60 }))
				: new Response(JSON.stringify({ data: { viewer: { name: 'Alice', email: 'Alice@X.test', active }, organization: { urlKey: orgKey } } }))
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env })
		const start = await signin.middleware({ request: new Request('http://office/login?returnTo=/f/b1'), origin: 'http://office', signIn: () => null })
		const state = new URL(start.headers.get('location')).searchParams.get('state')
		let signedIn = null
		const res = await signin.middleware({
			request: new Request(`http://office/login/callback?code=c&state=${state}`, { headers: { cookie: `linear_signin_state=${state}` } }),
			origin: 'http://office',
			signIn: (person, returnTo) => ((signedIn = { person, returnTo }), new Response(null, { status: 302 })),
		})
		return { res, signedIn }
	}
	it('signs in a member of the workspace by lower-cased email, and returns them where they were', async () => {
		const { signedIn } = await flow('acme')
		assert.deepEqual(signedIn, { person: { provider: 'linear', userId: 'alice@x.test', name: 'Alice' }, returnTo: '/f/b1' })
	})
	it('names people by their Linear username when they have one', async () => {
		globalThis.fetch = async (url) =>
			String(url).endsWith('/token')
				? new Response(JSON.stringify({ access_token: 't', expires_in: 60 }))
				: new Response(JSON.stringify({ data: { viewer: { name: 'Alice Long', displayName: 'alice', email: 'a@x.test', active: true }, organization: { urlKey: 'acme' } } }))
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env, deviceReportPath: '/linear/device' })
		const start = await signin.middleware({ request: new Request('http://office/login?returnTo=/f/b1'), origin: 'http://office', signIn: () => null })
		const state = new URL(start.headers.get('location')).searchParams.get('state')
		let named = null
		const res = await signin.middleware({
			request: new Request(`http://office/login/callback?code=c&state=${state}`, { headers: { cookie: `linear_signin_state=${state}` } }),
			origin: 'http://office',
			signIn: (person) => ((named = person.name), new Response(null, { status: 302, headers: { location: 'http://office/f/b1', 'set-cookie': 'tldraw_session=s; Path=/; HttpOnly' } })),
		})
		assert.equal(named, 'alice')
		// The page after sign-in keeps the session cookie, names the browser, reports it, and continues.
		assert.equal(res.status, 200)
		assert.equal(res.headers.get('set-cookie'), 'tldraw_session=s; Path=/; HttpOnly')
		const html = await res.text()
		assert.match(html, /editor\.name = "alice"/)
		assert.match(html, /const report = "\/linear\/device"/)
		assert.match(html, /location\.replace\("http:\/\/office\/f\/b1"\)/)
	})
	it('escapes the name in the page after sign-in', async () => {
		const res = afterSignIn(new Response(null, { status: 302, headers: { location: '/' } }), '</script><b>', null)
		const html = await res.text()
		assert.ok(!html.includes('</script><b>'))
		assert.match(html, /const report = null/)
	})
	it('passes on a sign-in response that isn’t a redirect', () => {
		const r = new Response('no', { status: 403 })
		assert.equal(afterSignIn(r, 'x', null), r)
	})
	it('refuses members of other workspaces', async () => {
		const { res, signedIn } = await flow('other')
		assert.equal(signedIn, null)
		assert.equal(res.status, 403)
	})
	it('refuses deactivated accounts', async () => {
		const { res, signedIn } = await flow('acme', { active: false })
		assert.equal(signedIn, null)
		assert.equal(res.status, 403)
	})
	it('refuses a callback opened in a different browser (login CSRF)', async () => {
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env })
		const start = await signin.middleware({ request: new Request('http://office/login'), origin: 'http://office', signIn: () => null })
		const state = new URL(start.headers.get('location')).searchParams.get('state')
		let signedIn = false
		const res = await signin.middleware({ request: new Request(`http://office/login/callback?code=c&state=${state}`), origin: 'http://office', signIn: () => ((signedIn = true), new Response()) })
		assert.equal(res.status, 400)
		assert.equal(signedIn, false)
	})
	it('only returns people to paths on this server', () => {
		assert.equal(safeReturnTo('/f/abc?d=s1'), '/f/abc?d=s1')
		for (const bad of ['//evil.test', '/\\evil.test', '/\t/evil.test', 'https://evil.test', 'evil', '/ok\nx', null]) assert.equal(safeReturnTo(bad), '/', String(bad))
	})
	it('refuses Linear guest accounts', async () => {
		globalThis.fetch = async (url) =>
			String(url).endsWith('/token')
				? new Response(JSON.stringify({ access_token: 't', expires_in: 60 }))
				: new Response(JSON.stringify({ data: { viewer: { name: 'G', email: 'g@x.test', active: true, guest: true }, organization: { urlKey: 'acme' } } }))
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env })
		const start = await signin.middleware({ request: new Request('http://office/login'), origin: 'http://office', signIn: () => null })
		const state = new URL(start.headers.get('location')).searchParams.get('state')
		const res = await signin.middleware({ request: new Request(`http://office/login/callback?code=c&state=${state}`, { headers: { cookie: `linear_signin_state=${state}` } }), origin: 'http://office', signIn: () => new Response() })
		assert.equal(res.status, 403)
	})
	it('with onTokens, asks to comment as the person and hands their tokens over', async () => {
		let asked = null
		globalThis.fetch = async (url) =>
			String(url).endsWith('/token')
				? new Response(JSON.stringify({ access_token: 't', refresh_token: 'r', expires_in: 60, scope: ['read', 'comments:create'] }))
				: new Response(JSON.stringify({ data: { viewer: { name: 'Alice', email: 'Alice@X.test', active: true }, organization: { urlKey: 'acme' } } }))
		const got = []
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env, onTokens: async (person, tokens) => void got.push({ person, tokens }) })
		const start = await signin.middleware({ request: new Request('http://office/login'), origin: 'http://office', signIn: () => null })
		asked = new URL(start.headers.get('location')).searchParams.get('scope')
		const state = new URL(start.headers.get('location')).searchParams.get('state')
		let signedIn = false
		await signin.middleware({ request: new Request(`http://office/login/callback?code=c&state=${state}`, { headers: { cookie: `linear_signin_state=${state}` } }), origin: 'http://office', signIn: () => ((signedIn = true), new Response()) })
		assert.equal(asked, 'read,comments:create')
		assert.equal(signedIn, true)
		assert.deepEqual(got.map((g) => [g.person.email, g.tokens.accessToken, g.tokens.refreshToken]), [['alice@x.test', 't', 'r']])
	})
	it('still signs the person in when handing the tokens over fails', async () => {
		globalThis.fetch = async (url) =>
			String(url).endsWith('/token')
				? new Response(JSON.stringify({ access_token: 't', expires_in: 60, scope: 'read comments:create' }))
				: new Response(JSON.stringify({ data: { viewer: { name: 'Alice', email: 'a@x.test', active: true }, organization: { urlKey: 'acme' } } }))
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env, onTokens: async () => { throw new Error('bridge down') } })
		const start = await signin.middleware({ request: new Request('http://office/login'), origin: 'http://office', signIn: () => null })
		const state = new URL(start.headers.get('location')).searchParams.get('state')
		let signedIn = false
		const orig = console.error
		console.error = () => {}
		await signin.middleware({ request: new Request(`http://office/login/callback?code=c&state=${state}`, { headers: { cookie: `linear_signin_state=${state}` } }), origin: 'http://office', signIn: () => ((signedIn = true), new Response()) })
		console.error = orig
		assert.equal(signedIn, true)
	})
	it('refuses a callback with an unknown state', async () => {
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env })
		const res = await signin.middleware({ request: new Request('http://office/login/callback?code=c&state=forged'), origin: 'http://office', signIn: () => null })
		assert.equal(res.status, 400)
	})
	it('leaves other requests alone', async () => {
		const signin = linearSignIn({ workspace: 'acme', apiUrl: 'http://x/graphql', env })
		assert.equal(await signin.middleware({ request: new Request('http://office/f/b1'), origin: 'http://office', signIn: () => null }), null)
	})
})

describe('Linear queries outside the client', () => {
	it('the sign-in query is valid', () => {
		const schema = buildSchema(readFileSync(new URL('./fixtures/linear-schema.graphql', import.meta.url), 'utf8'), { assumeValidSDL: true })
		const src = readFileSync(new URL('../src/linear-signin.mjs', import.meta.url), 'utf8')
		const query = /query: '(query SignInViewer[^']+)'/.exec(src)[1]
		assert.deepEqual(validate(schema, parse(query)).map((e) => e.message), [])
	})
})
