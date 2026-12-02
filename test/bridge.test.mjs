// Scenario tests for the sync engine, with fake tldraw office, Linear and board connections.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Bridge, reactionCommentId, reactionRecordId } from '../src/bridge.mjs'
import { emojiForLinear, linearNameFor } from '../src/emoji.mjs'
import { openStore } from '../src/store.mjs'

const ORIGIN = 'https://office.test'
const BOARD = 'board1'
const ISSUE = { id: 'issue-1', identifier: 'ENG-1', title: 'Ticket', url: 'https://linear.app/x/issue/ENG-1' }
const body = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })

class FakeClient extends EventEmitter {
	constructor(records = []) {
		super()
		this.records = new Map(records.map((r) => [r.id, r]))
		this.isOpen = true
		this.pushed = []
		this.failPuts = 0
	}
	byType = (t) => [...this.records.values()].filter((r) => r.typeName === t)
	async connect() {}
	async put(records) {
		if (!this.isOpen) throw new Error('board connection is not open')
		if (this.failPuts-- > 0) throw new Error('connection closed (1006)')
		this.pushed.push(...records)
		for (const r of records) this.records.set(r.id, r)
		return { action: 'commit' }
	}
	async remove(ids) {
		for (const id of ids) this.records.delete(id)
		return { action: 'commit' }
	}
	close() {}
}

class FakeLinear {
	constructor() {
		this.comments = []
		this.failCreates = 0
		this.loseAnswers = 0
		this.links = []
	}
	async createComment(c) {
		if (this.failCreates-- > 0) throw new Error('Linear is down')
		if (c.parentId && !this.comments.some((x) => x.id === c.parentId)) throw new Error('parent not found')
		if (this.comments.some((x) => x.id === c.id)) throw new Error('id taken') // duplicate guard, like Linear
		this.comments.push(c)
		if (this.loseAnswers-- > 0) throw new Error('socket hang up') // it worked, but we never heard back
	}
	async commentExists(id) {
		return this.comments.some((c) => c.id === id)
	}
	async issue(key) {
		return key === 'ENG-1' ? ISSUE : null
	}
	async linksTo() {
		return this.links
	}
	async addBoardCard() {}
	async users() {
		return [{ email: 'alice@x.test', url: 'https://linear.app/x/profiles/alice', displayName: 'alice', name: 'Alice', avatarUrl: 'https://avatars.test/alice.png' }]
	}
	async teams() {
		return [{ key: 'ENG' }]
	}
	async commentsSince() {
		return []
	}
	reactions = new Map() // comment id -> reactions
	async reactionsOn(ids) {
		return new Map(ids.filter((id) => this.reactions.has(id)).map((id) => [id, this.reactions.get(id)]))
	}
}

function setup({ records = [], boardName = 'ENG-1 Board', everyone = 'editor', access = [], users = [] } = {}) {
	const store = openStore(join(mkdtempSync(join(tmpdir(), 'bridge-test-')), 'b.sqlite'))
	store.setJson('linear_account', { viewer: { email: 'poster@x.test' }, teams: [{ key: 'ENG' }], connectedBy: { id: 'dev:poster@x.test' } })
	const office = {
		headers: {},
		boards: async () => [{ boardId: BOARD, name: boardName, lastActiveAt: new Date().toISOString() }],
		board: async () => ({ schema: { serialized: {} } }),
		access: async () => ({ access, everyone }),
		directory: async () => ({ people: [{ id: 'dev:alice@x.test', name: 'Alice' }], users }),
		connections: async () => t.connections,
	}
	const t = { connections: [] }
	const linear = new FakeLinear()
	const client = new FakeClient([{ id: 'page:page', typeName: 'page', index: 'a1' }, ...records])
	let now = Date.now()
	const bridge = new Bridge({ store, office, makeLinear: () => linear, makeClient: () => client, now: () => now })
	bridge.lastPostAt = -Infinity
	Object.defineProperty(bridge, 'lastPostAt', { get: () => -Infinity, set: () => {} }) // no pacing in tests
	bridge.linear = linear
	bridge.origin = ORIGIN
	bridge.self = { id: 'dev:bridge', name: 'Linear' }
	bridge.kick = () => {} // tests decide when sending happens
	const drain = () => bridge.guard('drain', () => bridge.drain())
	return Object.assign(t, { store, office, linear, client, bridge, drain, tick: (ms) => (now += ms) })
}

const thread = (id, extra = {}) => ({ id, typeName: 'comment-thread', pageId: 'page:page', anchor: { type: 'point', x: 0, y: 0 }, createdBy: 'dev:alice@x.test', createdAt: 1, resolved: null, isDeleted: false, meta: {}, ...extra })
const comment = (id, threadId, createdAt, extra = {}) => ({ id, typeName: 'comment', threadId, pageId: 'page:page', authorId: 'dev:alice@x.test', createdAt, editedAt: null, body: body(id), isDeleted: false, meta: {}, ...extra })

