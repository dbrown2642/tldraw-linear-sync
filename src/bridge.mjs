// The sync engine: tldraw office boards <-> Linear issue comments.
import { randomUUID } from 'node:crypto'
import { boardLink } from './deep-link.mjs'
import { Linear, isDuplicateId } from './linear.mjs'
import { emailOf, isSignInId } from './office.mjs'
import { fromMarkdown, toMarkdown, toPlainText } from './richtext.mjs'
import { SyncClient, randomId } from './sync-client.mjs'

const BOARDS_EVERY_MS = 5_000
const LINEAR_EVERY_MS = 10_000
const DRAIN_EVERY_MS = 2_000
const LINKS_EVERY_MS = 10_000
const LINKS_LOOKBACK_MS = 90 * 24 * 3600_000 // on first connect, pick up board links pasted in the last 90 days
const USERS_EVERY_MS = 10 * 60_000
const LINEAR_OVERLAP_MS = 2 * 60_000 // re-read a little history each poll; ids dedupe it
const DEVICE_WINDOW_MS = 1_500 // a new device appears ~0.1-0.5 s after its sign-in connects

/** First "<TEAMKEY>-<number>" in a board name whose team key exists in the workspace. */
export function ticketKeyIn(name, teamKeys) {
	for (const m of (name ?? '').matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9})-(\d+)(?![A-Za-z0-9])/g)) {
		const key = m[1].toUpperCase()
		if (teamKeys.includes(key)) return `${key}-${m[2]}`
	}
	return null
}

export class Bridge {
	constructor({ store, office, makeLinear = (key) => new Linear(key) }) {
		Object.assign(this, { store, office, makeLinear })
		this.linear = null
		this.linearUsers = []
		this.clients = new Map() // boardId -> SyncClient
		this.connecting = new Set()
		this.timers = []
		this.busy = {}
		this.newDevices = new Map() // deviceId -> first seen
	}

	// ---------- lifecycle ----------

	async start() {
		const info = await this.office.info()
		this.origin = info.origin
		this.self = await this.office.get('/_bridge/whoami')
		const key = this.store.get('linear_api_key')
		if (key) {
			this.linear = this.makeLinear(key)
			await this.refreshLinearUsers().catch((e) => this.store.log('error', `Couldn't load Linear people: ${e.message}`))
		}
		const every = (ms, name, fn) => {
			const run = () => this.guard(name, fn)
			this.timers.push(setInterval(run, ms))
			run()
		}
		every(BOARDS_EVERY_MS, 'boards', () => this.syncBoards())
		every(LINEAR_EVERY_MS, 'linear', () => this.pollLinear())
		every(LINKS_EVERY_MS, 'links', () => this.scanBoardLinks())
		every(DRAIN_EVERY_MS, 'drain', () => this.drain())
		every(USERS_EVERY_MS, 'users', () => this.refreshLinearUsers())
	}

	stop() {
		for (const t of this.timers) clearInterval(t)
		for (const c of this.clients.values()) c.close()
		this.clients.clear()
	}

	/** Runs one named job at a time; logs failures instead of crashing. */
	async guard(name, fn) {
		if (this.busy[name] || !this.linear && name !== 'boards') return
		this.busy[name] = true
		try {
			await fn()
		} catch (e) {
			const msg = `${name}: ${e.message}`
			if (msg !== this.lastError) this.store.log('error', msg)
			this.lastError = msg
		} finally {
			this.busy[name] = false
		}
	}

	kick = () => setImmediate(() => this.guard('drain', () => this.drain()))

	// ---------- connecting Linear ----------

	/** Check a key and save it. Throws a person-readable error if it doesn't work. */
	async connectLinear(apiKey, person) {
		const linear = this.makeLinear(apiKey.trim())
		const viewer = await linear.viewer()
		const teams = await linear.teams()
		this.store.set('linear_api_key', apiKey.trim())
		this.store.setJson('linear_account', { viewer, teams, connectedBy: person })
		// Never backfill: only comments made from now on are synced.
		if (!this.store.get('linear_cursor')) this.store.set('linear_cursor', new Date().toISOString())
		this.linear = linear
		await this.refreshLinearUsers()
		this.store.log('info', `${person.name} connected Linear (${viewer.organization.name}, as ${viewer.name})`)
		this.guard('boards', () => this.syncBoards())
	}

