// A fake Linear for tests: the GraphQL operations the bridge sends, OAuth (authorize page, token
// endpoint with PKCE and rotating refresh tokens), and signed webhooks.
//
// Test-only endpoints:
//   GET  /_mock/comments                          everything recorded
//   POST /_mock/comment  {issue, body, parentId?, userEmail}   a comment made in Linear
//   POST /_mock/describe {issue, description}     edit an issue description
// Environment: MOCK_PORT (3399), MOCK_CLIENT_ID / MOCK_CLIENT_SECRET (mock-client / mock-secret),
// MOCK_TOKEN_TTL seconds (86399), MOCK_WEBHOOK_URL and MOCK_WEBHOOK_SECRET (webhooks off if unset).
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

const env = process.env
const CLIENT_ID = env.MOCK_CLIENT_ID ?? 'mock-client'
const CLIENT_SECRET = env.MOCK_CLIENT_SECRET ?? 'mock-secret'
const TOKEN_TTL = Number(env.MOCK_TOKEN_TTL ?? 86399)

const org = { name: 'Acme (mock)', urlKey: 'acme' }
const users = [
	{ id: 'u-alice', name: 'Alice Test', displayName: 'alice', email: 'alice@example.test', active: true },
	{ id: 'u-bob', name: 'Bob Test', displayName: 'bob', email: 'bob@example.test', active: true },
	{ id: 'u-dana', name: 'Dana Linear-only', displayName: 'dana', email: 'dana@example.test', active: true },
].map((u) => ({ ...u, url: `https://linear.app/${org.urlKey}/profiles/${u.displayName}`, avatarUrl: `https://avatars.example.test/${u.displayName}.png` }))
const appUser = { id: 'u-app', name: 'tldraw (mock app)', displayName: 'tldraw', email: null, active: true }
const teams = [{ id: 't-eng', key: 'ENG', name: 'Engineering' }]
const issues = [1, 2, 3].map((n) => ({ id: `i-eng-${n}`, identifier: `ENG-${n}`, title: `Mock ticket ${n}`, url: `https://linear.app/acme/issue/ENG-${n}` }))
const issueOf = (id) => issues.find((i) => i.id === id)
const comments = []
const attachments = []
const reactions = [] // { id, commentId, emoji, createdAt, user: { id, email } }
const calls = []
const codes = new Map() // code -> { email, actor, scope, challenge, redirectUri }
const tokens = new Map() // access token -> { email, actor, scope, expires }
const refreshes = new Map() // refresh token -> { email, actor, scope }
let appInstalled = false