describe('board -> Linear', () => {
	it('brings a newly linked board’s open threads over, first comment first, resolved ones left out', async () => {
		const t = setup({ records: [
			thread('comment-thread:open'), comment('comment:reply', 'comment-thread:open', 20), comment('comment:first', 'comment-thread:open', 10),
			thread('comment-thread:done', { resolved: { at: 1, by: 'x' } }), comment('comment:old', 'comment-thread:done', 5),
		] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10)) // let the board connect
		await t.drain()
		await t.drain()
		assert.deepEqual(t.linear.comments.map((c) => c.body.split('\n').at(-1)), ['comment:first', '**Alice:** comment:reply'])
		assert.equal(t.linear.comments[1].parentId, t.linear.comments[0].id)
		assert.equal(t.linear.comments[0].issueId, ISSUE.id)
	})

	it('doesn’t post twice when Linear saved the comment but the answer was lost', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		t.linear.loseAnswers = 1
		await t.drain()
		assert.equal(t.linear.comments.length, 1)
		assert.equal(t.store.comment('comment:a').status, 'done')
	})

	it('keeps retrying while Linear is down, then delivers exactly once', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		t.linear.failCreates = 3
		for (let i = 0; i < 4; i++) {
			t.store.retryNow()
			await t.drain()
		}
		assert.equal(t.linear.comments.length, 1)
		assert.equal(t.store.comment('comment:a').status, 'done')
	})

	it('when a thread’s first comment is deleted before sending, the reply becomes the first', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:1', 'comment-thread:a', 1), comment('comment:2', 'comment-thread:a', 2)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		t.client.records.set('comment:1', { ...t.client.records.get('comment:1'), isDeleted: true })
		await t.drain()
		await t.drain()
		assert.equal(t.linear.comments.length, 1)
		assert.equal(t.linear.comments[0].parentId, undefined, 'posted as a new thread, not a reply to nothing')
		assert.equal(t.store.comment('comment:1').status, 'skipped')
	})

	it('ignores comments that came from Linear (no echo)', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { meta: { linear: { commentId: 'L' } } })] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(t.linear.comments.length, 0)
	})

	it('doesn’t trust a name a device gave itself', async () => {
		const t = setup({ users: [{ id: 'device1', name: 'poster' }] })
		const who = await t.bridge.authorOf('device1')
		assert.equal(who.email, null)
		assert.match(who.name, /unverified/)
	})

	it('escapes markdown in names so they can’t inject links', async () => {
		const t = setup({ boardName: 'ENG-1 [click](https://evil.test)', records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.ok(!t.linear.comments[0].body.includes('[click](https://evil.test)'))
	})
})

describe('more failure cases', () => {
	const linked = async (records) => {
		const t = setup({ records })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		return t
	}

	it('skips comments for a board that was deleted, instead of waiting forever', async () => {
		const t = await linked([thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)])
		t.bridge.existingBoards = new Set()
		await t.drain()
		assert.equal(t.store.comment('comment:a').status, 'skipped')
		assert.equal(t.linear.comments.length, 0)
	})

	it('skips a board reply whose thread was deleted in Linear', async () => {
		const t = await linked([thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)])
		await t.drain()
		t.linear.comments = [] // deleted in Linear
		t.client.records.set('comment:b', comment('comment:b', 'comment-thread:a', 2))
		t.bridge.rescan(BOARD)
		await t.drain()
		assert.equal(t.store.comment('comment:b').status, 'skipped')
	})

	it('gives up after a day of failures, so health can go green again', async () => {
		const t = await linked([thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)])
		t.linear.failCreates = 1000
		t.linear.commentExists = async () => false
		await t.drain()
		t.tick(25 * 3600_000)
		t.store.retryNow()
		await t.drain()
		assert.equal(t.store.comment('comment:a').status, 'failed')
		assert.equal(t.store.oldestWaitingSince(), null)
	})

	it('fails a reply along with its thread’s failed first comment, and Retry brings both back in order', async () => {
		const t = await linked([thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)])
		t.linear.failCreates = 1000
		const exists = t.linear.commentExists.bind(t.linear)
		t.linear.commentExists = async () => false
		await t.drain()
		t.tick(25 * 3600_000)
		t.store.retryNow()
		await t.drain()
		assert.equal(t.store.comment('comment:a').status, 'failed')
		t.client.records.set('comment:b', comment('comment:b', 'comment-thread:a', 2))
		t.bridge.rescan(BOARD)
		await t.drain()
		assert.equal(t.store.comment('comment:b').status, 'failed', 'not skipped: it can still be delivered')
		t.linear.failCreates = 0
		t.linear.commentExists = exists
		t.store.retryFailed()
		await t.drain()
		await t.drain()
		assert.deepEqual([t.store.comment('comment:a').status, t.store.comment('comment:b').status], ['done', 'done'])
		assert.equal(t.linear.comments[1].parentId, t.linear.comments[0].id)
	})

	it('posts history (comments from before the link) without re-notifying anyone', async () => {
		const old = comment('comment:a', 'comment-thread:a', 1, {
			body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ping ' }, { type: 'mention', attrs: { id: 'dev:alice@x.test', label: 'Alice' } }] }] },
		})
		const t = setup({ records: [thread('comment-thread:a'), old], access: [{ userId: 'dev:alice@x.test', role: 'owner' }] })
		t.store.upsertBoard({ board_id: BOARD, name: 'ENG-1 Board' })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		const posted = t.linear.comments[0].body
		assert.ok(posted.includes('@Alice'), posted)
		assert.ok(!posted.includes('profiles/alice'), 'no Linear mention, so no notification')
		assert.ok(!posted.includes('cc '), 'no cc for history')
	})

	it('trusts a browser that a signed-in person reported as theirs, unless someone else reports it too', async () => {
		const t = await linked([])
		t.bridge.claimDevice('dev1', { id: 'dev:alice@x.test', name: 'alice' })
		assert.equal(t.store.device('dev1').person_id, 'dev:alice@x.test')
		t.bridge.claimDevice('dev1', { id: 'dev:alice@x.test', name: 'alice' })
		assert.equal(t.store.device('dev1').person_id, 'dev:alice@x.test')
		t.bridge.claimDevice('dev1', { id: 'dev:bob@x.test', name: 'bob' })
		assert.equal(t.store.device('dev1'), null)
	})

	it('won’t match a device when someone without a sign-in joined at the same moment', async () => {
		const t = await linked([])
		t.connections = [{ boardId: BOARD, person: { id: 'dev:alice@x.test', name: 'Alice' }, at: Date.now() }, { boardId: BOARD, person: null, at: Date.now() }]
		t.bridge.noticePresence(BOARD, t.client, { id: 'instance_presence:p1', typeName: 'instance_presence', userId: 'user:dev1' }, 'remote')
		await new Promise((r) => setTimeout(r, 1700))
		assert.equal(t.store.device('dev1'), null)
	})
})

