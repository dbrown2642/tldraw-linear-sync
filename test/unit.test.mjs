// Unit tests for the pure pieces. Run: npm test
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { buildSchema, parse, validate } from 'graphql'
import { boardIdsIn, mdText, ticketKeyIn } from '../src/bridge.mjs'
import { deepLinkFor } from '../src/deep-link.mjs'
import { Linear } from '../src/linear.mjs'
import { fromMarkdown, toMarkdown, toPlainText } from '../src/richtext.mjs'
import { openStore } from '../src/store.mjs'
import { applyObjectDiff } from '../src/sync-client.mjs'
import { canChange } from '../src/web.mjs'

const tempStore = () => openStore(join(mkdtempSync(join(tmpdir(), 'bridge-test-')), 'bridge.sqlite'))
const doc = (...content) => ({ type: 'doc', content: [{ type: 'paragraph', content }] })
const text = (t, marks) => ({ type: 'text', text: t, ...(marks && { marks }) })

describe('numbered lists', () => {
	const list = (start, ...items) => ({ type: 'doc', content: [{ type: 'orderedList', attrs: { start }, content: items.map((t) => ({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })) }] })
	it('keeps the list’s starting number', () => assert.equal(toMarkdown(list(2, 'Search for match')), '2. Search for match'))
	it('numbers from 1 without a start', () => assert.equal(toMarkdown(list(null, 'a', 'b')), '1. a\n2. b'))
})

describe('ticketKeyIn', () => {
	const keys = ['ENG', 'OPS']
	it('finds a ticket id for a known team', () => assert.equal(ticketKeyIn('ENG-123 Ingestion flow', keys), 'ENG-123'))
	it('is case-insensitive and normalizes', () => assert.equal(ticketKeyIn('notes for ops-7', keys), 'OPS-7'))
	it('ignores unknown team keys', () => assert.equal(ticketKeyIn('COVID-19 plan', keys), null))
	it('ignores ids glued to other text', () => assert.equal(ticketKeyIn('xENG-1 and ENG-2x', keys), null))
	it('takes the first match', () => assert.equal(ticketKeyIn('ENG-1 then OPS-2', keys), 'ENG-1'))
})

describe('mdText', () => {
	it('escapes markdown in names and titles', () => assert.equal(mdText('a*b_[c](d)'), 'a\\*b\\_\\[c\\](d)'))
})

describe('boardIdsIn', () => {
	const origin = 'https://office.example.com'
	it('finds board links, with or without a view', () =>
		assert.deepEqual(boardIdsIn(`see ${origin}/f/abc123?d=s1 and [x](${origin}/f/zz9)`, origin), ['abc123', 'zz9']))
	it('ignores other servers', () => assert.deepEqual(boardIdsIn('https://evil.example.com/f/abc', origin), []))
	it('treats dots in the origin literally', () => assert.deepEqual(boardIdsIn('https://officeXexample.com/f/abc', origin), []))
})

describe('toMarkdown', () => {
	it('renders mentions through the callback and tidies the space after them', () => {
		const body = doc(text('Can '), { type: 'mention', attrs: { id: 'dev:bob@x.test', label: 'Bob' } }, text('  check?'))
		assert.equal(toMarkdown(body, { mention: (a) => `<${a.id}>` }), 'Can <dev:bob@x.test> check?')
	})
	it('keeps bold and escapes markdown characters in text', () => {
		assert.equal(toMarkdown(doc(text('a*b '), text('bold', [{ type: 'bold' }]))), 'a\\*b **bold**')
	})
	it('separates paragraphs and lists', () => {
		const body = { type: 'doc', content: [
			{ type: 'paragraph', content: [text('one')] },
			{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [text('item')] }] }] },
		] }
		assert.equal(toMarkdown(body), 'one\n\n- item')
	})
})

describe('toPlainText', () => {
	const doc = (...content) => ({ type: 'doc', content: [{ type: 'paragraph', content }] })
	const text = (t, marks) => ({ type: 'text', text: t, ...(marks && { marks }) })
	it('keeps text exactly as written', () =>
		assert.equal(toPlainText(doc(text('snake_case, a * b, C:\\dir, `x` '), text('bold', [{ type: 'bold' }]))), 'snake_case, a * b, C:\\dir, `x` bold'))
})