	disconnectLinear(person) {
		this.store.set('linear_api_key', null)
		this.store.setJson('linear_account', null)
		this.linear = null
		for (const c of this.clients.values()) c.close()
		this.clients.clear()
		this.store.log('info', `${person.name} disconnected Linear`)
	}

	async refreshLinearUsers() {
		if (!this.linear) return
		this.linearUsers = await this.linear.users()
		const account = this.store.getJson('linear_account')
		if (account) this.store.setJson('linear_account', { ...account, teams: await this.linear.teams() })
	}

	linearUserByEmail = (email) =>
		email ? this.linearUsers.find((u) => u.email?.toLowerCase() === email.toLowerCase()) ?? null : null

	// ---------- boards ----------

	async syncBoards() {
		if (!this.linear) return
		const teamKeys = (this.store.getJson('linear_account')?.teams ?? []).map((t) => t.key.toUpperCase())
		const boards = await this.office.boards()
		for (const b of boards) {
			// A ticket ID in the board's name wins; otherwise the newest board link pasted into a ticket.
			const nameKey = ticketKeyIn(b.name, teamKeys)
			const ref = nameKey ? null : this.store.latestRef(b.boardId)
			const key = nameKey ?? ref?.issue_key ?? null
			const known = this.store.board(b.boardId)
			const retryError = known?.link_error && Date.now() - (known.seen_at ?? 0) > 60_000
			const activeAt = Date.parse(b.lastActiveAt ?? '') || null
			if (known && known.issue_key === key && !retryError) {
				if (known.name !== b.name || known.active_at !== activeAt) this.store.upsertBoard({ ...known, name: b.name, active_at: activeAt })
				continue
			}
			const row = { board_id: b.boardId, name: b.name, issue_key: key, seen_at: Date.now(), active_at: activeAt }
			let issue = null
			if (nameKey) {
				issue = await this.linear.issue(nameKey)
				if (!issue) {
					row.link_error = `${nameKey} isn't a ticket in Linear (or this key can't see it)`
					if (known?.link_error !== row.link_error) this.store.log('warn', `"${b.name}": ${row.link_error}`)
				}
			} else if (ref) {
				issue = { id: ref.issue_id, identifier: ref.issue_key, title: ref.issue_title, url: ref.issue_url }
			} else if (known?.issue_id) {
				this.store.log('info', `"${b.name}" isn't linked to a ticket anymore. Its existing threads keep syncing; new ones won't.`)
			}
			if (issue) {
				const same = known?.issue_id === issue.id
				Object.assign(row, { issue_id: issue.id, issue_title: issue.title, issue_url: issue.url, linked_at: same ? known.linked_at : Date.now() })
				if (!same) {
					const how = nameKey ? 'its name has the ticket ID' : 'its link was pasted into the ticket'
					this.store.log('info', `"${b.name}" is now linked to ${issue.identifier} (${how}). New comment threads on it go to that ticket.`)
				}
			}
			this.store.upsertBoard(row)
			this.store.setLinkSource(b.boardId, issue ? (nameKey ? 'name' : 'link') : null)
		}
		// Show each linked board as a link card on its ticket, once per link.
		for (const b of this.store.boards()) {
			if (!b.issue_id || b.card_issue_id === b.issue_id) continue
			try {
				await this.linear.addBoardCard({ issueId: b.issue_id, url: `${this.origin}/f/${b.board_id}`, title: b.name })
				this.store.setCardIssue(b.board_id, b.issue_id)
			} catch (e) {
				this.store.log('warn', `Couldn't add the board card to ${b.issue_key}: ${e.message}`)
				this.store.setCardIssue(b.board_id, b.issue_id) // cosmetic; don't retry forever
			}
		}
		// Hold a live connection to every linked board, and to boards with synced threads.
		const exists = new Set(boards.map((b) => b.boardId))
		const wanted = new Set([
			...this.store.boards().filter((b) => b.issue_id && exists.has(b.board_id)).map((b) => b.board_id),
			...this.store.boardsWithThreads().filter((id) => exists.has(id)),
		])
		for (const id of wanted) if (!this.clients.has(id) && !this.connecting.has(id)) this.connectBoard(id)
		for (const [id, c] of this.clients) if (!wanted.has(id)) c.close()
	}