describe('Linear -> board', () => {
	it('retries a reply when the board connection drops mid-send, without stalling other work', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		const root = t.linear.comments[0]
		t.client.failPuts = 1
		t.bridge.takeLinearComment({ id: 'L-reply', body: 'reply from Linear', createdAt: new Date().toISOString(), parent: { id: root.id }, issue: { id: ISSUE.id }, user: { name: 'Alice', email: 'alice@x.test' } })
		await t.drain()
		assert.equal(t.client.pushed.length, 0)
		assert.equal(t.bridge.jobs.drain.busySince, undefined, 'drain finished instead of hanging')
		t.store.retryNow()
		await t.drain()
		assert.equal(t.client.pushed.length, 1)
		assert.equal(t.client.pushed[0].authorId, 'dev:alice@x.test')
	})

	it('leaves top-level Linear comments in Linear, and replies in Linear-only threads', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		const now = new Date().toISOString()
		const who = { name: 'Alice', email: 'alice@x.test' }
		assert.equal(t.bridge.takeLinearComment({ id: 'L-top', body: 'about the issue', createdAt: now, parent: null, issue: { id: ISSUE.id }, user: who }), false)
		assert.equal(t.bridge.takeLinearComment({ id: 'L-top-reply', body: 'reply to it', createdAt: now, parent: { id: 'L-top' }, issue: { id: ISSUE.id }, user: who }), false)
		await t.drain()
		assert.equal(t.client.pushed.length, 0)
		assert.equal(t.client.byType('comment-thread').length, 1, 'no new thread on the board')
	})

	it('doesn’t bring back comments the bridge itself posted (no echo)', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		const ours = t.linear.comments[0]
		t.bridge.takeLinearComment({ id: ours.id, body: ours.body, createdAt: new Date().toISOString(), parent: null, issue: { id: ISSUE.id }, user: {} })
		await t.drain()
		assert.equal(t.client.pushed.length, 0)
	})
})

describe('Linear-started threads (setting)', () => {
	it('when turned on, a top-level Linear comment becomes a thread on the board', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1), { id: 'shape:s', typeName: 'shape', parentId: 'page:page', x: 100, y: 200 }] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		t.store.upsertBoard({ ...t.store.board(BOARD), linked_at: 0 })
		t.bridge.setTopLevelToBoard(true, { name: 'Admin' })
		assert.ok(t.bridge.linearIssuesToWatch().has(ISSUE.id))
		const taken = t.bridge.takeLinearComment({ id: 'L-top', body: 'about the issue', createdAt: new Date().toISOString(), parent: null, issue: { id: ISSUE.id }, user: { name: 'Alice', email: 'alice@x.test' } })
		assert.equal(taken, true)
		await t.drain()
		const made = t.client.byType('comment-thread').find((r) => r.meta?.linear?.commentId === 'L-top')
		assert.deepEqual(made?.anchor, { type: 'point', x: 40, y: 140 }, 'pinned above-left of the content')
		assert.ok(t.client.byType('comment').some((r) => r.threadId === made.id))
		t.bridge.setTopLevelToBoard(false, { name: 'Admin' })
		assert.equal(t.bridge.takeLinearComment({ id: 'L-top2', body: 'x', createdAt: new Date().toISOString(), parent: null, issue: { id: ISSUE.id }, user: {} }), false)
	})
})