describe('toMarkdown inline code', () => {
	const doc = (...content) => ({ type: 'doc', content: [{ type: 'paragraph', content }] })
	const text = (t, marks) => ({ type: 'text', text: t, ...(marks && { marks }) })
	it('keeps outer formatting in either mark order', () => {
		assert.equal(toMarkdown(doc(text('x', [{ type: 'bold' }, { type: 'code' }]))), '**`x`**')
		assert.equal(toMarkdown(doc(text('x', [{ type: 'code' }, { type: 'bold' }]))), '**`x`**')
	})
	it('fences code that contains backticks', () => assert.equal(toMarkdown(doc(text('a`b', [{ type: 'code' }]))), '``a`b``'))
})

describe('fromMarkdown', () => {
	const resolveMention = (t) =>
		t === 'https://linear.app/acme/profiles/bob' ? { id: 'dev:bob@x.test', label: 'Bob' } : t === '@dana' ? { text: '@Dana' } : null
	it('turns Linear profile links into mentions', () => {
		const d = fromMarkdown('hi https://linear.app/acme/profiles/bob !', { resolveMention })
		assert.deepEqual(d.content[0].content, [text('hi '), { type: 'mention', attrs: { id: 'dev:bob@x.test', label: 'Bob', mentionSuggestionChar: '@' } }, text(' !')])
	})
	it('writes people without a tldraw account as plain @Name', () => {
		assert.deepEqual(fromMarkdown('ask @dana', { resolveMention }).content[0].content, [text('ask '), text('@Dana')])
	})
	it('keeps paragraphs and line breaks', () => {
		const d = fromMarkdown('a\nb\n\nc')
		assert.equal(d.content.length, 2)
		assert.deepEqual(d.content[0].content, [text('a'), { type: 'hardBreak' }, text('b')])
	})
	it('shows link targets as text', () => assert.equal(fromMarkdown('[docs](https://x.test)').content[0].content[0].text, 'docs (https://x.test)'))
})

describe('applyObjectDiff', () => {
	it('applies put, delete, nested patch and append', () => {
		const out = applyObjectDiff({ a: 1, b: 2, c: { d: 1 }, s: 'ab', l: [1] }, {
			a: ['put', 5], b: ['delete'], c: ['patch', { d: ['put', 2] }], s: ['append', 'c', 2], l: ['append', [2], 1],
		})
		assert.deepEqual(out, { a: 5, c: { d: 2 }, s: 'abc', l: [1, 2] })
	})
})

describe('deepLinkFor', () => {
	const base = { pageId: 'page:page' }
	it('links shapes by id', () => assert.equal(deepLinkFor({ ...base, anchor: { type: 'shape', shapeId: 'shape:a.b' } }), 'sa%2Eb'))
	it('centers points in a view of at least 1600x1000', () =>
		assert.equal(deepLinkFor({ ...base, anchor: { type: 'point', x: 900, y: 250 } }), 'v100.-250.1600.1000.page'))
	it('falls back to the page', () => assert.equal(deepLinkFor({ ...base, anchor: { type: 'page' } }), 'ppage'))
})

describe('canChange (who may connect or disconnect Linear)', () => {
	const alice = { id: 'dev:alice', admin: false, adminsExist: false }
	it('lets anyone connect while nothing is connected', () => assert.equal(canChange(alice, null), true))
	it('then only whoever connected', () => {
		assert.equal(canChange(alice, { connectedBy: { id: 'dev:alice' } }), true)
		assert.equal(canChange(alice, { connectedBy: { id: 'dev:bob' } }), false)
	})
	it('only admins, if the server has admins', () => {
		assert.equal(canChange({ ...alice, adminsExist: true }, null), false)
		assert.equal(canChange({ ...alice, adminsExist: true, admin: true }, { connectedBy: { id: 'dev:bob' } }), true)
	})
})

