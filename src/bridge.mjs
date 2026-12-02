// The sync engine: tldraw office boards <-> Linear issue comments.
//
// Every comment goes through the outbox (store.comments) before it's sent anywhere, with ids
// chosen up front, so a crash or restart retries rather than losing or duplicating it.
// Jobs run on timers and never throw: failures are recorded and surface through health().
import { boardLink } from './deep-link.mjs'
import { boardCommentIdFor, boardThreadIdFor, linearIdFor, stableUuid } from './ids.mjs'
import { emojiForLinear, linearNameFor } from './emoji.mjs'
import { Linear, LinearError, OWN_CARD_SUBTITLES } from './linear.mjs'
import { refreshTokens } from './linear-oauth.mjs'
import { emailOf, isSignInId } from './office.mjs'
import { fromMarkdown, toMarkdown, toPlainText } from './richtext.mjs'
import { SyncClient } from './sync-client.mjs'

// Linear allows 2,500 requests an hour per person for API keys (shared with everything else using
// that person's account) and 5,000 for an app. Polling costs ~180 (comments, every 20 s) + ~60
// (links, every minute) + ~30 (reactions) + ~6 (people) an hour; with the webhook, comments are
// polled every 2 min and reactions every 15.
const EVERY = { boards: 5_000, linear: 20_000, links: 60_000, drain: 2_000, users: 10 * 60_000, reactions: 60_000 }
// Reactions: re-read those on comments from the last 30 days, every 2 minutes, or every 15 with the
// webhook (which delivers them at once).
const REACTIONS_LOOKBACK_MS = 30 * 24 * 3600_000
const REACTIONS_EVERY_MS = 2 * 60_000
const REACTIONS_WITH_WEBHOOK_MS = 15 * 60_000
const REACTIONS_DEBOUNCE_MS = 500
const MIN_MS_BETWEEN_POSTS = 1_000
const POLL_WITH_WEBHOOK_MS = 2 * 60_000 // with the webhook, polling is only a safety net
const GIVE_UP_AFTER_MS = 24 * 3600_000 // then a person decides (settings page → Retry)
const LINKS_LOOKBACK_MS = 90 * 24 * 3600_000 // on first connect, pick up board links pasted in the last 90 days
const LINEAR_OVERLAP_MS = 2 * 60_000 // re-read a little history each poll; ids dedupe it
const DEVICE_WINDOW_MS = 1_500 // a new device appears ~0.1-0.5 s after its sign-in connects
// A job failure enters the activity log only once it has lasted this long (the same threshold as
// health), then once more when the job recovers. Brief failures, e.g. while a laptop sleeps, don't.
const OUTAGE_MS = 2 * 60_000
const JOB_LABEL = {
	linear: 'Checking Linear for new comments',
	links: 'Checking Linear for pasted board links',
	users: 'Loading Linear people',
	boards: 'Reaching tldraw office',
	drain: 'Sending comments',
	reactions: 'Syncing reactions',
}

// Health thresholds.
const JOB_STALE_MS = 3 * 60_000
const BOARD_DOWN_MS = 2 * 60_000
const WAITING_TOO_LONG_MS = 10 * 60_000

/** First "<TEAMKEY>-<number>" in a board name whose team key exists in the workspace. */
export function ticketKeyIn(name, teamKeys) {
	for (const m of (name ?? '').matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9})-(\d+)(?![A-Za-z0-9])/g)) {
		const key = m[1].toUpperCase()
		if (teamKeys.includes(key)) return `${key}-${m[2]}`
	}
	return null
}