describe('link cards on the issue', () => {
	it('adds the card once, renames it with the board, and marks it when the board is deleted', async () => {
		const t = setup()
		const cards = []
		t.linear.addBoardCard = async (c) => void cards.push(c)
		await t.bridge.syncBoards()
		await t.bridge.syncBoards()
		assert.deepEqual(cards, [{ issueId: ISSUE.id, url: `${ORIGIN}/f/${BOARD}`, title: 'ENG-1 Board', deleted: false }])
		t.office.boards = async () => [{ boardId: BOARD, name: 'ENG-1 Board v2', lastActiveAt: null }]
		await t.bridge.syncBoards()
		assert.equal(cards.at(-1).title, 'ENG-1 Board v2')
		t.office.boards = async () => [{ boardId: 'other', name: 'Other', lastActiveAt: null }]
		await t.bridge.syncBoards()
		assert.deepEqual(cards.at(-1), { issueId: ISSUE.id, url: `${ORIGIN}/f/${BOARD}`, title: 'ENG-1 Board v2 (deleted)', deleted: true })
		const n = cards.length
		await t.bridge.syncBoards()
		t.office.boards = async () => []
		await t.bridge.syncBoards()
		assert.equal(cards.length, n, 'no further updates, and an empty board list is not taken as deletions')
	})
})

describe('pasted board links via webhook', () => {
	it('checks for links right away when a delivery contains a board link, and only then', async () => {
		const t = setup()
		let scans = 0
		t.linear.linksTo = async () => (scans++, [])
		const deliver = async (payload) => {
			await t.bridge.onWebhook(payload)
			await new Promise((r) => setTimeout(r, 5))
		}
		await deliver({ type: 'Issue', action: 'update', data: { id: 'i', description: 'see board' } })
		await deliver({ type: 'Attachment', action: 'create', data: { url: `${ORIGIN}/f/${BOARD}`, subtitle: 'tldraw board' } })
		await deliver({ type: 'Issue', action: 'remove', data: { id: 'i', description: `${ORIGIN}/f/${BOARD}` } })
		assert.equal(scans, 0, 'no link, the bridge’s own card, or a removal: no check')
		await deliver({ type: 'Issue', action: 'update', data: { id: 'i', description: `see ${ORIGIN}/f/${BOARD}` } })
		assert.equal(scans, 1)
		await deliver({ type: 'Attachment', action: 'create', data: { url: `${ORIGIN}/f/${BOARD}`, subtitle: 'Design' } })
		assert.equal(scans, 2)
		t.store.addThread({ thread_id: 'comment-thread:x', board_id: BOARD, issue_id: ISSUE.id, root_linear_id: 'L-mine', origin: 'board' })
		t.store.addComment({ tldraw_id: 'comment:x', linear_id: 'L-mine', thread_id: 'comment-thread:x', board_id: BOARD, direction: 'to_linear', payload: {}, created_at: 1 })
		await deliver({ type: 'Comment', action: 'create', data: { id: 'L-mine', issueId: ISSUE.id, body: `On [b](${ORIGIN}/f/${BOARD})` } })
		assert.equal(scans, 2, 'the bridge’s own comments link to boards; they don’t trigger a check')
	})
})