	async connectBoard(boardId) {
		this.connecting.add(boardId)
		try {
			const info = await this.office.board(boardId)
			const client = new SyncClient({
				origin: this.origin,
				boardId,
				schema: info.schema.serialized,
				headers: this.office.headers,
			})
			// Always load the whole board (they're small). Resuming from a clock would only send what
			// changed, without the threads those changes belong to. The bridge's own tables dedupe.
			client.serverClock = -1
			client.on('records', (changes, source) => this.onBoardRecords(boardId, client, changes, source))
			client.on('close', () => {
				if (this.clients.get(boardId) === client) this.clients.delete(boardId)
			})
			await client.connect()
			this.clients.set(boardId, client)
			// Records that arrived in the connect message were handled before we were registered.
			this.onBoardRecords(boardId, client, { put: [...client.records.values()] }, 'connect')
		} catch (e) {
			this.store.log('warn', `Couldn't open board ${boardId}: ${e.message}`)
		} finally {
			this.connecting.delete(boardId)
		}
	}

	onBoardRecords(boardId, client, { put = [] }, source) {
		if (source === 'self' || !this.clients.has(boardId)) return
		for (const r of put) if (r.typeName === 'instance_presence') this.noticeDevice(boardId, r, source)

		const board = this.store.board(boardId)
		const comments = put
			.filter((r) => r.typeName === 'comment' && !r.isDeleted && !r.meta?.linear)
			.sort((a, b) => a.createdAt - b.createdAt)
		for (const c of comments) {
			if (this.store.comment(c.id)) continue
			const thread = client.records.get(c.threadId)
			if (!thread || thread.isDeleted) continue
			const mapped = this.store.thread(thread.id)
			if (mapped) {
				this.store.addComment({ tldraw_id: c.id, linear_id: randomUUID(), thread_id: thread.id, board_id: boardId, direction: 'to_linear', payload: { root: false }, created_at: c.createdAt })
				continue
			}
			// A new thread syncs only if the board was linked when the thread started.
			if (!board?.issue_id || thread.meta?.linear || thread.createdAt < board.linked_at) continue
			const first = [...client.records.values()]
				.filter((r) => r.typeName === 'comment' && r.threadId === thread.id && !r.isDeleted)
				.sort((a, b) => a.createdAt - b.createdAt)[0]
			if (first?.id !== c.id) continue // wait for the thread's first comment
			const rootId = randomUUID()
			this.store.db.exec('BEGIN')
			try {
				this.store.addThread({ thread_id: thread.id, board_id: boardId, issue_id: board.issue_id, root_linear_id: rootId, origin: 'board' })
				this.store.addComment({ tldraw_id: c.id, linear_id: rootId, thread_id: thread.id, board_id: boardId, direction: 'to_linear', payload: { root: true }, created_at: c.createdAt })
				this.store.db.exec('COMMIT')
			} catch (e) {
				this.store.db.exec('ROLLBACK')
				throw e
			}
		}
		this.store.setServerClock(boardId, client.serverClock)
		if (comments.length) this.kick()
	}

	// ---------- who wrote it ----------

	/**
	 * tldraw stamps comments with a per-device id. When a device first shows up on a board right
	 * after exactly one signed-in person opened a connection to that board, it's theirs.
	 */
	noticeDevice(boardId, presence, source) {
		const deviceId = String(presence.userId ?? '').replace(/^user:/, '')
		if (!deviceId || this.store.device(deviceId) || this.newDevices.has(deviceId)) return
		const seenAt = Date.now()
		this.newDevices.set(deviceId, seenAt)
		setTimeout(async () => {
			try {
				// On (re)connect we may see people who joined a while ago; look further back then.
				const since = seenAt - (source === 'connect' ? 10 * 60_000 : DEVICE_WINDOW_MS)
				const conns = await this.office.connections(boardId, since)
				const people = new Map(conns.filter((c) => c.at <= seenAt).map((c) => [c.person.id, c.person]))
				const client = this.clients.get(boardId)
				const devicesHere = new Set(
					[...(client?.records.values() ?? [])].filter((r) => r.typeName === 'instance_presence').map((r) => r.userId)
				)
				const unambiguous = people.size === 1 && (source !== 'connect' || devicesHere.size === 1)
				if (unambiguous) {
					const [person] = people.values()
					this.store.bindDevice(deviceId, person.id, person.name)
				}
			} catch (e) {
				this.store.log('warn', `Couldn't check who joined a board: ${e.message}`)
			} finally {
				this.newDevices.delete(deviceId)
			}
		}, 1500)
	}