describe('store', () => {
	it('opens a fresh database and reopens it (migrations are repeatable)', () => {
		const s = tempStore()
		assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, 8)
	})

	it('upgrades a database from before versioning, and rescans pasted links', () => {
		const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'))
		const path = join(dir, 'old.sqlite')
		const old = new DatabaseSync(path)
		old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE boards (board_id TEXT PRIMARY KEY, name TEXT, issue_key TEXT, issue_id TEXT, issue_title TEXT, issue_url TEXT,
				link_error TEXT, linked_at INTEGER, server_clock INTEGER NOT NULL DEFAULT -1, seen_at INTEGER, active_at INTEGER, link_source TEXT, card_issue_id TEXT);
			CREATE TABLE board_refs (board_id TEXT NOT NULL, issue_id TEXT NOT NULL, issue_key TEXT, issue_title TEXT, issue_url TEXT, at TEXT NOT NULL, PRIMARY KEY (board_id, issue_id));
			CREATE TABLE comments (tldraw_id TEXT PRIMARY KEY, linear_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, board_id TEXT NOT NULL,
				direction TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL DEFAULT 0,
				error TEXT, created_at INTEGER NOT NULL, done_at INTEGER);
			INSERT INTO settings VALUES ('links_cursor', '2026-11-20T00:00:00Z'), ('linear_api_key', 'k');
			INSERT INTO boards (board_id, name, issue_key, issue_id) VALUES ('b', 'Design review', 'OPS-57', 'i');
			INSERT INTO comments VALUES ('comment:a', 'L', 't', 'b', 'to_linear', 'done', '{}', 0, 0, NULL, 1, 2);`)
		old.close()
		const s = openStore(path)
		assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, 8)
		assert.equal(s.get('links_cursor'), null, 'pasted links get rescanned')
		assert.equal(s.get('linear_api_key'), 'k', 'settings kept')
		assert.equal(s.board('b').issue_key, 'OPS-57', 'boards kept')
		assert.equal(s.comment('comment:a').queued_at, 2, 'existing comments get a queue time')
	})

	it('gives up after a day and lets a person retry', () => {
		const s = tempStore()
		s.addComment({ tldraw_id: 'comment:a', linear_id: 'L1', thread_id: 't', board_id: 'b', direction: 'to_linear', payload: {}, created_at: 1 })
		s.markFailed('comment:a', 'nope')
		assert.equal(s.oldestWaitingSince(), null, 'no longer counts as waiting')
		assert.equal(s.failed().length, 1)
		s.retryFailed()
		assert.equal(s.comment('comment:a').status, 'pending')
	})

	it('backs off retries but never gives up', () => {
		const s = tempStore()
		s.addComment({ tldraw_id: 'comment:a', linear_id: 'L1', thread_id: 't', board_id: 'b', direction: 'to_linear', payload: {}, created_at: 1 })
		for (let i = 0; i < 20; i++) s.markRetry('comment:a', 'nope', i)
		const row = s.comment('comment:a')
		assert.equal(row.status, 'pending')
		assert.ok(row.next_try_at - Date.now() <= 10 * 60_000 + 1000, 'capped at 10 minutes')
	})

	it('promotes the next comment when a thread’s first one is skipped', () => {
		const s = tempStore()
		s.addThread({ thread_id: 't', board_id: 'b', issue_id: 'i', root_linear_id: 'L1', origin: 'board' })
		s.addComment({ tldraw_id: 'comment:1', linear_id: 'L1', thread_id: 't', board_id: 'b', direction: 'to_linear', payload: { root: true }, created_at: 1 })
		s.addComment({ tldraw_id: 'comment:2', linear_id: 'L2', thread_id: 't', board_id: 'b', direction: 'to_linear', payload: { root: false }, created_at: 2 })
		s.markSkipped('comment:1', 'deleted')
		assert.equal(s.promoteRoot('t'), true)
		assert.equal(s.thread('t').root_linear_id, 'L2')
		assert.equal(JSON.parse(s.comment('comment:2').payload).root, true)
	})

	it('forgets a thread whose only comment was skipped', () => {
		const s = tempStore()
		s.addThread({ thread_id: 't', board_id: 'b', issue_id: 'i', root_linear_id: 'L1', origin: 'board' })
		s.addComment({ tldraw_id: 'comment:1', linear_id: 'L1', thread_id: 't', board_id: 'b', direction: 'to_linear', payload: { root: true }, created_at: 1 })
		s.markSkipped('comment:1', 'deleted')
		assert.equal(s.promoteRoot('t'), false)
		assert.equal(s.thread('t'), null)
	})

	it('stops trusting a device once two people are seen on it', () => {
		const s = tempStore()
		assert.equal(s.bindDevice('dev1', 'dev:alice', 'Alice'), 'new')
		assert.equal(s.bindDevice('dev1', 'dev:alice', 'Alice'), 'same')
		assert.equal(s.device('dev1').person_id, 'dev:alice')
		assert.equal(s.bindDevice('dev1', 'dev:bob', 'Bob'), 'conflict')
		assert.equal(s.device('dev1'), null)
		assert.equal(s.bindDevice('dev1', 'dev:alice', 'Alice'), 'conflict', 'stays disputed')
	})

	it('picks the ticket a board was pasted into most recently, and editing an old ticket can’t change that', () => {
		const s = tempStore()
		const link = (source, issue, first_seen) => s.addBoardLink({ board_id: 'b', source, issue_id: issue, issue_key: issue, issue_title: '', issue_url: '', first_seen })
		assert.equal(link('description:ENG-1', 'ENG-1', '2026-01-01T00:00:00Z'), true)
		assert.equal(link('comment:c2', 'ENG-2', '2026-01-02T00:00:00Z'), true)
		assert.equal(s.latestBoardLink('b').issue_id, 'ENG-2')
		// ENG-1's description shows up again in a later scan (it was edited): no change.
		assert.equal(link('description:ENG-1', 'ENG-1', '2026-01-03T00:00:00Z'), false)
		assert.equal(s.latestBoardLink('b').issue_id, 'ENG-2')
	})
})

describe('Linear queries', () => {
	// Every query the bridge sends must be valid against Linear's published schema. Refresh the
	// copy with `npm run update-linear-schema`; CI also checks against the latest one.
	const schemaPath = process.env.LINEAR_SCHEMA ?? new URL('./fixtures/linear-schema.graphql', import.meta.url)
	const schema = buildSchema(readFileSync(schemaPath, 'utf8'), { assumeValidSDL: true })
	const sent = []
	const empty = { nodes: [], pageInfo: { hasNextPage: false } }
	const data = {
		Viewer: { viewer: {}, organization: {} }, Teams: { teams: empty }, Users: { users: empty }, Issue: { issues: empty },
		Comments: { comments: empty }, CommentCreate: { commentCreate: { comment: {} } }, CommentExists: { comments: empty }, CommentById: { comments: empty },
		BoardLinks: { attachments: empty, issues: empty, comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'c' } } },
		BoardLinksMore: { comments: empty },
		AttachmentCreate: { attachmentCreate: { success: true } },
	}
	const linear = new Linear('key', { url: 'http://unused' })
	linear.gql = async (name, query) => {
		sent.push({ name, query })
		return data[name]
	}
	it('are all valid', async () => {
		await linear.viewer()
		await linear.teams()
		await linear.users()
		await linear.issue('ENG-1')
		await linear.commentsSince(['i'], '2026-01-01T00:00:00Z')
		await linear.createComment({ id: 'x', issueId: 'i', body: 'b' })
		await linear.commentExists('x')
		await linear.comment('x')
		await linear.linksTo('https://x/f/', '2026-01-01T00:00:00Z')
		await linear.addBoardCard({ issueId: 'i', url: 'u', title: 't' })
		assert.equal(new Set(sent.map((s) => s.name)).size, Object.keys(data).length, 'every query was exercised')
		for (const { name, query } of sent) {
			const errors = validate(schema, parse(query))
			assert.deepEqual(errors.map((e) => e.message), [], `${name} is valid`)
		}
	})
})

describe('Linear quota', () => {
	const respond = (status, headers, body) => async () => new Response(JSON.stringify(body), { status, headers })
	it('tracks the quota and notices when it runs low', async () => {
		const reset = Date.now() + 60_000
		globalThis.fetch = respond(200, { 'x-ratelimit-requests-limit': '2500', 'x-ratelimit-requests-remaining': '300', 'x-ratelimit-requests-reset': String(reset) }, { data: { teams: { nodes: [], pageInfo: {} } } })
		const l = new Linear('k', { url: 'http://x' })
		await l.teams()
		assert.equal(l.rate.remaining, 300)
		assert.equal(l.quotaLow, true)
	})
	it('pauses after "too many requests" without calling Linear again', async () => {
		let calls = 0
		globalThis.fetch = async () => {
			calls++
			return new Response(JSON.stringify({ errors: [{ message: 'slow down', extensions: { code: 'RATELIMITED' } }] }), { status: 400, headers: { 'x-ratelimit-requests-reset': String(Date.now() + 60_000) } })
		}
		const l = new Linear('k', { url: 'http://x' })
		await assert.rejects(l.teams(), /too many requests/)
		await assert.rejects(l.teams(), /slow down/)
		assert.equal(calls, 1)
	})
})