/** Escape text for use inside Linear markdown (names, board titles). */
export const mdText = (s) => String(s ?? '').replace(/([\\`*_[\]<>#|~])/g, '\\$1')

/** Board ids in `text` that are links to this server's boards. */
export function boardIdsIn(text, origin) {
	const prefix = `${origin}/f/`
	const re = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}([A-Za-z0-9_-]+)`, 'g')
	return [...new Set([...(text ?? '').matchAll(re)].map((m) => m[1]))]
}

export class Bridge {
	/**
	 * @param {{ store: ReturnType<typeof import('./store.mjs').openStore>, office: import('./office.mjs').Office,
	 *   makeLinear?: (credential: import('./linear.mjs').Credential) => Linear, makeClient?: (opts: any) => SyncClient,
	 *   now?: () => number, oauth?: ReturnType<typeof import('./linear-oauth.mjs').oauthConfig>, webhookSecret?: string | null }} deps
	 */
	constructor({ store, office, makeLinear = (c) => new Linear(c), makeClient = (opts) => new SyncClient(opts), now = Date.now, oauth = null, webhookSecret = null }) {
		this.store = store
		this.office = office
		this.oauth = oauth
		this.webhookSecret = webhookSecret
		this.lastPollAt = 0
		this.lastWebhookAt = 0
		this.makeLinear = makeLinear
		this.makeClient = makeClient
		this.now = now
		/** @type {Linear | null} */
		this.linear = null
		/** @type {any[]} */
		this.linearUsers = []
		/** @type {Map<string, SyncClient>} */
		this.clients = new Map()
		this.connecting = new Set()
		/** Bumped when every board connection is closed, so connections still opening are dropped. */
		this.generation = 0
		/** @type {NodeJS.Timeout[]} */
		this.timers = []
		/** @type {Record<string, { busySince?: number, lastOk?: number, pausedAt?: number, lastError?: any, lastErrorAt?: number, failingSince?: number, outageLogged?: boolean }>} */
		this.jobs = {}
		/** boards the bridge wants open but isn't connected to -> since when */
		this.boardDownSince = new Map()
		/** presence record ids already seen, per board */
		this.seenPresence = new Map()
		this.refusedLinks = new Set()
		/** @type {Map<string, Linear>} Linear clients that post as a person, by email */
		this.personClients = new Map()
		/** @type {Set<string>} Linear comment ids whose reactions changed on a board, awaiting sync */
		this.reactionsDue = new Set()
		/** @type {Set<string>} reaction refusals already logged */
		this.reactionRefusals = new Set()
		/** @type {Set<string> | null} board ids tldraw office has, as of the last check */
		this.existingBoards = null
		this.lastPostAt = 0
		this.startedAt = now()
		/** @type {number | null} when every board the bridge wants had loaded once */
		this.boardsReadyAt = null
		this.origin = ''
		this.self = { id: '', name: 'Linear' }
	}

	// ---------- lifecycle ----------

	async start() {
		const info = await this.office.info()
		this.origin = info.origin
		this.self = await this.office.get('/_bridge/whoami')
		const credential = this.storedCredential()
		if (credential) this.linear = this.makeLinear(credential)
		const every = (name, fn) => {
			const run = () => this.guard(name, fn)
			this.timers.push(setInterval(run, EVERY[name]))
			run()
		}
		every('users', () => this.refreshLinearUsers())
		every('boards', () => this.syncBoards())
		every('linear', () => this.pollLinear())
		every('links', () => this.scanBoardLinks())
		every('drain', () => this.drain())
		every('reactions', () => this.pollReactions())
	}

	stop() {
		this.generation++
		for (const t of this.timers) clearInterval(t)
		for (const c of this.clients.values()) c.close()
		this.clients.clear()
	}

	/** Runs one named job at a time and records how it went. Never throws. */
	async guard(name, fn) {
		const job = (this.jobs[name] ??= {})
		if (job.busySince || (!this.linear && name !== 'boards')) return
		// When Linear's quota runs low, skip the optional work and keep only sending. A deliberate
		// pause isn't a failure: health counts staleness from the last pause, not the last run.
		if (['links', 'users'].includes(name) && this.linear?.quotaLow) {
			job.pausedAt = this.now()
			return
		}
		job.busySince = this.now()
		try {
			// A job that returns SKIPPED did no work: it neither succeeded nor failed, so it must not
			// clear an earlier error (e.g. polling paused because the webhook delivers comments).
			if ((await fn()) !== SKIPPED) {
				if (job.outageLogged) this.store.log('info', `${JOB_LABEL[name]} is working again (failed for ${ago(job.failingSince ?? this.now(), this.now())}).`)
				job.lastOk = this.now()
				if (name === 'linear') this.store.set('last_linear_check', String(job.lastOk)) // survives restarts
				job.lastError = null
				job.failingSince = undefined
				job.outageLogged = false
			}
		} catch (e) {
			const now = this.now()
			job.failingSince ??= now
			job.lastError = e
			job.lastErrorAt = now
			// Every failure goes to the process log (journalctl); the activity log gets outages only.
			console.error(JSON.stringify({ time: new Date(now).toISOString(), level: 'warn', job: name, message: e.message }))
			if (!job.outageLogged && (e.isAuth || now - job.failingSince >= OUTAGE_MS)) {
				this.store.log('error', `${JOB_LABEL[name]} has failed since ${new Date(job.failingSince).toISOString().slice(0, 16).replace('T', ' ')} UTC: ${e.message}`)
				job.outageLogged = true
			}
		} finally {
			job.busySince = undefined
		}
	}

	kick = () => setImmediate(() => this.guard('drain', () => this.drain()))

	// ---------- connecting Linear ----------

	/** The saved Linear credential: app tokens ("Connect with Linear") or a personal API key. */
	storedCredential() {
		const tokens = this.store.getJson('linear_oauth')
		if (tokens && this.oauth) return this.appCredential(tokens)
		return this.store.get('linear_api_key')
	}

	appCredential(tokens) {
		const credential = {
			tokens,
			refresh: (refreshToken) => refreshTokens(this.oauth, refreshToken),
			// Save only if this is still the connection in use: after a disconnect or reconnect, an
			// old connection finishing a refresh must not overwrite the current state.
			onRefresh: (next) => {
				const current = this.store.getJson('linear_oauth')
				if (current && current.refreshToken === credential.tokens.refreshToken) this.store.setJson('linear_oauth', next)
			},
		}
		return credential
	}

	/**
	 * A person's Linear tokens from signing in (scopes read and write; before reactions were synced,
	 * read and comments:create). Used only while connected as the app; with an API key everything
	 * is posted as the key's owner.
	 */
	savePersonTokens(email, name, tokens) {
		email = email.toLowerCase()
		const before = this.store.personTokens(email)
		this.store.setPersonTokens(email, name, tokens)
		this.personClients.delete(email)
		if (before?.scope !== tokens.scope) this.store.log('info', `${name} granted Linear scopes ${tokens.scope || '(unknown)'}.`)
	}

	/** A Linear client that posts as this person, or null. */
	personLinear(email) {
		if (!email || !this.linear?.isApp || !this.oauth) return null
		email = email.toLowerCase()
		const cached = this.personClients.get(email)
		if (cached) return cached
		const tokens = this.store.personTokens(email)
		if (!tokens) return null
		const credential = {
			tokens,
			refresh: (refreshToken) => refreshTokens(this.oauth, refreshToken),
			// Save only if these are still the person's current tokens (they may have signed in again).
			onRefresh: (next) => {
				if (this.store.personTokens(email)?.refreshToken === credential.tokens.refreshToken) this.store.setPersonTokens(email, null, next)
			},
		}
		const client = this.makeLinear(credential)
		this.personClients.set(email, client)
		return client
	}

	/** Linear refused a person's tokens (revoked, or expired): post as the app until they sign in again. */
	forgetPersonTokens(email, client, why) {
		email = email.toLowerCase()
		// They may have signed in again while this client was failing: keep the new tokens.
		const failing = typeof client?.credential === 'object' ? client.credential.tokens.refreshToken : undefined
		if (this.store.personTokens(email)?.refreshToken !== failing) return void this.personClients.delete(email)
		this.store.deletePersonTokens(email)
		this.personClients.delete(email)
		this.store.log('warn', `Linear refused the permission ${email} gave to post as them (${why}). Their comments are posted by the app until they sign in again.`)
	}

	/** A person asked for their stored Linear tokens to be deleted. */
	forgetOwnTokens(email, name) {
		email = email.toLowerCase()
		if (!this.store.personTokens(email)) return
		this.store.deletePersonTokens(email)
		this.personClients.delete(email)
		this.store.log('info', `${name} deleted their stored Linear tokens.`)
	}

	/** Connect with a personal API key. Throws a readable error if Linear refuses it. */
	async connectLinear(apiKey, person) {
		await this.connect(apiKey.trim(), person, () => {
			this.store.set('linear_api_key', apiKey.trim())
			this.store.setJson('linear_oauth', null)
		})
	}

	/** Connect with the app tokens from "Connect with Linear". */
	async connectLinearApp(tokens, person) {
		await this.connect(this.appCredential(tokens), person, () => {
			this.store.setJson('linear_oauth', tokens)
			this.store.set('linear_api_key', null)
		})
	}

	async connect(credential, person, save) {
		const linear = this.makeLinear(credential)
		const viewer = await linear.viewer()
		const teams = await linear.teams()
		save()
		this.store.setJson('linear_account', { kind: linear.isApp ? 'app' : 'key', viewer, teams, connectedBy: person, connectedAt: this.now() })
		// Linear comments made before connecting stay in Linear.
		if (!this.store.get('linear_cursor')) this.store.set('linear_cursor', new Date(this.now()).toISOString())
		this.linear = linear
		this.jobs = {}
		await this.refreshLinearUsers()
		const as = linear.isApp ? 'as an app' : `with ${viewer.name}'s API key`
		this.store.log('info', `${person.name} connected Linear workspace ${viewer.organization.name} ${as}.`)
		this.guard('boards', () => this.syncBoards())
	}

	disconnectLinear(person) {
		this.store.set('linear_api_key', null)
		this.store.setJson('linear_oauth', null)
		this.store.setJson('linear_account', null)
		this.linear = null
		this.generation++
		for (const c of this.clients.values()) c.close()
		this.clients.clear()
		this.boardDownSince.clear()
		this.store.log('info', `${person.name} disconnected Linear.`)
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
		for (const b of boards) await this.updateLink(b, teamKeys)
		const exists = new Set(boards.map((b) => b.boardId))
		this.existingBoards = exists
		await this.updateBoardCards()

		// Hold a live connection to every linked board, and to boards with synced threads.
		const wanted = new Set([
			...this.store.boards().filter((b) => b.issue_id && exists.has(b.board_id)).map((b) => b.board_id),
			...this.store.boardsWithThreads().filter((id) => exists.has(id)),
		])
		for (const id of wanted) {
			if (this.clients.has(id)) {
				this.boardDownSince.delete(id)
				continue
			}
			if (!this.boardDownSince.has(id)) this.boardDownSince.set(id, this.now())
			if (!this.connecting.has(id)) this.connectBoard(id)
		}
		for (const id of this.boardDownSince.keys()) if (!wanted.has(id)) this.boardDownSince.delete(id)
		for (const [id, c] of this.clients) if (!wanted.has(id)) c.close()
		if (!this.boardsReadyAt && this.boardDownSince.size === 0 && this.connecting.size === 0) this.boardsReadyAt = this.now()
	}

	/** Work out which ticket a board belongs to: a ticket ID in its name wins, else the newest pasted link. */
	async updateLink(b, teamKeys) {
		const nameKey = ticketKeyIn(b.name, teamKeys)
		const pasted = nameKey ? null : this.store.latestBoardLink(b.boardId)
		const key = nameKey ?? pasted?.issue_key ?? null
		const known = this.store.board(b.boardId)
		const activeAt = Date.parse(b.lastActiveAt ?? '') || null
		const retryError = known?.link_error && this.now() - (known.seen_at ?? 0) > 60_000
		if (known && known.issue_key === key && !retryError) {
			if (known.name !== b.name || known.active_at !== activeAt) this.store.upsertBoard({ ...known, name: b.name, active_at: activeAt })
			return
		}
		const row = { board_id: b.boardId, name: b.name, issue_key: key, seen_at: this.now(), active_at: activeAt, link_source: null }
		let issue = null
		if (nameKey) {
			issue = await this.linear?.issue(nameKey)
			if (!issue) {
				row.link_error = `${nameKey} was not found in Linear, or the connection has no access to it`
				if (known?.link_error !== row.link_error) this.store.log('warn', `"${b.name}": ${row.link_error}`)
			}
		} else if (pasted) {
			issue = { id: pasted.issue_id, identifier: pasted.issue_key, title: pasted.issue_title, url: pasted.issue_url }
		} else if (known?.issue_id) {
			this.store.log('info', `"${b.name}" is no longer linked to an issue. Threads already synced continue to sync; new threads are not synced.`)
		}
		if (issue) {
			const same = known?.issue_id === issue.id
			Object.assign(row, {
				issue_id: issue.id, issue_title: issue.title, issue_url: issue.url,
				linked_at: same ? known.linked_at : this.now(), link_source: nameKey ? 'name' : 'link',
			})
			if (!same) {
				const how = nameKey ? 'issue identifier in the board name' : 'board link pasted in the issue'
				this.store.log('info', `"${b.name}" linked to ${issue.identifier} (${how}).`)
				// Already-open board: bring its existing threads over now.
				setImmediate(() => this.rescan(b.boardId))
			}
		}
		this.store.upsertBoard(row)
	}

	/**
	 * Show each linked board as a link card on its issue, and keep the card's title in step with the
	 * board: renamed when the board is, marked deleted when it's deleted.
	 */
	async updateBoardCards() {
		for (const b of this.store.boards()) {
			const deleted = this.boardGone(b.board_id)
			// An empty board list is more likely a hiccup than every board deleted: change nothing.
			if (deleted && this.existingBoards.size === 0) continue
			// A deleted board's card stays on the issue it was on; it's no longer linked to one.
			const issueId = deleted ? b.card_issue_id : b.issue_id
			if (!issueId) continue
			const title = deleted ? `${b.name ?? 'Board'} (deleted)` : b.name ?? 'Board'
			if (b.card_issue_id === issueId && (b.card_title ?? b.name) === title) continue
			try {
				await this.linear?.addBoardCard({ issueId, url: `${this.origin}/f/${b.board_id}`, title, deleted })
			} catch (e) {
				this.store.log('warn', `Updating the board link on ${b.issue_key ?? 'an issue'} failed: ${e.message}`)
			}
			this.store.setCard(b.board_id, issueId, title) // cosmetic: one try per change
		}
	}

	async connectBoard(boardId) {
		this.connecting.add(boardId)
		const generation = this.generation
		try {
			const info = await this.office.board(boardId)
			const client = this.makeClient({ origin: this.origin, boardId, schema: info.schema.serialized, headers: this.office.headers })
			// Always load the whole board (they're small). Resuming from a clock would only send what
			// changed, without the threads those changes belong to. The outbox dedupes.
			client.serverClock = -1
			client.on('error', (e) => this.store.log('warn', `Board ${this.boardName(boardId)}: ${e.message}`))
			client.on('records', (changes, source) => this.safely(() => this.onBoardRecords(boardId, client, changes, source)))
			client.on('close', () => {
				if (this.clients.get(boardId) === client) this.clients.delete(boardId)
				this.seenPresence.delete(boardId)
			})
			await client.connect()
			// Disconnected or stopped while this was connecting: don't leave the new connection open.
			if (this.generation !== generation) return client.close()
			this.clients.set(boardId, client)
			this.seenPresence.set(boardId, new Set())
			// Records in the connect message arrived before the client was registered.
			this.onBoardRecords(boardId, client, { put: [...client.records.values()] }, 'connect')
		} catch (e) {
			this.store.log('warn', `Connecting to board ${this.boardName(boardId)} failed: ${e.message}`)
		} finally {
			this.connecting.delete(boardId)
		}
	}

	boardName = (id) => `"${this.store.board(id)?.name ?? id}"`

	/** Look at everything on an open board again (after its link or the bridge's records changed). */
	rescan(boardId) {
		const client = this.clients.get(boardId)
		if (client) this.safely(() => this.onBoardRecords(boardId, client, { put: [...client.records.values()] }, 'connect'))
	}

	/** Run an event handler; a bug in it is logged, never thrown into the socket's event loop. */
	safely(fn) {
		try {
			fn()
		} catch (e) {
			this.store.log('error', `Processing a board change failed: ${e.stack ?? e.message}`)
		}
	}

	onBoardRecords(boardId, client, { put = [], removed = [] }, source) {
		if (source === 'self' || this.clients.get(boardId) !== client) return
		for (const r of put) if (r.typeName === 'instance_presence') this.noticePresence(boardId, client, r, source)
		if (source !== 'connect') {
			const reacted = [
				...put.filter((r) => r.typeName === 'comment-reaction').map((r) => r.commentId),
				...removed.map(reactionCommentId).filter(Boolean),
			]
			if (reacted.length) this.reactionsChangedOnBoard(reacted)
		}

		const board = this.store.board(boardId)
		const comments = put
			.filter((r) => r.typeName === 'comment' && !r.isDeleted && !r.meta?.linear)
			.sort((a, b) => a.createdAt - b.createdAt)
		let queued = 0
		for (const c of comments) {
			if (this.store.comment(c.id)) continue
			const thread = client.records.get(c.threadId)
			if (!thread || thread.isDeleted) continue
			if (this.store.thread(thread.id)) {
				this.store.addComment({ tldraw_id: c.id, linear_id: linearIdFor(c.id), thread_id: thread.id, board_id: boardId, direction: 'to_linear', payload: { root: false }, created_at: c.createdAt })
				queued++
				continue
			}
			// A thread that isn't synced yet goes to the board's ticket, unless it's resolved or came from Linear.
			if (!board?.issue_id || thread.meta?.linear || thread.resolved) continue
			const first = [...client.records.values()]
				.filter((r) => r.typeName === 'comment' && r.threadId === thread.id && !r.isDeleted)
				.sort((a, b) => a.createdAt - b.createdAt)[0]
			if (first?.id !== c.id) continue // the thread's first comment goes first
			const rootId = linearIdFor(c.id)
			this.store.tx(() => {
				this.store.addThread({ thread_id: thread.id, board_id: boardId, issue_id: board.issue_id, root_linear_id: rootId, origin: 'board' })
				this.store.addComment({ tldraw_id: c.id, linear_id: rootId, thread_id: thread.id, board_id: boardId, direction: 'to_linear', payload: { root: true }, created_at: c.createdAt })
			})
			queued++
		}
		if (queued) this.kick()
	}

	// ---------- who wrote it ----------

	/**
	 * tldraw stamps comments with a per-device id. When a device shows up on a board right after
	 * exactly one signed-in person opened a connection to that board, it's theirs. Every later
	 * sighting is checked again; if the evidence ever disagrees, the device is no longer trusted.
	 */
	noticePresence(boardId, client, presence, source) {
		const seen = this.seenPresence.get(boardId)
		if (!seen || seen.has(presence.id)) return
		seen.add(presence.id)
		const deviceId = String(presence.userId ?? '').replace(/^user:/, '')
		if (!deviceId) return
		// On (re)connect we see people who joined earlier; only an unmatched device that's alone on
		// the board can still be matched, against the last few minutes of connections.
		if (source === 'connect' && this.store.device(deviceId)) return
		const seenAt = this.now()
		setTimeout(async () => {
			try {
				const since = seenAt - (source === 'connect' ? 10 * 60_000 : DEVICE_WINDOW_MS)
				const conns = await this.office.connections(boardId, since)
				const recent = conns.filter((c) => c.at <= seenAt)
				// A connection without a sign-in (the bridge's own, or one the sign-in module let through)
				// could be the new device: can't tell.
				if (recent.some((c) => !c.person)) return
				const people = new Map(recent.map((c) => [c.person.id, c.person]))
				const devicesHere = new Set(client.byType('instance_presence').map((r) => r.userId))
				if (people.size !== 1 || (source === 'connect' && devicesHere.size !== 1)) return
				const [person] = people.values()
				if (this.store.bindDevice(deviceId, person.id, person.name) === 'conflict') {
					this.store.log('warn', `A device on ${this.boardName(boardId)} was used by more than one person; comments from it are attributed to "Someone".`)
				}
			} catch (e) {
				this.store.log('warn', `Identifying a device on ${this.boardName(boardId)} failed: ${e.message}`)
			}
		}, DEVICE_WINDOW_MS)
	}

	/** A signed-in person reported that this browser (tldraw device id) is theirs. */
	claimDevice(deviceId, person) {
		if (this.store.bindDevice(deviceId, person.id, person.name) === 'conflict') {
			this.store.log('warn', `A browser was used by more than one person; comments from it are attributed to "Someone".`)
		}
	}

	/** { name, email, agent? } for a tldraw author id. `email` is set only when the identity is verified. */
	async authorOf(authorId) {
		const { people, users } = await this.office.directory()
		const agent = /^agent:(.+):([^:]*)$/.exec(authorId)
		if (agent) {
			const owner = agent[2] ? await this.authorOf(agent[2]) : null
			const known = owner && owner.email
			return { name: known ? `${agent[1]} (${owner.name}'s agent)` : `${agent[1]} (agent)`, email: null, agent: true }
		}
		// A sign-in id as a comment's author is a claim, not proof: tldraw stamps comments with a
		// device id, so this only comes from a client that wrote it itself.
		if (isSignInId(authorId)) {
			const find = (d) => d.people.find((x) => x.id === authorId) ?? d.users.find((x) => x.id === authorId)
			// Someone who signed in for the first time moments ago isn't in the cached list yet.
			const p = find({ people, users }) ?? find(await this.office.directory({ maxAgeMs: 0 }))
			const email = emailOf(authorId)
			return { name: p?.name || this.linearUserByEmail(email)?.name || email || 'Someone', email, viaDevice: false }
		}
		const device = this.store.device(authorId)
		// The person's current name (they may have been renamed since the device was matched to them).
		if (device) return { name: people.find((p) => p.id === device.person_id)?.name || device.name, email: emailOf(device.person_id), viaDevice: true }
		// Unknown device: tldraw shows whatever name it chose for itself, which anyone can set.
		const shown = users.find((u) => u.id === authorId)?.name
		return { name: shown ? `${shown} (unverified)` : 'Someone', email: null }
	}

	// ---------- sending ----------

	/** Send everything that's due. One comment's failure never holds up the others. */
	async drain() {
		if (!this.linear) return
		for (const row of this.store.due('to_linear')) await this.attempt(row, () => this.sendToLinear(row))
		for (const row of this.store.due('to_board')) await this.attempt(row, () => this.sendToBoard(row))
	}

	async attempt(row, fn) {
		try {
			await fn()
		} catch (e) {
			const where = row.direction === 'to_linear' ? 'Linear' : 'the board'
			if (this.now() - row.queued_at > GIVE_UP_AFTER_MS) {
				this.store.log('error', `A comment could not be delivered to ${where} for 24 hours and was moved to Failed. Last error: ${e.message}`)
				return this.store.markFailed(row.tldraw_id, e.message)
			}
			if (e?.isAuth) (this.jobs.drain ??= {}).lastError = e
			if (row.attempts === 0) this.store.log('warn', `Delivering a comment to ${where} failed; retrying: ${e.message}`)
			this.store.markRetry(row.tldraw_id, e.message, row.attempts)
		}
	}

	/** True if tldraw office says the board is gone (not just: the bridge isn't connected to it). */
	boardGone = (boardId) => Boolean(this.existingBoards && !this.existingBoards.has(boardId))

	async sendToLinear(row) {
		if (this.boardGone(row.board_id)) return this.store.markSkipped(row.tldraw_id, 'the board was deleted')
		const client = this.clients.get(row.board_id)
		if (!client?.isOpen) return this.store.noteWaiting(row.tldraw_id, 'board not connected')
		const thread = this.store.thread(row.thread_id)
		const comment = client.records.get(row.tldraw_id)
		const payload = JSON.parse(row.payload)
		if (!thread || !comment || comment.isDeleted) {
			this.store.markSkipped(row.tldraw_id, 'deleted on the board before delivery')
			if (payload.root && thread) this.store.promoteRoot(row.thread_id)
			return
		}
		let parentId
		if (!payload.root) {
			const root = this.store.commentByLinear(thread.root_linear_id)
			if (root?.direction === 'to_linear' && root.status === 'pending') return // the thread's first comment goes first
			// The first comment gave up: fail the reply with it, so "Retry failed" brings both back, in order.
			if (root?.direction === 'to_linear' && root.status === 'failed') return this.store.markFailed(row.tldraw_id, "its thread's first comment could not be delivered")
			parentId = thread.root_linear_id
		}
		const { body, author, createAsUser, displayIconUrl } = await this.linearBody(comment, client.records.get(row.thread_id), row.board_id, payload.root)
		const wait = this.lastPostAt + MIN_MS_BETWEEN_POSTS - this.now()
		if (wait > 0) await new Promise((r) => setTimeout(r, wait))
		this.lastPostAt = this.now()
		const input = { id: row.linear_id, issueId: thread.issue_id, body, parentId }
		try {
			// As the author themselves when they've allowed it; otherwise by the app, under their name.
			const own = author.viaDevice ? this.personLinear(author.email) : null
			let posted = false
			if (own) {
				try {
					await own.createComment({ ...input, subscribe: true })
					posted = true
				} catch (e) {
					// Network trouble or rate limits: try again later, as them. Anything else that Linear
					// refused (permission, or the comment itself): post by the app instead, now.
					if (e?.code === 'network' || e?.code === 'RATELIMITED' || (e?.status ?? 0) >= 500) throw e
					// Only a refused token is forgotten (gql already tried refreshing it). A refusal of this
					// one comment, e.g. an issue the person can't see, leaves their permission in place.
					if (e?.isAuth) this.forgetPersonTokens(author.email, own, e.message)
				}
			}
			if (!posted) await this.linear.createComment({ ...input, createAsUser, displayIconUrl })
		} catch (e) {
			// Maybe an earlier attempt worked and only the answer was lost. Ask, don't guess.
			if (await this.linear.commentExists(row.linear_id)) return this.store.markDone(row.tldraw_id)
			// A reply to a thread someone deleted in Linear can never be posted.
			if (parentId && !(await this.linear.commentExists(parentId))) return this.store.markSkipped(row.tldraw_id, 'its thread was deleted in Linear')
			throw e
		}
		this.store.markDone(row.tldraw_id)
	}

	async linearBody(comment, thread, boardId, root) {
		const author = await this.authorOf(comment.authorId)
		const { people } = await this.office.directory()
		// Comments made before the board was linked are history: their @mentions become plain names
		// (no new notifications for things people already saw), and the board owner isn't cc'd.
		const backfill = comment.createdAt < (this.store.board(boardId)?.linked_at ?? 0)
		const mention = (attrs) => {
			// Mentions usually carry a sign-in id; a device id if the device has a name. The label is
			// what the writer picked from the list, so a unique name match is safe as a last resort.
			const byName = people.filter((p) => p.name && p.name === attrs.label)
			const signIn = isSignInId(attrs.id)
				? attrs.id
				: this.store.device(attrs.id)?.person_id ?? (byName.length === 1 ? byName[0].id : null)
			const user = backfill ? null : this.linearUserByEmail(signIn ? emailOf(signIn) : null)
			return user ? user.url : `@${mdText(attrs.label ?? 'someone')}`
		}
		const text = toMarkdown(comment.body, { mention }) || '_(empty comment)_'
		// Connected as an app, Linear shows the author ("Alice (via tldraw)"). With an API key,
		// comments appear as the key's owner, so the author is named in the text, unless it's them.
		const poster = this.store.getJson('linear_account')?.viewer?.email?.toLowerCase()
		const named = !this.linear.isApp && !(author.email && author.email === poster)
		// The name and picture Linear shows for them elsewhere.
		const linearUser = this.linearUserByEmail(author.email)
		// Agents have no Linear profile; they get the bridge's robot picture.
		const icon = author.agent ? `${this.origin}/linear/agent-icon.png` : linearUser?.avatarUrl ?? undefined
		const as = this.linear.isApp ? { createAsUser: linearUser?.displayName || author.name, displayIconUrl: icon } : {}
		if (!root) return { body: named ? `**${mdText(author.name)}:** ${text}` : text, author, ...as }
		const name = `**${mdText(author.name)}**`
		const board = this.store.board(boardId)
		const where = `[${mdText(board?.name ?? 'a board')}](${boardLink(this.origin, boardId, thread)})`
		const old = this.now() - comment.createdAt > 3600_000
		const when = old ? ` (${new Date(comment.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})` : ''
		let body = `${named ? `${name} on` : 'On'} ${where}${when}:\n\n${text}`
		// The board's owner follows threads that start on their board.
		const owner = (await this.office.access(boardId)).access.find((a) => a.role === 'owner')
		const ownerEmail = owner && isSignInId(owner.userId) ? emailOf(owner.userId) : null
		const ownerUser = ownerEmail && ownerEmail !== author.email ? this.linearUserByEmail(ownerEmail) : null
		if (ownerUser && !backfill && !text.includes(ownerUser.url)) body += `\n\ncc ${ownerUser.url}`
		return { body, author, ...as }
	}

	// ---------- board links pasted into Linear ----------

	async scanBoardLinks() {
		if (!this.linear) return
		const cursor = this.store.get('links_cursor') ?? new Date(this.now() - LINKS_LOOKBACK_MS).toISOString()
		const since = new Date(Date.parse(cursor) - LINEAR_OVERLAP_MS).toISOString()
		const scannedAt = new Date(this.now()).toISOString()
		const found = await this.linear.linksTo(`${this.origin}/f/`, since)
		const boardIds = new Set((await this.office.boards()).map((b) => b.boardId))
		let changed = false
		for (const f of found) {
			if (f.commentId && this.store.commentByLinear(f.commentId)) continue // the bridge's own comments link to boards
			for (const boardId of boardIdsIn(f.text, this.origin)) {
				if (!boardIds.has(boardId)) continue
				if (!(await this.mayLink(boardId, f))) continue
				const link = { board_id: boardId, source: f.source, issue_id: f.issue.id, issue_key: f.issue.identifier, issue_title: f.issue.title, issue_url: f.issue.url, first_seen: f.at ?? scannedAt }
				if (this.store.addBoardLink(link)) changed = true
			}
		}
		this.store.set('links_cursor', scannedAt)
		if (changed) this.guard('boards', () => this.syncBoards())
	}

	/**
	 * A pasted link may only link a board that the person who pasted it can open. Otherwise anyone
	 * who learned an invite-only board's URL could route its comments to a ticket they can read.
	 */
	async mayLink(boardId, place) {
		const { access, everyone } = await this.office.access(boardId)
		if (everyone && everyone !== 'none') return true
		const by = place.by?.toLowerCase()
		const ok = Boolean(by && access.some((a) => a.role !== 'none' && isSignInId(a.userId) && emailOf(a.userId) === by))
		const key = `${boardId}|${place.source}`
		if (!ok && !this.refusedLinks.has(key)) {
			this.refusedLinks.add(key)
			const who = place.by ?? 'an unknown person (Linear does not report who edits a description)'
			this.store.log('warn', `Not linked: ${place.issue.identifier} contains a link to invite-only board ${this.boardName(boardId)}, added by ${who}, who has no access to it.`)
		}
		return ok
	}

	// ---------- Linear -> board ----------

	async pollLinear() {
		if (!this.linear) return
		// Learn what's on the boards before taking comments from Linear, so that after losing its
		// records (e.g. a restored backup) the bridge recognises its own posts and existing threads.
		if (!this.boardsReadyAt && this.now() - this.startedAt < 2 * 60_000) return SKIPPED
		if (this.webhookSecret && this.now() - this.lastPollAt < POLL_WITH_WEBHOOK_MS) return SKIPPED
		this.lastPollAt = this.now()
		const issues = [...this.linearIssuesToWatch()]
		const cursor = this.store.get('linear_cursor') ?? new Date(this.now()).toISOString()
		const since = new Date(Date.parse(cursor) - LINEAR_OVERLAP_MS).toISOString()
		const found = await this.linear.commentsSince(issues, since)
		let newest = cursor
		for (const c of found) {
			if (c.createdAt > newest) newest = c.createdAt
			const taken = this.takeLinearComment(c)
			// With the webhook configured, polling should find nothing new. If it does, deliveries
			// aren't arriving: say so (comments still sync, up to 2 minutes late).
			if (taken && this.webhookSecret && this.now() - Date.parse(c.createdAt) > 60_000) this.webhookMissedAt = this.now()
		}
		this.store.set('linear_cursor', newest)
	}

	/**
	 * A verified webhook delivery from Linear (see web.mjs). New comments are fetched in full,
	 * since the payload has no author email; polling catches anything a delivery misses.
	 */
	async onWebhook(payload) {
		// Kept across restarts for the status page; written at most once a minute.
		if (this.now() - this.lastWebhookAt > 60_000) this.store.set('last_webhook', String(this.now()))
		this.lastWebhookAt = this.now()
		if (payload.type === 'OAuthApp' && payload.action === 'revoked') {
			// Also sent when one person revokes their own authorization: check the app's access first.
			if (!this.linear?.isApp) return
			try {
				await this.linear.viewer()
			} catch (e) {
				if (!e?.isAuth) return
				this.store.log('error', 'The Linear app was uninstalled from the workspace. Reconnect Linear.')
				;(this.jobs.linear ??= {}).lastError = new LinearError('Linear app access was revoked', { status: 401 })
			}
			return
		}
		if (!this.linear) return
		if (payload.type === 'Reaction') {
			const commentId = payload.data?.commentId
			if (this.boardsReadyAt && commentId && this.store.commentByLinear(commentId)) await this.syncReactions([commentId])
			return
		}
		if (payload.type === 'Comment' && this.store.commentByLinear(payload.data?.id)) return // posted by the bridge
		if (this.mentionsBoardLink(payload)) this.scanLinksSoon()
		if (payload.type !== 'Comment' || payload.action !== 'create') return
		// Before the boards have loaded, leave it to polling (see pollLinear).
		if (!this.boardsReadyAt) return
		// Linear sends every comment in the workspace; fetch only those on issues the bridge syncs.
		if (!this.linearIssuesToWatch().has(payload.data?.issueId)) return
		const c = await this.linear.comment(payload.data.id)
		if (c) this.takeLinearComment(c)
	}

	/**
	 * Whether a new top-level comment on a linked issue becomes a thread on the board. Off by default:
	 * such comments are usually about the issue as a whole, and a board comment needs a place on the
	 * board.
	 */
	get topLevelToBoard() {
		return this.store.get('top_level_to_board') === '1'
	}

	setTopLevelToBoard(on, person) {
		this.store.set('top_level_to_board', on ? '1' : null)
		this.store.log('info', `${person.name} turned ${on ? 'on' : 'off'} copying top-level Linear comments to boards.`)
	}

	/** Issues whose new Linear comments the bridge may bring to a board. */
	linearIssuesToWatch() {
		const linked = this.topLevelToBoard ? this.store.boards().filter((b) => b.issue_id).map((b) => b.issue_id) : []
		return new Set([...linked, ...this.store.issuesWithThreads()])
	}

	/** A webhook delivery that contains a link to one of this server's boards. */
	mentionsBoardLink(payload) {
		if (!['Comment', 'Issue', 'Attachment'].includes(payload.type) || payload.action === 'remove') return false
		if (payload.type === 'Attachment' && OWN_CARD_SUBTITLES.has(payload.data?.subtitle)) return false
		return Boolean(this.origin) && JSON.stringify(payload.data ?? {}).includes(`${this.origin}/f/`)
	}

	/** Check for pasted board links now rather than at the next scheduled check. */
	scanLinksSoon() {
		if (this.jobs.links?.busySince) {
			this.scanLinksAgain = true // the running check may have started before this link existed
			return
		}
		setImmediate(async () => {
			await this.guard('links', () => this.scanBoardLinks())
			if (this.scanLinksAgain) {
				this.scanLinksAgain = false
				this.scanLinksSoon()
			}
		})
	}

	// ---------- reactions (both ways) ----------

	async pollReactions() {
		if (!this.linear || !this.boardsReadyAt) return SKIPPED
		if (this.now() - (this.lastReactionsAt ?? 0) < (this.webhookSecret ? REACTIONS_WITH_WEBHOOK_MS : REACTIONS_EVERY_MS)) return SKIPPED
		this.lastReactionsAt = this.now()
		await this.syncReactions(this.store.commentsOnBoardsSince(this.now() - REACTIONS_LOOKBACK_MS).map((c) => c.linear_id))
	}

	/** Reactions on these board comments changed: bring Linear in line soon (changes come in bursts). */
	reactionsChangedOnBoard(tldrawCommentIds) {
		for (const id of tldrawCommentIds) {
			const row = this.store.comment(id)
			if (row?.status === 'done') this.reactionsDue.add(row.linear_id)
		}
		if (!this.reactionsDue.size || this.reactionsTimer) return
		this.reactionsTimer = setTimeout(() => {
			this.reactionsTimer = null
			const ids = [...this.reactionsDue]
			this.reactionsDue.clear()
			this.guard('reactions', () => this.syncReactions(ids))
		}, REACTIONS_DEBOUNCE_MS)
	}

	/**
	 * Make the reactions on these synced comments the same on the board and in Linear. Each pair
	 * (board reaction, Linear reaction) is a row in store.reactions; a side that lost its half of a
	 * pair had the reaction removed there, so the other half is removed too. Reactions are added and
	 * removed in Linear as the person who reacted, which needs their sign-in to include `write`;
	 * without it, their board reactions stay on the board. Runs one at a time.
	 */
	syncReactions(linearCommentIds) {
		const run = (this.reactionsRunning ?? Promise.resolve()).then(() => this.syncReactionsNow(linearCommentIds))
		this.reactionsRunning = run.catch(() => {})
		return run
	}

	async syncReactionsNow(linearCommentIds) {
		const rows = linearCommentIds.map((id) => this.store.commentByLinear(id)).filter((r) => r?.status === 'done')
		if (!rows.length || !this.linear) return
		const inLinear = await this.linear.reactionsOn(rows.map((r) => r.linear_id))
		const { people, users } = await this.office.directory()
		const provider = this.self.id.split(':')[0]
		for (const row of rows) {
			const reactions = inLinear.get(row.linear_id)
			const client = this.clients.get(row.board_id)
			const comment = client?.records.get(row.tldraw_id)
			if (!reactions || !client?.isOpen || !comment || comment.isDeleted) continue
			const pairs = this.store.reactionsOn(row.linear_id)
			const onBoard = new Map(client.byType('comment-reaction').filter((r) => r.commentId === row.tldraw_id).map((r) => [r.id, r]))
			const inLinearById = new Map(reactions.map((r) => [r.id, r]))
			const paired = new Set(pairs.map((p) => p.linear_id))
			const pairedOnBoard = new Set(pairs.map((p) => p.tldraw_id))
			const newPairs = []
			const gonePairs = []

			// Removed on one side: remove on the other.
			const removeFromBoard = []
			for (const p of pairs) {
				const linearHalf = inLinearById.get(p.linear_id)
				if (!linearHalf) {
					if (onBoard.has(p.tldraw_id)) removeFromBoard.push(p.tldraw_id)
					gonePairs.push(p.linear_id)
				} else if (!onBoard.has(p.tldraw_id)) {
					const email = linearHalf.user?.email
					const as = this.reactingAs(email)
					// Can't remove it as them: keep the pair, so it isn't copied back.
					if (as && (await this.reactAs(as, email, () => as.deleteReaction(p.linear_id)))) gonePairs.push(p.linear_id)
				}
			}

			// New in Linear: add to the board.
			const add = []
			for (const r of reactions) {
				if (paired.has(r.id)) continue
				const emoji = emojiForLinear(r.emoji)
				const email = r.user?.email?.toLowerCase()
				if (!emoji || !email) continue
				const person = people.find((p) => emailOf(p.id) === email)
				// As with comments: their named browser, so the reaction is theirs on the board.
				const userId = (person && this.namedDeviceOf(person.id, users)) ?? person?.id ?? `${provider}:${email}`
				const id = reactionRecordId(row.tldraw_id, userId, emoji)
				newPairs.push({ linear_id: r.id, comment_linear_id: row.linear_id, board_id: row.board_id, tldraw_id: id })
				pairedOnBoard.add(id)
				if (onBoard.has(id)) continue // they already reacted the same way on the board
				add.push({
					id, typeName: 'comment-reaction', commentId: row.tldraw_id, threadId: comment.threadId, pageId: comment.pageId,
					userId, emoji, createdAt: Date.parse(r.createdAt) || this.now(), meta: { linear: { reactionId: r.id } },
				})
			}
			if (add.length) {
				const result = await client.put(add)
				if (result.action === 'discard') throw new Error('the board refused a reaction')
			}
			if (removeFromBoard.length) await client.remove(removeFromBoard)

			// New on the board: add to Linear as the person who reacted.
			for (const b of onBoard.values()) {
				if (pairedOnBoard.has(b.id) || b.meta?.linear) continue
				const author = await this.authorOf(b.userId)
				const as = author.viaDevice ? this.reactingAs(author.email) : null
				if (!as) continue
				const id = stableUuid(`board-reaction:${b.id}`)
				const name = linearNameFor(b.emoji)
				// Already there: added by an earlier attempt, or they reacted the same way in Linear.
				const same = inLinearById.get(id) ?? reactions.find((r) => r.user?.email?.toLowerCase() === author.email && emojiForLinear(r.emoji) === b.emoji && !paired.has(r.id))
				if (!same && !(await this.reactAs(as, author.email, () => as.createReaction({ id, commentId: row.linear_id, emoji: name })))) continue
				newPairs.push({ linear_id: same?.id ?? id, comment_linear_id: row.linear_id, board_id: row.board_id, tldraw_id: b.id })
			}

			this.store.tx(() => {
				for (const p of newPairs) this.store.addReaction(p)
				for (const id of gonePairs) this.store.deleteReaction(id)
			})
		}
	}

	/**
	 * Add or remove a reaction as a person. False if Linear refused it: a refused token is
	 * forgotten (they sign in again); any other refusal is logged once and tried again later.
	 */
	async reactAs(client, email, fn) {
		try {
			await fn()
			return true
		} catch (e) {
			if (e?.code === 'network' || e?.code === 'RATELIMITED' || (e?.status ?? 0) >= 500) throw e
			if (e?.isAuth) this.forgetPersonTokens(email, client, e.message)
			else if (!this.reactionRefusals.has(e.message)) {
				this.reactionRefusals.add(e.message)
				this.store.log('warn', `Linear refused a reaction by ${email}: ${e.message}`)
			}
			return false
		}
	}

	/** A Linear client that can add and remove this person's reactions, or null. */
	reactingAs(email) {
		if (!email) return null
		const tokens = this.store.personTokens(email.toLowerCase())
		return tokens && hasScope(tokens, 'write') ? this.personLinear(email) : null
	}

	/** Called by polling and by the webhook. Safe to call twice. Returns true if it took the comment. */
	takeLinearComment(c) {
		if (this.store.commentByLinear(c.id)) return false // ours, or already brought over
		const created = Date.parse(c.createdAt)
		if (c.parent) {
			const thread = this.store.threadByRoot(c.parent.id)
			if (!thread) return false // a reply in a Linear-only thread
			this.store.addComment({ tldraw_id: boardCommentIdFor(c.id), linear_id: c.id, thread_id: thread.thread_id, board_id: thread.board_id, direction: 'to_board', payload: { linear: c }, created_at: created })
		} else {
			if (!this.topLevelToBoard) return false
			// Several boards can share an issue; a new thread goes to the one used most recently.
			const board = this.store
				.boards()
				.filter((b) => b.issue_id === c.issue?.id && (b.linked_at ?? Infinity) <= created && !this.boardGone(b.board_id))
				.sort((a, b) => (b.active_at ?? 0) - (a.active_at ?? 0))[0]
			if (!board) return false // posted before any board was linked to this issue, or none is now
			const threadId = boardThreadIdFor(c.id)
			this.store.tx(() => {
				this.store.addThread({ thread_id: threadId, board_id: board.board_id, issue_id: c.issue.id, root_linear_id: c.id, origin: 'linear' })
				this.store.addComment({ tldraw_id: boardCommentIdFor(c.id), linear_id: c.id, thread_id: threadId, board_id: board.board_id, direction: 'to_board', payload: { linear: c, newThread: true }, created_at: created })
			})
			// If the thread is already on the board (the bridge lost its records and is catching up),
			// replies made on the board since then can sync now that the thread is known again.
			this.rescan(board.board_id)
		}
		this.kick()
		return true
	}

	async sendToBoard(row) {
		if (this.boardGone(row.board_id)) return this.store.markSkipped(row.tldraw_id, 'the board was deleted')
		const client = this.clients.get(row.board_id)
		if (!client?.isOpen) return this.store.noteWaiting(row.tldraw_id, 'board not connected')
		// Already on the board (sent before the bridge lost its records), possibly deleted there since:
		// leave it as it is.
		if (client.records.has(row.tldraw_id)) return this.store.markDone(row.tldraw_id)
		const { linear: c, newThread } = JSON.parse(row.payload)
		// A Linear comment the bridge itself posted from this board (e.g. its records were restored
		// from an old backup and it didn't remember). Bringing it back would duplicate it.
		if (client.byType('comment').some((b) => linearIdFor(b.id) === c.id)) return this.store.markSkipped(row.tldraw_id, 'it came from this board')
		let { people, users } = await this.office.directory()
		const personFor = (email) => (email ? people.find((p) => emailOf(p.id) === email.toLowerCase()) : null)
		let author = personFor(c.user?.email)
		if (!author && c.user?.email) {
			// They may have signed in to tldraw since the cached list was fetched.
			;({ people, users } = await this.office.directory({ maxAgeMs: 0 }))
			author = personFor(c.user.email)
		}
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
		let device = author && this.namedDeviceOf(author.id, users)
		if (author && !device && this.store.devicesOf(author.id).length) {
			// Their device may have been named since the cached list was fetched.
			device = this.namedDeviceOf(author.id, (await this.office.directory({ maxAgeMs: 0 })).users)
		}
		const authorId = device ?? author?.id ?? this.self.id
		const records = []
		let thread = client.records.get(row.thread_id)
		if (newThread && !thread) {
			const page = client.byType('page').sort((a, b) => (a.index < b.index ? -1 : 1))[0]
			thread = {
				id: row.thread_id, typeName: 'comment-thread', pageId: page.id,
				anchor: { type: 'point', ...this.linearPinSpot(client, page.id) }, createdBy: authorId,
				createdAt: created(c), resolved: null, isDeleted: false, meta: { linear: { commentId: c.id } },
			}
			records.push(thread)
		}
		if (!thread || thread.isDeleted) return this.store.markSkipped(row.tldraw_id, 'its board thread was deleted')
		records.push({
			id: row.tldraw_id, typeName: 'comment', threadId: thread.id, pageId: thread.pageId, authorId,
			createdAt: created(c), editedAt: null, body, isDeleted: false, meta: { linear: { commentId: c.id } },
		})
		const result = await client.put(records)
		if (result.action === 'discard') throw new Error('the board refused the comment')
		this.store.markDone(row.tldraw_id)
	}

	/**
	 * tldraw shows a comment as "You" only if it carries your device's id. Use the person's device
	 * when tldraw knows a name for it, so they see "You" and everyone else sees their name. A
	 * device with no name would show as "Anonymous" to others, so then use their sign-in instead.
	 */
	namedDeviceOf(personId, users) {
		for (const d of this.store.devicesOf(personId)) if (users.find((u) => u.id === d.device_id)?.name) return d.device_id
		return null
	}

	/** Threads started in Linear get a pin just above-left of the page's content, stacked. */
	linearPinSpot(client, pageId) {
		const shapes = client.byType('shape').filter((r) => r.parentId === pageId)
		const x = shapes.length ? Math.min(...shapes.map((s) => s.x)) - 60 : 0
		const y = shapes.length ? Math.min(...shapes.map((s) => s.y)) - 60 : 0
		const already = client.byType('comment-thread').filter((r) => r.meta?.linear && !r.isDeleted).length
		return { x, y: y + already * 48 }
	}

	// ---------- health and status ----------

	/**
	 * Is syncing working? `problems` are written for people, and `public` versions leave out
	 * board and ticket names (the health URL is reachable without signing in).
	 */
	health() {
		const now = this.now()
		const problems = []
		const add = (message, publicMessage = message) => problems.push({ message, public: publicMessage })
		if (!this.linear) add('Linear is not connected.')
		else {
			if (['linear', 'links', 'users', 'drain'].some((j) => this.jobs[j]?.lastError?.isAuth)) {
				add('Linear rejected the credentials (revoked, expired, or the app was uninstalled). Disconnect and connect Linear again.', 'Linear rejected the credentials.')
			}
			if (this.webhookMissedAt && now - this.webhookMissedAt < 3600_000) {
				add('Polling found Linear comments that the webhook did not deliver. Check the webhook URL and signing secret in the Linear app; comments still sync, up to 2 minutes late.', 'Linear webhook deliveries are missing.')
			}
			// Since when a job has had no success or deliberate pause.
			const quietSince = (job) => Math.max(job?.lastOk ?? this.startedAt, job?.pausedAt ?? 0)
			const stale = (name) => {
				const job = this.jobs[name]
				return now - quietSince(job) > JOB_STALE_MS ? job : null
			}
			for (const [name, what] of [['linear', 'Checking Linear for new comments'], ['links', 'Checking Linear for pasted board links'], ['boards', 'Reaching tldraw office']]) {
				const job = stale(name)
				if (job) add(`${what} has failed for ${ago(quietSince(job), now)}${job.lastError ? `: ${job.lastError.message}` : ''}.`, `${what} is failing.`)
			}
			const drainBusy = this.jobs.drain?.busySince
			if (drainBusy && now - drainBusy > JOB_STALE_MS) add(`Sending has not completed for ${ago(drainBusy, now)}.`, 'Sending is stuck.')
			const down = [...this.boardDownSince].filter(([, since]) => now - since > BOARD_DOWN_MS)
			if (down.length) {
				add(`Not connected to ${down.length === 1 ? `board ${this.boardName(down[0][0])}` : `${down.length} linked boards`} for ${ago(Math.min(...down.map(([, s]) => s)), now)}.`, `Not connected to ${down.length} board(s).`)
			}
			const failedToday = this.store.failed().filter((r) => now - (r.done_at ?? 0) < 24 * 3600_000).length
			if (failedToday) add(`${failedToday} comment(s) moved to Failed in the last 24 hours.`, 'Comments failed to sync.')
			const oldest = this.store.oldestWaitingSince()
			if (oldest && now - oldest > WAITING_TOO_LONG_MS) add(`The oldest waiting comment has waited ${ago(oldest, now)}.`, 'Comments have been waiting more than 10 minutes.')
		}
		return {
			ok: problems.length === 0,
			problems,
			lastToLinear: this.store.lastDone('to_linear'),
			lastToBoard: this.store.lastDone('to_board'),
			lastLinearCheck: this.jobs.linear?.lastOk ?? (Number(this.store.get('last_linear_check')) || null),
		}
	}

	status() {
		// Boards deleted in tldraw office keep their records (for their synced threads) but aren't listed.
		const boards = this.store.boards().filter((b) => !this.boardGone(b.board_id)).map((b) => ({
			...b,
			threads: this.store.threadCount(b.board_id),
			live: Boolean(this.clients.get(b.board_id)?.isOpen),
		}))
		return {
			connected: Boolean(this.linear),
			account: this.store.getJson('linear_account'),
			origin: this.origin,
			boards,
			counts: this.store.counts(),
			waiting: this.store.waiting().map((r) => ({ ...r, preview: this.preview(r) })),
			failed: this.store.failed().map((r) => ({ ...r, preview: this.preview(r) })),
			events: this.store.events(),
			topLevelToBoard: this.topLevelToBoard,
			grants: this.store.personGrants(),
			appScope: this.store.getJson('linear_oauth')?.scope || null,
			webhook: Boolean(this.webhookSecret),
			lastWebhook: this.lastWebhookAt || Number(this.store.get('last_webhook')) || null,
			reactions: this.store.reactionCount(),
			health: this.health(),
		}
	}

	preview(row) {
		const p = JSON.parse(row.payload)
		if (p.linear) return p.linear.body?.slice(0, 80) ?? ''
		const c = this.clients.get(row.board_id)?.records.get(row.tldraw_id)
		return c ? toPlainText(c.body).slice(0, 80) : ''
	}
}

const created = (c) => Date.parse(c.createdAt)
const SKIPPED = Symbol('skipped')

/** "3 min", "2 h" … for messages. */
export function ago(t, now = Date.now()) {
	const s = Math.max(0, Math.round((now - t) / 1000))
	if (s < 90) return `${s} s`
	if (s < 5400) return `${Math.round(s / 60)} min`
	if (s < 129600) return `${Math.round(s / 3600)} h`
	return `${Math.round(s / 86400)} days`
}

/** Whether Linear tokens include a scope (`write` includes `comments:create`). */
export const hasScope = (tokens, scope) => (tokens?.scope ?? '').split(/[ ,]/).some((s) => s === scope || s === 'write' || s === 'admin')

/** The comment a tldraw office reaction id belongs to, or null if it isn't a reaction id. */
export function reactionCommentId(recordId) {
	const m = /^comment-reaction:([^:]+):/.exec(recordId)
	try {
		return m ? decodeURIComponent(m[1]) : null
	} catch {
		return null
	}
}

/** tldraw office's id for a reaction: one per comment, person and emoji. */
export const reactionRecordId = (commentId, userId, emoji) =>
	`comment-reaction:${encodeURIComponent(commentId)}:${encodeURIComponent(userId)}:${encodeURIComponent(emoji)}`