	/** { name, email } for a tldraw author id. */
	async authorOf(authorId) {
		const { people, users } = await this.office.directory()
		const agent = /^agent:(.+):([^:]*)$/.exec(authorId)
		if (agent) {
			const owner = agent[2] ? await this.authorOf(agent[2]) : null
			const known = owner && owner.name !== 'Someone'
			return { name: known ? `${agent[1]} (${owner.name}'s agent)` : `${agent[1]} (agent)`, email: null }
		}
		if (isSignInId(authorId)) {
			const p = people.find((x) => x.id === authorId) ?? users.find((x) => x.id === authorId)
			return { name: p?.name || emailOf(authorId) || 'Someone', email: emailOf(authorId) }
		}
		const device = this.store.device(authorId)
		if (device) return { name: device.name, email: emailOf(device.person_id) }
		// Fallback: the name the device reports, if it matches exactly one signed-in person.
		const shown = users.find((u) => u.id === authorId)?.name
		const matches = shown ? people.filter((p) => p.name === shown) : []
		if (matches.length === 1) return { name: shown, email: emailOf(matches[0].id) }
		return { name: shown || 'Someone', email: null }
	}

	// ---------- board -> Linear ----------

	async drain() {
		if (!this.linear) return
		for (const row of this.store.due('to_linear')) await this.sendToLinear(row)
		for (const row of this.store.due('to_board')) await this.sendToBoard(row)
	}

	async sendToLinear(row) {
		const client = this.clients.get(row.board_id)
		const thread = this.store.thread(row.thread_id)
		const comment = client?.records.get(row.tldraw_id)
		if (!client) return // board not open right now; try again later
		if (!comment || comment.isDeleted) {
			this.store.log('warn', 'A board comment was deleted before it reached Linear; skipped it.')
			return this.store.markDone(row.tldraw_id)
		}
		const payload = JSON.parse(row.payload)
		let parentId
		if (!payload.root) {
			const root = this.store.commentByLinear(thread.root_linear_id)
			if (root?.direction === 'to_linear' && root.status !== 'done') return // the thread's first comment goes first
			parentId = thread.root_linear_id
		}
		try {
			const body = await this.linearBody(comment, client.records.get(row.thread_id), row.board_id, payload.root)
			await this.linear.createComment({ id: row.linear_id, issueId: thread.issue_id, body, parentId })
			this.store.markDone(row.tldraw_id)
		} catch (e) {
			if (isDuplicateId(e)) return this.store.markDone(row.tldraw_id)
			if (row.attempts === 0) this.store.log('warn', `Comment didn't reach Linear yet (will retry): ${e.message}`)
			this.store.markRetry(row.tldraw_id, e.message, row.attempts)
		}
	}

	async linearBody(comment, thread, boardId, root) {
		const author = await this.authorOf(comment.authorId)
		const { people } = await this.office.directory()
		const mention = (attrs) => {
			const user = this.linearUserByEmail(isSignInId(attrs.id) ? emailOf(attrs.id) : null)
			if (user) return user.url
			return `@${attrs.label ?? people.find((p) => p.id === attrs.id)?.name ?? 'someone'}`
		}
		const text = toMarkdown(comment.body, { mention }) || '_(empty comment)_'
		// Comments are posted with the connected person's key, so Linear shows them as that person.
		// Name the board author only when it's someone else.
		const poster = this.store.getJson('linear_account')?.viewer?.email?.toLowerCase()
		const byPoster = Boolean(author.email && author.email === poster)
		if (!root) return byPoster ? text : `**${author.name}:** ${text}`
		const board = this.store.board(boardId)
		const link = boardLink(this.origin, boardId, thread)
		const where = `[${board?.name ?? 'a board'}](${link})`
		let body = `${byPoster ? 'On' : `**${author.name}** on`} ${where}:\n\n${text}`
		// The board's owner follows threads that start on their board.
		const owner = (await this.office.access(boardId)).access.find((a) => a.role === 'owner')
		const ownerEmail = owner && isSignInId(owner.userId) ? emailOf(owner.userId) : null
		const ownerUser = ownerEmail && ownerEmail !== author.email ? this.linearUserByEmail(ownerEmail) : null
		if (ownerUser && !text.includes(ownerUser.url)) body += `\n\ncc ${ownerUser.url}`
		return body
	}