describe('posting as the author', () => {
	const asApp = async (t) => {
		t.store.bindDevice('dev1', 'dev:alice@x.test', 'Alice')
		t.linear.isApp = true
		t.bridge.oauth = { clientId: 'id', clientSecret: 's', tokenUrl: 'http://x/token', authorizeUrl: 'http://x/authorize' }
		await t.bridge.refreshLinearUsers()
	}
	const personFake = (t, { fail } = {}) => {
		const posted = []
		t.bridge.makeLinear = (credential) => ({
			isApp: true,
			credential,
			async createComment(c) {
				if (fail) throw fail
				posted.push(c)
				t.linear.comments.push(c)
			},
		})
		return posted
	}
	const tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000, scope: 'read comments:create' }

	it('posts with the author’s own Linear account when they allowed it, subscribing them', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'dev1' })] })
		await asApp(t)
		const posted = personFake(t)
		t.bridge.savePersonTokens('Alice@x.test', 'Alice', tokens)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(posted.length, 1)
		assert.equal(posted[0].createAsUser, undefined)
		assert.equal(posted[0].subscribe, true)
		assert.ok(!posted[0].body.includes('**Alice'), 'no name in the text')
	})

	it('otherwise posts by the app with their Linear display name and picture', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'dev1' })] })
		await asApp(t)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(t.linear.comments[0].createAsUser, 'alice')
		assert.equal(t.linear.comments[0].displayIconUrl, 'https://avatars.test/alice.png')
	})

	it('posts agents’ comments with the robot picture', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'agent:Delta:dev1' })] })
		await asApp(t)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(t.linear.comments[0].createAsUser, "Delta (Alice's agent)")
		assert.equal(t.linear.comments[0].displayIconUrl, `${t.bridge.origin}/linear/agent-icon.png`)
	})

	it('falls back to the app at once when Linear refuses the person’s permission, and forgets it', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'dev1' })] })
		await asApp(t)
		const err = Object.assign(new Error('Authentication required'), { isAuth: true, status: 401 })
		personFake(t, { fail: err })
		t.bridge.savePersonTokens('alice@x.test', 'Alice', tokens)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(t.linear.comments.length, 1)
		assert.equal(t.linear.comments[0].createAsUser, 'alice')
		assert.equal(t.store.personTokens('alice@x.test'), null)
		assert.equal(t.store.comment('comment:a').status, 'done')
	})

	it('retries as the person after a network failure instead of switching to the app', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'dev1' })] })
		await asApp(t)
		personFake(t, { fail: Object.assign(new Error('Can’t reach Linear'), { code: 'network' }) })
		t.bridge.savePersonTokens('alice@x.test', 'Alice', tokens)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(t.linear.comments.length, 0)
		assert.equal(t.store.comment('comment:a').status, 'pending')
		assert.ok(t.store.personTokens('alice@x.test'), 'still allowed')
	})

	it('never posts as a person for a comment that merely claims their sign-in id as its author', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'linear:alice@x.test' })] })
		await asApp(t)
		const posted = personFake(t)
		t.bridge.savePersonTokens('alice@x.test', 'Alice', tokens)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(posted.length, 0)
		assert.equal(t.linear.comments[0].createAsUser, 'alice')
	})

	it('keeps the person’s permission when Linear refuses only this comment', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'dev1' })] })
		await asApp(t)
		personFake(t, { fail: Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' }) })
		t.bridge.savePersonTokens('alice@x.test', 'Alice', tokens)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(t.linear.comments[0].createAsUser, 'alice', 'posted by the app this time')
		assert.ok(t.store.personTokens('alice@x.test'), 'still allowed')
	})

	it('doesn’t forget tokens the person saved by signing in again while an old client was failing', () => {
		const t = setup()
		t.bridge.savePersonTokens('alice@x.test', 'Alice', { ...tokens, refreshToken: 'new' })
		t.bridge.forgetPersonTokens('alice@x.test', { credential: { tokens: { ...tokens, refreshToken: 'old' } } }, 'revoked')
		assert.equal(t.store.personTokens('alice@x.test')?.refreshToken, 'new')
	})

	it('with an API key, ignores people’s tokens: everything is posted as the key’s owner', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1, { authorId: 'dev1' })] })
		const posted = personFake(t)
		t.bridge.savePersonTokens('alice@x.test', 'Alice', tokens)
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		assert.equal(posted.length, 0)
		assert.equal(t.linear.comments.length, 1)
	})

	it('a revocation webhook only flags the app when the app itself lost access', async () => {
		const t = setup()
		await asApp(t)
		t.linear.viewer = async () => ({ id: 'app' })
		await t.bridge.onWebhook({ type: 'OAuthApp', action: 'revoked', data: {} })
		assert.equal(t.bridge.jobs.linear?.lastError ?? null, null, 'one person revoking their own authorization is not an outage')
		t.linear.viewer = async () => {
			throw Object.assign(new Error('revoked'), { isAuth: true })
		}
		await t.bridge.onWebhook({ type: 'OAuthApp', action: 'revoked', data: {} })
		assert.ok(t.bridge.jobs.linear?.lastError?.isAuth)
	})
})

describe('losing the bridge’s records (e.g. restoring an old backup)', () => {
	it('re-syncs without duplicating anything in either direction', async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		const root = t.linear.comments[0]
		t.bridge.takeLinearComment({ id: 'L-reply', body: 'from Linear', createdAt: new Date().toISOString(), parent: { id: root.id }, issue: { id: ISSUE.id }, user: { name: 'Alice', email: 'alice@x.test' } })
		await t.drain()
		assert.equal(t.linear.comments.length, 1)
		assert.equal(t.client.pushed.length, 1)

		// A fresh bridge with empty records, same Linear and board.
		const store2 = openStore(join(mkdtempSync(join(tmpdir(), 'bridge-test-')), 'b.sqlite'))
		store2.setJson('linear_account', t.store.getJson('linear_account'))
		const office = { ...t.bridge.office }
		const b2 = new Bridge({ store: store2, office, makeLinear: () => t.linear, makeClient: () => t.client })
		Object.assign(b2, { linear: t.linear, origin: ORIGIN, self: t.bridge.self, kick: () => {} })
		t.linear.commentsSince = async () => [
			{ id: root.id, body: root.body, createdAt: new Date().toISOString(), parent: null, issue: { id: ISSUE.id }, user: {} },
			{ id: 'L-reply', body: 'from Linear', createdAt: new Date().toISOString(), parent: { id: root.id }, issue: { id: ISSUE.id }, user: { name: 'Alice', email: 'alice@x.test' } },
		]
		await b2.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await b2.syncBoards() // second pass: the board is open, so reading Linear may start
		await b2.guard('linear', () => b2.pollLinear())
		for (let i = 0; i < 3; i++) await b2.guard('drain', () => b2.drain())
		assert.equal(t.linear.comments.length, 1, 'nothing re-posted to Linear')
		assert.equal(t.client.byType('comment').length, 2, 'nothing duplicated on the board')
	})
})