const empty = { hasNextPage: false, endCursor: null }
const handlers = {
	Viewer: (_, who) => ({ viewer: who, organization: org }),
	SignInViewer: (_, who) => ({ viewer: who, organization: org }),
	Teams: () => ({ teams: { nodes: teams, pageInfo: empty } }),
	Users: () => ({ users: { nodes: users, pageInfo: empty } }),
	Issue: ({ key, number }) => ({ issues: { nodes: issues.filter((i) => i.identifier === `${key}-${number}`) } }),
	CommentExists: ({ id }) => ({ comments: { nodes: comments.filter((c) => c.id === id) } }),
	CommentReactions: ({ ids }) => ({
		comments: { nodes: comments.filter((c) => ids.includes(c.id)).map((c) => ({ id: c.id, reactions: reactions.filter((r) => r.commentId === c.id).map(({ commentId, ...r }) => r) })), pageInfo: empty },
	}),
	ReactionCreate: ({ input }, who) => {
		// Like Linear: reacting needs the full `write` scope, even for people.
		if (who === appUser || !who.scope?.split(',').includes('write')) throw Object.assign(new Error('Invalid scope: `write` required'), { code: 'FORBIDDEN' })
		if (!comments.some((c) => c.id === input.commentId)) throw new Error('Entity not found: Comment')
		if (reactions.some((r) => r.id === input.id)) throw new Error('Reaction with this id already exists')
		const r = { id: input.id ?? randomUUID(), commentId: input.commentId, emoji: input.emoji, createdAt: new Date().toISOString(), user: { id: who.id, email: who.email } }
		reactions.push(r)
		deliver('Reaction', 'create', { id: r.id, emoji: r.emoji, commentId: r.commentId, userId: who.id })
		return { reactionCreate: { success: true } }
	},
	ReactionDelete: ({ id }, who) => {
		const i = reactions.findIndex((r) => r.id === id)
		if (i < 0) throw new Error('Entity not found: Reaction')
		if (reactions[i].user.email !== who.email || !who.scope?.split(',').includes('write')) throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN' })
		const [r] = reactions.splice(i, 1)
		deliver('Reaction', 'remove', { id: r.id, emoji: r.emoji, commentId: r.commentId, userId: who.id })
		return { reactionDelete: { success: true } }
	},
	CommentById: ({ id }) => ({ comments: { nodes: comments.filter((c) => c.id === id) } }),
	Comments: ({ ids, since }) => ({
		comments: { nodes: comments.filter((c) => ids.includes(c.issue.id) && c.createdAt > since).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), pageInfo: empty },
	}),
	BoardLinks: ({ prefix, since }) => ({
		attachments: { nodes: attachments.filter((a) => a.url.startsWith(prefix) && a.createdAt > since).map((a) => ({ ...a, issue: issueOf(a.issueId) })), pageInfo: empty },
		issues: { nodes: issues.filter((i) => i.description?.includes(prefix) && i.updatedAt > since), pageInfo: empty },
		comments: { nodes: comments.filter((c) => c.body.includes(prefix) && c.createdAt > since).map((c) => ({ ...c, issue: issueOf(c.issue.id) })), pageInfo: empty },
	}),
	AttachmentCreate: ({ input }, who) => {
		const existing = attachments.find((a) => a.issueId === input.issueId && a.url === input.url)
		if (existing) Object.assign(existing, input)
		else attachments.push({ ...input, id: randomUUID(), createdAt: new Date().toISOString(), creator: { email: who.email } })
		return { attachmentCreate: { success: true } }
	},
	CommentCreate: ({ input }, who) => {
		if (comments.some((c) => c.id === input.id)) throw new Error('Comment with this id already exists')
		if (input.parentId && !comments.some((c) => c.id === input.parentId)) throw new Error('Parent comment not found')
		if (input.createAsUser && who !== appUser) throw new Error('createAsUser requires an app actor')
		if (who.scope && !/comments:create|write/.test(who.scope) && who !== appUser) throw Object.assign(new Error('Insufficient scope'), { code: 'FORBIDDEN' })
		const c = add({ id: input.id, issueId: input.issueId, body: input.body, parentId: input.parentId, user: who, createAsUser: input.createAsUser, displayIconUrl: input.displayIconUrl, subscribed: !input.doNotSubscribeToIssue })
		return { commentCreate: { success: true, comment: { id: c.id, url: `https://linear.app/acme/comment/${c.id}` } } }
	},
}

function add({ id = randomUUID(), issueId, body, parentId, user, createAsUser, displayIconUrl, subscribed }) {
	const c = {
		id, body, createdAt: new Date().toISOString(), parent: parentId ? { id: parentId } : null, issue: { id: issueId },
		user: { id: user.id, name: user.name, email: user.email }, ...(createAsUser && { createAsUser, displayIconUrl }), ...(subscribed && { subscribed }),
	}
	comments.push(c)
	sendWebhook(c)
	return c
}

function sendWebhook(c) {
	deliver('Comment', 'create', { id: c.id, body: c.body, issueId: c.issue.id, parentId: c.parent?.id, userId: c.user.id, createdAt: c.createdAt })
}

