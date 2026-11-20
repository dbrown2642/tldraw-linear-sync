// A fake Linear GraphQL API for tests. Speaks only the operations src/linear.mjs sends.
// Extra endpoints: GET /_mock/comments, POST /_mock/comment {issue, body, parentId?, userEmail},
// POST /_mock/describe {issue, description}.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

const org = { name: 'Acme (mock)', urlKey: 'acme' }
const users = [
	{ id: 'u-alice', name: 'Alice Test', displayName: 'alice', email: 'alice@example.test', active: true },
	{ id: 'u-bob', name: 'Bob Test', displayName: 'bob', email: 'bob@example.test', active: true },
	{ id: 'u-dana', name: 'Dana Linear-only', displayName: 'dana', email: 'dana@example.test', active: true },
].map((u) => ({ ...u, url: `https://linear.app/${org.urlKey}/profiles/${u.displayName}` }))
const viewer = users[0]
const teams = [{ id: 't-eng', key: 'ENG', name: 'Engineering' }]
const issues = [1, 2, 3].map((n) => ({ id: `i-eng-${n}`, identifier: `ENG-${n}`, title: `Mock ticket ${n}`, url: `https://linear.app/acme/issue/ENG-${n}` }))
const comments = []
const issueOf = (id) => issues.find((i) => i.id === id)
const attachments = [] // { issueId, url, title, subtitle, createdAt }
const calls = []

const handlers = {
	Viewer: () => ({ viewer, organization: org }),
	Teams: () => ({ teams: { nodes: teams, pageInfo: { hasNextPage: false } } }),
	Users: () => ({ users: { nodes: users, pageInfo: { hasNextPage: false } } }),
	Issue: ({ key, number }) => ({ issues: { nodes: issues.filter((i) => i.identifier === `${key}-${number}`) } }),
	CommentExists: ({ id }) => ({ comments: { nodes: comments.filter((c) => c.id === id) } }),
	Comments: ({ ids, since }) => ({
		comments: {
			nodes: comments.filter((c) => ids.includes(c.issue.id) && c.createdAt > since).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
			pageInfo: { hasNextPage: false, endCursor: null },
		},
	}),
	LinkAttachments: ({ prefix, since }) => ({
		attachments: {
			nodes: attachments.filter((a) => a.url.startsWith(prefix) && a.createdAt > since).map((a) => ({ ...a, issue: issueOf(a.issueId) })),
			pageInfo: { hasNextPage: false },
		},
	}),
	LinkDescriptions: ({ prefix, since }) => ({
		issues: { nodes: issues.filter((i) => i.description?.includes(prefix) && i.updatedAt > since), pageInfo: { hasNextPage: false } },
	}),
	LinkComments: ({ prefix, since }) => ({
		comments: {
			nodes: comments.filter((c) => c.body.includes(prefix) && c.createdAt > since).map((c) => ({ ...c, issue: issueOf(c.issue.id) })),
			pageInfo: { hasNextPage: false },
		},
	}),
	AttachmentCreate: ({ input }) => {
		const existing = attachments.find((a) => a.issueId === input.issueId && a.url === input.url)
		if (existing) Object.assign(existing, input)
		else attachments.push({ ...input, id: randomUUID(), createdAt: new Date().toISOString(), creator: { email: viewer.email } })
		return { attachmentCreate: { success: true } }
	},
	CommentCreate: ({ input }) => {
		if (comments.some((c) => c.id === input.id)) throw new Error('Comment with this id already exists')
		if (input.parentId && !comments.some((c) => c.id === input.parentId)) throw new Error('Parent comment not found')
		const c = add({ id: input.id, issueId: input.issueId, body: input.body, parentId: input.parentId, user: viewer })
		return { commentCreate: { success: true, comment: { id: c.id, url: `https://linear.app/acme/comment/${c.id}` } } }
	},
}
function add({ id = randomUUID(), issueId, body, parentId, user }) {
	const c = { id, body, createdAt: new Date().toISOString(), parent: parentId ? { id: parentId } : null, issue: { id: issueId }, user: { id: user.id, name: user.name, email: user.email } }
	comments.push(c)
	return c
}

const server = createServer((req, res) => {
	let s = ''
	req.on('data', (d) => (s += d))
	req.on('end', () => {
		const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
		if (req.url === '/_mock/comments') return json(200, { comments, calls, attachments })
		if (req.url === '/_mock/describe') {
			const b = JSON.parse(s)
			const issue = issues.find((i) => i.identifier === b.issue)
			Object.assign(issue, { description: b.description, updatedAt: new Date().toISOString() })
			return json(200, issue)
		}
		if (req.url === '/_mock/comment') {
			const b = JSON.parse(s)
			const issue = issues.find((i) => i.identifier === b.issue)
			return json(200, add({ issueId: issue.id, body: b.body, parentId: b.parentId, user: users.find((u) => u.email === b.userEmail) }))
		}
		const { operationName, variables } = JSON.parse(s || '{}')
		calls.push(operationName)
		if (req.headers.authorization !== 'lin_api_mock') return json(400, { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR' } }] })
		try {
			json(200, { data: handlers[operationName](variables ?? {}) })
		} catch (e) {
			json(200, { errors: [{ message: e.message }] })
		}
	})
})
server.listen(Number(process.env.MOCK_PORT ?? 3399), '127.0.0.1', () => console.log('mock Linear on', server.address().port))