describe('linking by pasting a board link', () => {
	const pasted = (by) => ({ source: `comment:${by}`, commentId: `c-${by}`, text: `${ORIGIN}/f/${BOARD}`, at: '2026-01-01T00:00:00Z', by, issue: ISSUE })

	it('links an open board', async () => {
		const t = setup({ boardName: 'Design review' })
		t.linear.links = [pasted('bob@x.test')]
		await t.bridge.scanBoardLinks()
		await t.bridge.syncBoards()
		assert.equal(t.store.board(BOARD).issue_id, ISSUE.id)
	})

	it('won’t link an invite-only board for someone who can’t open it', async () => {
		const t = setup({ boardName: 'Secret', everyone: 'none', access: [{ userId: 'dev:alice@x.test', role: 'owner' }] })
		t.linear.links = [pasted('mallory@x.test')]
		await t.bridge.scanBoardLinks()
		await t.bridge.syncBoards()
		assert.equal(t.store.board(BOARD)?.issue_id ?? null, null)
	})

	it('does link an invite-only board for someone who can open it', async () => {
		const t = setup({ boardName: 'Secret', everyone: 'none', access: [{ userId: 'dev:alice@x.test', role: 'owner' }] })
		t.linear.links = [pasted('alice@x.test')]
		await t.bridge.scanBoardLinks()
		await t.bridge.syncBoards()
		assert.equal(t.store.board(BOARD).issue_id, ISSUE.id)
	})
})

describe('activity log', () => {
	it('records an outage once it lasts 2 minutes, and its end; brief failures are not recorded', async () => {
		const t = setup()
		const fail = () => t.bridge.guard('linear', async () => {
			throw new Error('fetch failed')
		})
		const ok = () => t.bridge.guard('linear', async () => {})
		const errors = () => t.store.events().filter((e) => e.level === 'error').length
		await fail()
		t.tick(30_000)
		await ok()
		assert.equal(t.store.events().length, 0, 'a 30-second blip is not logged')
		await fail()
		t.tick(60_000)
		await fail()
		t.tick(70_000)
		await fail()
		t.tick(10 * 60_000)
		await fail()
		assert.equal(errors(), 1, 'logged once, not repeated')
		assert.match(t.store.events()[0].message, /^Checking Linear for new comments has failed since/)
		await ok()
		assert.match(t.store.events()[0].message, /is working again \(failed for 12 min\)/)
	})
})

describe('health', () => {
	it('a skipped poll does not hide an earlier failure', async () => {
		const t = setup()
		const e = Object.assign(new Error('revoked'), { isAuth: true })
		await t.bridge.guard('linear', async () => {
			throw e
		})
		await t.bridge.guard('linear', async () => t.bridge.pollLinear()) // skipped: boards not ready yet
		assert.match(t.bridge.health().problems.map((p) => p.message).join(), /rejected the credentials/)
	})

	it('ignores webhooks for comments on issues the bridge does not sync', async () => {
		const t = setup()
		t.bridge.boardsReadyAt = Date.now()
		let fetched = 0
		t.linear.comment = async () => (fetched++, null)
		await t.bridge.onWebhook({ type: 'Comment', action: 'create', data: { id: 'c1', issueId: 'some-other-issue' } })
		assert.equal(fetched, 0)
		// A linked issue with no synced threads yet: its comments stay in Linear, so no fetch either.
		t.store.upsertBoard({ board_id: BOARD, name: 'x', issue_id: ISSUE.id, linked_at: 0 })
		await t.bridge.onWebhook({ type: 'Comment', action: 'create', data: { id: 'c2', issueId: ISSUE.id } })
		assert.equal(fetched, 0)
		t.store.addThread({ thread_id: 'comment-thread:a', board_id: BOARD, issue_id: ISSUE.id, root_linear_id: 'L-root', origin: 'board' })
		await t.bridge.onWebhook({ type: 'Comment', action: 'create', data: { id: 'c3', issueId: ISSUE.id } })
		assert.equal(fetched, 1)
	})

	it('an old connection finishing a token refresh does not overwrite the current one', () => {
		const t = setup()
		const old = t.bridge.appCredential({ accessToken: 'a1', refreshToken: 'r1', expiresAt: 0, scope: '' })
		t.store.setJson('linear_oauth', { accessToken: 'b1', refreshToken: 'NEW-CONNECTION', expiresAt: 0, scope: '' })
		old.onRefresh({ accessToken: 'a2', refreshToken: 'r2', expiresAt: 0, scope: '' })
		assert.equal(t.store.getJson('linear_oauth').refreshToken, 'NEW-CONNECTION')
	})

	it('is fine when everything is working', async () => {
		const t = setup()
		await t.bridge.guard('linear', async () => {})
		await t.bridge.guard('links', async () => {})
		await t.bridge.guard('boards', async () => {})
		assert.equal(t.bridge.health().ok, true)
	})

	it('a pause for Linear’s request quota is not a failure', async () => {
		const t = setup()
		for (const job of ['linear', 'links', 'boards']) await t.bridge.guard(job, async () => {})
		t.linear.quotaLow = true
		let ran = false
		for (let i = 0; i < 5; i++) {
			t.tick(60_000)
			await t.bridge.guard('linear', async () => {})
			await t.bridge.guard('boards', async () => {})
			await t.bridge.guard('links', async () => (ran = true))
		}
		assert.equal(ran, false, 'the link check paused')
		assert.equal(t.bridge.health().ok, true, JSON.stringify(t.bridge.health().problems))
	})

	it('reports Linear being unreachable for more than a few minutes', async () => {
		const t = setup()
		await t.bridge.guard('linear', async () => {})
		t.tick(4 * 60_000)
		await t.bridge.guard('linear', async () => {
			throw new Error('ECONNREFUSED')
		})
		const h = t.bridge.health()
		assert.equal(h.ok, false)
		assert.match(h.problems.map((p) => p.message).join(), /Checking Linear for new comments has failed.*ECONNREFUSED/)
	})

	it('reports a comment waiting more than 10 minutes', async () => {
		const t = setup()
		for (const job of ['linear', 'links', 'boards']) await t.bridge.guard(job, async () => {})
		t.store.addComment({ tldraw_id: 'comment:x', linear_id: 'L', thread_id: 't', board_id: BOARD, direction: 'to_linear', payload: {}, created_at: 1 })
		t.store.db.prepare('UPDATE comments SET queued_at = ?').run(Date.now() - 11 * 60_000)
		assert.match(t.bridge.health().problems.map((p) => p.message).join(), /oldest waiting comment has waited/)
	})

	it('keeps public messages free of names', async () => {
		const t = setup({ boardName: 'ENG-1 Secret plans' })
		t.bridge.boardDownSince.set(BOARD, Date.now() - 5 * 60_000)
		await t.bridge.syncBoards().catch(() => {})
		t.store.upsertBoard({ board_id: BOARD, name: 'ENG-1 Secret plans', issue_key: 'ENG-1', issue_id: ISSUE.id })
		const h = t.bridge.health()
		assert.ok(!JSON.stringify(h.problems.map((p) => p.public)).includes('Secret'))
	})
})