	// ---------- board links pasted into Linear ----------

	async scanBoardLinks() {
		if (!this.linear) return
		const prefix = `${this.origin}/f/`
		const cursor = this.store.get('links_cursor') ?? new Date(Date.now() - LINKS_LOOKBACK_MS).toISOString()
		const since = new Date(Date.parse(cursor) - LINEAR_OVERLAP_MS).toISOString()
		const found = await this.linear.linksTo(prefix, since)
		const boardIds = new Set((await this.office.boards()).map((b) => b.boardId))
		const pattern = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}([A-Za-z0-9_-]+)`, 'g')
		let newest = cursor
		let changed = false
		for (const f of found) {
			if (f.at > newest) newest = f.at
			if (f.commentId && this.store.commentByLinear(f.commentId)) continue // the bridge's own comments link back to boards
			for (const m of f.text.matchAll(pattern)) {
				if (!boardIds.has(m[1])) continue
				this.store.addRef({ board_id: m[1], issue_id: f.issue.id, issue_key: f.issue.identifier, issue_title: f.issue.title, issue_url: f.issue.url, at: f.at })
				changed = true
			}
		}
		this.store.set('links_cursor', newest)
		if (changed) this.guard('boards', () => this.syncBoards())
	}

	// ---------- Linear -> board ----------

	async pollLinear() {
		if (!this.linear) return
		const linkedIssues = this.store.boards().filter((b) => b.issue_id).map((b) => b.issue_id)
		const issues = [...new Set([...linkedIssues, ...this.store.issuesWithThreads()])]
		const cursor = this.store.get('linear_cursor') ?? new Date().toISOString()
		const since = new Date(Date.parse(cursor) - LINEAR_OVERLAP_MS).toISOString()
		const found = await this.linear.commentsSince(issues, since)
		let newest = cursor
		for (const c of found) {
			if (c.createdAt > newest) newest = c.createdAt
			this.takeLinearComment(c)
		}
		this.store.set('linear_cursor', newest)
	}

	/** Called by polling (and, in production, the webhook). Safe to call twice. */
	takeLinearComment(c) {
		if (this.store.commentByLinear(c.id)) return // ours, or already brought over
		const created = Date.parse(c.createdAt)
		if (c.parent) {
			const thread = this.store.threadByRoot(c.parent.id)
			if (!thread) return // a Linear thread that isn't on any board
			this.store.addComment({ tldraw_id: `comment:${randomId()}`, linear_id: c.id, thread_id: thread.thread_id, board_id: thread.board_id, direction: 'to_board', payload: { linear: c }, created_at: created })
		} else {
			// Several boards can share a ticket; a new thread goes to the one used most recently.
			const board = this.store
				.boards()
				.filter((b) => b.issue_id === c.issue?.id && b.linked_at <= created)
				.sort((a, b) => (b.active_at ?? 0) - (a.active_at ?? 0))[0]
			if (!board) return
			const threadId = `comment-thread:${randomId()}`
			this.store.db.exec('BEGIN')
			try {
				this.store.addThread({ thread_id: threadId, board_id: board.board_id, issue_id: c.issue.id, root_linear_id: c.id, origin: 'linear' })
				this.store.addComment({ tldraw_id: `comment:${randomId()}`, linear_id: c.id, thread_id: threadId, board_id: board.board_id, direction: 'to_board', payload: { linear: c, newThread: true }, created_at: created })
				this.store.db.exec('COMMIT')
			} catch (e) {
				this.store.db.exec('ROLLBACK')
				throw e
			}
		}
		this.kick()
	}

	async sendToBoard(row) {
		const client = this.clients.get(row.board_id)
		if (!client) return
		const { linear: c, newThread } = JSON.parse(row.payload)
		try {
			const { people } = await this.office.directory()
			const personFor = (email) => (email ? people.find((p) => emailOf(p.id) === email.toLowerCase()) : null)
			const author = personFor(c.user?.email)
			const resolveMention = (token) => {
				const u = token.startsWith('@')
					? this.linearUsers.find((x) => x.displayName === token.slice(1))
					: this.linearUsers.find((x) => x.url === token)
				if (!u) return null
				const p = personFor(u.email)
				return p ? { id: p.id, label: p.name } : { text: `@${u.name}` }
			}
			const body = fromMarkdown(c.body ?? '', { resolveMention })
			if (!author && c.user?.name) {
				// They've never signed in to tldraw, so the app couldn't show their name. Say it.
				const first = body.content[0] ?? (body.content[0] = { type: 'paragraph', content: [] })
				first.content = [{ type: 'text', text: `${c.user.name}: `, marks: [{ type: 'bold' }] }, ...(first.content ?? [])]
			}
			const authorId = author?.id ?? this.self.id
			const records = []
			let thread = client.records.get(row.thread_id)
			if (newThread && !thread) {
				thread = {
					id: row.thread_id, typeName: 'comment-thread', pageId: this.firstPage(client).id,
					anchor: { type: 'point', ...this.linearPinSpot(client) }, createdBy: authorId,
					createdAt: Date.parse(c.createdAt), resolved: null, isDeleted: false, meta: { linear: { commentId: c.id } },
				}
				records.push(thread)
			}
			if (!thread || thread.isDeleted) {
				this.store.log('warn', `A Linear reply's board thread was deleted; skipped it.`)
				return this.store.markDone(row.tldraw_id)
			}
			records.push({
				id: row.tldraw_id, typeName: 'comment', threadId: thread.id, pageId: thread.pageId, authorId,
				createdAt: Date.parse(c.createdAt), editedAt: null, body, isDeleted: false, meta: { linear: { commentId: c.id } },
			})
			const result = await client.put(records)
			if (result.action === 'discard') throw new Error('the board refused the comment')
			this.store.markDone(row.tldraw_id)
		} catch (e) {
			if (row.attempts === 0) this.store.log('warn', `Linear comment didn't reach the board yet (will retry): ${e.message}`)
			this.store.markRetry(row.tldraw_id, e.message, row.attempts)
		}
	}

	firstPage(client) {
		return [...client.records.values()].filter((r) => r.typeName === 'page').sort((a, b) => (a.index < b.index ? -1 : 1))[0]
	}

	/** Threads started in Linear get a pin just above-left of the board's content, stacked. */
	linearPinSpot(client) {
		const page = this.firstPage(client)
		const shapes = [...client.records.values()].filter((r) => r.typeName === 'shape' && r.parentId === page.id)
		const x = shapes.length ? Math.min(...shapes.map((s) => s.x)) - 60 : 0
		const y = shapes.length ? Math.min(...shapes.map((s) => s.y)) - 60 : 0
		const already = [...client.records.values()].filter((r) => r.typeName === 'comment-thread' && r.meta?.linear && !r.isDeleted).length
		return { x, y: y + already * 48 }
	}

	// ---------- status for the settings page ----------

	status() {
		const account = this.store.getJson('linear_account')
		const boards = this.store.boards().map((b) => ({
			...b,
			threads: this.store.threadCount(b.board_id),
			live: this.clients.has(b.board_id),
		}))
		return {
			connected: Boolean(this.linear),
			account,
			origin: this.origin,
			boards,
			counts: this.store.counts(),
			stuck: this.store.stuck().map((r) => ({ ...r, preview: this.preview(r) })),
			events: this.store.events(),
		}
	}

	preview(row) {
		const p = JSON.parse(row.payload)
		if (p.linear) return p.linear.body?.slice(0, 80)
		const c = this.clients.get(row.board_id)?.records.get(row.tldraw_id)
		return c ? toPlainText(c.body).slice(0, 80) : ''
	}
}