function deliver(type, action, data) {
	if (!env.MOCK_WEBHOOK_URL || !env.MOCK_WEBHOOK_SECRET || !appInstalled) return
	const body = JSON.stringify({ action, type, createdAt: new Date().toISOString(), webhookTimestamp: Date.now(), data })
	const signature = createHmac('sha256', env.MOCK_WEBHOOK_SECRET).update(body).digest('hex')
	fetch(env.MOCK_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', 'linear-signature': signature, 'linear-event': type, 'linear-delivery': randomUUID() }, body }).catch(() => {})
}

/** Who a request is from: the personal API key is Alice's; OAuth tokens are whoever approved. */
function identify(authorization = '') {
	if (authorization === 'lin_api_mock') return users[0]
	const t = tokens.get(authorization.replace(/^Bearer /, ''))
	if (!t || t.expires < Date.now()) return null
	if (t.actor === 'app') return appUser
	const u = users.find((x) => x.email === t.email)
	return u && { ...u, scope: t.scope }
}

function issueTokens(email, actor, scope = 'read') {
	const access = `tok-${randomUUID()}`
	const refresh = `ref-${randomUUID()}`
	tokens.set(access, { email, actor, scope, expires: Date.now() + TOKEN_TTL * 1000 })
	refreshes.set(refresh, { email, actor, scope })
	if (actor === 'app') appInstalled = true
	return { access_token: access, token_type: 'Bearer', expires_in: TOKEN_TTL, scope: scope.split(','), refresh_token: refresh }
}

const esc = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const server = createServer((req, res) => {
	let s = ''
	req.on('data', (d) => (s += d))
	req.on('end', () => {
		const url = new URL(req.url ?? '/', 'http://mock')
		const json = (status, body) => {
			res.writeHead(status, { 'content-type': 'application/json' })
			res.end(JSON.stringify(body))
		}
		if (url.pathname === '/_mock/comments') return json(200, { comments, calls, attachments, reactions })
		// Test control: { commentId, userEmail, emoji } adds a reaction; { id } with ?remove removes one.
		if (url.pathname === '/_mock/reaction') {
			const b = JSON.parse(s || '{}')
			if (url.searchParams.has('remove')) {
				const i = reactions.findIndex((r) => r.id === b.id)
				if (i < 0) return json(404, {})
				const [r] = reactions.splice(i, 1)
				deliver('Reaction', 'remove', { id: r.id, emoji: r.emoji, commentId: r.commentId, userId: r.user.id })
				return json(200, r)
			}
			const u = users.find((x) => x.email === b.userEmail)
			const r = { id: randomUUID(), commentId: b.commentId, emoji: b.emoji, createdAt: new Date().toISOString(), user: { id: u.id, email: u.email } }
			reactions.push(r)
			deliver('Reaction', 'create', { id: r.id, emoji: r.emoji, commentId: r.commentId, userId: u.id })
			return json(200, r)
		}
		if (url.pathname === '/_mock/comment') {
			const b = JSON.parse(s)
			const issue = issues.find((i) => i.identifier === b.issue)
			return json(200, add({ issueId: issue.id, body: b.body, parentId: b.parentId, user: users.find((u) => u.email === b.userEmail) }))
		}
		if (url.pathname === '/_mock/describe') {
			const b = JSON.parse(s)
			const issue = issues.find((i) => i.identifier === b.issue)
			Object.assign(issue, { description: b.description, updatedAt: new Date().toISOString() })
			return json(200, issue)
		}
		if (url.pathname === '/oauth/authorize') {
			const q = url.searchParams
			if (q.get('client_id') !== CLIENT_ID || q.get('code_challenge_method') !== 'S256') return json(400, { error: 'invalid_request' })
			const choices = users.filter((u) => u.id !== 'u-dana').map((u) => {
				const code = randomUUID()
				codes.set(code, { email: u.email, actor: q.get('actor') ?? 'user', scope: q.get('scope') ?? 'read', challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri') })
				const back = new URL(q.get('redirect_uri') ?? '')
				back.search = new URLSearchParams({ code, state: q.get('state') ?? '' }).toString()
				return `<li><a href="${esc(back)}">Approve as ${esc(u.name)}</a></li>`
			})
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
			return res.end(`<!doctype html><title>Mock Linear: authorize</title><h1>Authorize (${esc(q.get('actor') ?? 'user')}, scopes ${esc(q.get('scope'))})</h1><ul>${choices.join('')}</ul>`)
		}
		if (url.pathname === '/oauth/token') {
			const f = new URLSearchParams(s)
			if (f.get('client_id') !== CLIENT_ID || f.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client' })
			if (f.get('grant_type') === 'authorization_code') {
				const c = codes.get(f.get('code') ?? '')
				codes.delete(f.get('code') ?? '')
				const verified = c && createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === c.challenge
				if (!verified || c.redirectUri !== f.get('redirect_uri')) return json(400, { error: 'invalid_grant' })
				return json(200, issueTokens(c.email, c.actor, c.scope))
			}
			if (f.get('grant_type') === 'refresh_token') {
				const r = refreshes.get(f.get('refresh_token') ?? '')
				refreshes.delete(f.get('refresh_token') ?? '') // rotated: each refresh token works once
				if (!r) return json(400, { error: 'invalid_grant' })
				return json(200, issueTokens(r.email, r.actor, r.scope))
			}
			return json(400, { error: 'unsupported_grant_type' })
		}
		const { operationName, variables } = JSON.parse(s || '{}')
		calls.push(operationName)
		const who = identify(req.headers.authorization)
		if (!who) return json(401, { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR' } }] })
		const handler = handlers[operationName]
		if (!handler) return json(400, { errors: [{ message: `mock: unknown operation ${operationName}` }] })
		try {
			json(200, { data: handler(variables ?? {}, who) })
		} catch (e) {
			json(200, { errors: [{ message: e.message, ...(e.code && { extensions: { code: e.code } }) }] })
		}
	})
})
server.listen(Number(env.MOCK_PORT ?? 3399), '127.0.0.1', () => console.log('mock Linear on', server.address().port))