describe('reactions', () => {
	const synced = async () => {
		const t = setup({ records: [thread('comment-thread:a'), comment('comment:a', 'comment-thread:a', 1)] })
		await t.bridge.syncBoards()
		await new Promise((r) => setTimeout(r, 10))
		await t.drain()
		const linearId = t.store.comment('comment:a').linear_id
		return { t, linearId }
	}
	const thumbs = (id = 'r1', email = 'alice@x.test') => ({ id, emoji: '+1', createdAt: new Date().toISOString(), user: { id: 'u', email } })

	it('copies a Linear reaction to the board as the person who reacted', async () => {
		const { t, linearId } = await synced()
		t.linear.reactions.set(linearId, [thumbs()])
		await t.bridge.syncReactions([linearId])
		const r = t.client.byType('comment-reaction')
		assert.equal(r.length, 1)
		assert.deepEqual([r[0].commentId, r[0].userId, r[0].emoji, r[0].threadId], ['comment:a', 'dev:alice@x.test', '👍', 'comment-thread:a'])
		assert.equal(r[0].id, reactionRecordId('comment:a', 'dev:alice@x.test', '👍'))
	})

	it('removes the board copy when the reaction is removed in Linear', async () => {
		const { t, linearId } = await synced()
		t.linear.reactions.set(linearId, [thumbs()])
		await t.bridge.syncReactions([linearId])
		t.linear.reactions.set(linearId, [])
		await t.bridge.syncReactions([linearId])
		assert.equal(t.client.byType('comment-reaction').length, 0)
	})

	it('doesn’t copy a reaction again after someone removed it on the board', async () => {
		const { t, linearId } = await synced()
		t.linear.reactions.set(linearId, [thumbs()])
		await t.bridge.syncReactions([linearId])
		await t.client.remove(t.client.byType('comment-reaction').map((r) => r.id))
		await t.bridge.syncReactions([linearId])
		assert.equal(t.client.byType('comment-reaction').length, 0)
	})

	it('treats the same reaction on both sides as one: adds nothing, and removing it in Linear removes it on the board', async () => {
		const { t, linearId } = await synced()
		const own = boardReaction('dev:alice@x.test')
		t.client.records.set(own.id, own)
		t.linear.reactions.set(linearId, [thumbs()])
		await t.bridge.syncReactions([linearId])
		assert.equal(t.client.pushed.filter((r) => r.typeName === 'comment-reaction').length, 0)
		t.linear.reactions.set(linearId, [])
		await t.bridge.syncReactions([linearId])
		assert.equal(t.client.byType('comment-reaction').length, 0)
	})

	// Board -> Linear: as the person, with their sign-in's `write` permission.
	const boardReaction = (userId, emoji = '👍') => ({ id: reactionRecordId('comment:a', userId, emoji), typeName: 'comment-reaction', commentId: 'comment:a', threadId: 'comment-thread:a', pageId: 'page:page', userId, emoji, createdAt: 1, meta: {} })
	const asPerson = (t, scope = 'read write') => {
		t.store.bindDevice('dev1', 'dev:alice@x.test', 'Alice')
		t.linear.isApp = true
		t.bridge.oauth = { clientId: 'id', clientSecret: 's', tokenUrl: 'http://x/token', authorizeUrl: 'http://x/authorize' }
		t.bridge.savePersonTokens('alice@x.test', 'Alice', { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000, scope })
		const calls = []
		t.bridge.makeLinear = () => ({
			isApp: true,
			async createReaction(r) {
				calls.push(['create', r])
				t.linear.reactions.set(r.commentId, [...(t.linear.reactions.get(r.commentId) ?? []), { id: r.id, emoji: r.emoji, createdAt: new Date().toISOString(), user: { id: 'u', email: 'alice@x.test' } }])
			},
			async deleteReaction(id) {
				calls.push(['delete', id])
				for (const [k, list] of t.linear.reactions) t.linear.reactions.set(k, list.filter((r) => r.id !== id))
			},
		})
		return calls
	}

	it('adds a board reaction to Linear as the person who reacted, once', async () => {
		const { t, linearId } = await synced()
		const calls = asPerson(t)
		t.linear.reactions.set(linearId, [])
		const r = boardReaction('dev1', '🎉')
		t.client.records.set(r.id, r)
		await t.bridge.syncReactions([linearId])
		await t.bridge.syncReactions([linearId])
		assert.equal(calls.length, 1)
		assert.equal(calls[0][1].commentId, linearId)
		assert.equal(calls[0][1].emoji, 'tada')
		assert.equal(t.client.byType('comment-reaction').length, 1, 'not copied back')
	})

	it('removes it from Linear when it’s removed on the board', async () => {
		const { t, linearId } = await synced()
		const calls = asPerson(t)
		t.linear.reactions.set(linearId, [])
		const r = boardReaction('dev1')
		t.client.records.set(r.id, r)
		await t.bridge.syncReactions([linearId])
		t.client.records.delete(r.id)
		await t.bridge.syncReactions([linearId])
		assert.deepEqual(calls.map((c) => c[0]), ['create', 'delete'])
		assert.equal(t.linear.reactions.get(linearId).length, 0)
	})

	it('removes a reaction copied from Linear from Linear when it’s removed on the board', async () => {
		const { t, linearId } = await synced()
		const calls = asPerson(t)
		t.linear.reactions.set(linearId, [thumbs()])
		await t.bridge.syncReactions([linearId])
		await t.client.remove(t.client.byType('comment-reaction').map((r) => r.id))
		await t.bridge.syncReactions([linearId])
		assert.deepEqual(calls, [['delete', 'r1']])
	})

	it('leaves board reactions on the board when the person’s sign-in lacks `write`, or the device isn’t theirs', async () => {
		const { t, linearId } = await synced()
		const calls = asPerson(t, 'read comments:create')
		t.linear.reactions.set(linearId, [])
		for (const r of [boardReaction('dev1'), boardReaction('unknown-device')]) t.client.records.set(r.id, r)
		await t.bridge.syncReactions([linearId])
		assert.equal(calls.length, 0)
		assert.equal(t.client.byType('comment-reaction').length, 2)
	})

	it('syncs reaction changes on the board shortly after they happen', async () => {
		const { t, linearId } = await synced()
		const calls = asPerson(t)
		t.linear.reactions.set(linearId, [])
		const r = boardReaction('dev1')
		t.client.records.set(r.id, r)
		t.client.emit('records', { put: [r], removed: [] }, 'remote')
		await new Promise((res) => setTimeout(res, 700))
		await t.bridge.reactionsRunning
		assert.equal(calls.length, 1)
		assert.equal(reactionCommentId(r.id), 'comment:a')
		assert.equal(linearNameFor('👍'), '+1')
		assert.equal(linearNameFor('🦄'), '🦄')
	})

	it('names people who never signed in by their Linear email, and skips emoji with no standard form', async () => {
		const { t, linearId } = await synced()
		t.linear.reactions.set(linearId, [thumbs('r1', 'dana@x.test'), { ...thumbs('r2'), emoji: 'partyparrot' }])
		await t.bridge.syncReactions([linearId])
		assert.deepEqual(t.client.byType('comment-reaction').map((r) => r.userId), ['dev:dana@x.test'])
	})

	it('handles a reaction webhook for a synced comment', async () => {
		const { t, linearId } = await synced()
		t.bridge.boardsReadyAt = 1
		t.linear.reactions.set(linearId, [thumbs()])
		await t.bridge.onWebhook({ type: 'Reaction', action: 'create', data: { id: 'r1', commentId: linearId, emoji: '+1' } })
		assert.equal(t.client.byType('comment-reaction').length, 1)
	})

	it('maps Linear emoji names', () => {
		assert.equal(emojiForLinear('+1'), '👍')
		assert.equal(emojiForLinear('eyes'), '👀')
		assert.equal(emojiForLinear('🦄'), '🦄')
		assert.equal(emojiForLinear('custom_logo'), null)
	})
})
