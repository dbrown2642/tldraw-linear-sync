// The bridge's own state, in one SQLite file. Never touches tldraw office's files.
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * @typedef {{ board_id: string, name: string | null, issue_key: string | null, issue_id: string | null,
 *   issue_title: string | null, issue_url: string | null, link_error: string | null, linked_at: number | null,
 *   seen_at: number | null, active_at: number | null, link_source: string | null,
 *   card_issue_id: string | null, card_title: string | null }} BoardRow
 * @typedef {{ thread_id: string, board_id: string, issue_id: string, root_linear_id: string, origin: 'board' | 'linear',
 *   created_at: number }} ThreadRow
 * @typedef {{ tldraw_id: string, linear_id: string, thread_id: string, board_id: string,
 *   direction: 'to_linear' | 'to_board', status: 'pending' | 'done' | 'skipped' | 'failed', payload: string, attempts: number,
 *   next_try_at: number, error: string | null, created_at: number, queued_at: number, done_at: number | null }} CommentRow
 * @typedef {{ device_id: string, person_id: string, name: string | null, bound_at: number, conflict: number }} DeviceRow
 * @typedef {{ board_id: string, source: string, issue_id: string, issue_key: string, issue_title: string,
 *   issue_url: string, first_seen: string }} BoardLinkRow
 * @typedef {{ id: number, at: number, level: string, message: string }} EventRow
 */

/**
 * Schema changes, applied in order and recorded in PRAGMA user_version. Never edit an entry
 * that has shipped; add a new one. Entries can be SQL or a function for conditional steps.
 */
const MIGRATIONS = [
	// 1: the original schema (IF NOT EXISTS: databases from before versioning already have it).
	`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE IF NOT EXISTS boards (
		board_id TEXT PRIMARY KEY, name TEXT, issue_key TEXT, issue_id TEXT, issue_title TEXT, issue_url TEXT,
		link_error TEXT, linked_at INTEGER, server_clock INTEGER NOT NULL DEFAULT -1, seen_at INTEGER, active_at INTEGER
	);
	CREATE TABLE IF NOT EXISTS threads (
		thread_id TEXT PRIMARY KEY, board_id TEXT NOT NULL, issue_id TEXT NOT NULL,
		root_linear_id TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, created_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS comments (
		tldraw_id TEXT PRIMARY KEY, linear_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, board_id TEXT NOT NULL,
		direction TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
		attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL DEFAULT 0, error TEXT,
		created_at INTEGER NOT NULL, done_at INTEGER
	);
	CREATE INDEX IF NOT EXISTS comments_pending ON comments (status, created_at);
	CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, person_id TEXT NOT NULL, name TEXT, bound_at INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL);`,
	// 2: board cards, link sources, device conflicts, queue times.
	(db) => {
		addColumn(db, 'boards', 'link_source TEXT')
		addColumn(db, 'boards', 'card_issue_id TEXT')
		addColumn(db, 'devices', 'conflict INTEGER NOT NULL DEFAULT 0')
		addColumn(db, 'comments', 'queued_at INTEGER')
		db.exec(`UPDATE comments SET queued_at = coalesce(done_at, created_at) WHERE queued_at IS NULL`)
		// Board links pasted into tickets, one row per place the link appears. first_seen never
		// changes, so editing an old ticket can't make it "newest" again.
		db.exec(`DROP TABLE IF EXISTS board_refs;
			CREATE TABLE board_links (
				board_id TEXT NOT NULL, source TEXT NOT NULL, issue_id TEXT NOT NULL, issue_key TEXT, issue_title TEXT,
				issue_url TEXT, first_seen TEXT NOT NULL, PRIMARY KEY (board_id, source)
			);`)
	},
	// 3: migration 2 replaced the pasted-link table without rescanning, which would have left boards
	// linked by a pasted link unlinked. Forget the scan position so every link is found again.
	`DELETE FROM settings WHERE key = 'links_cursor';`,
	// 4: the title on a board's link card, so renames and deletions can update it.
	(db) => addColumn(db, 'boards', 'card_title TEXT'),
	// 5: each person's Linear tokens (from signing in), to post their comments as them.
	`CREATE TABLE person_tokens (email TEXT PRIMARY KEY, name TEXT, tokens TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
	// 6: Linear reactions copied to boards. A row stays while the reaction exists in Linear, so a
	// reaction removed on the board isn't copied again.
	`CREATE TABLE reactions (linear_id TEXT PRIMARY KEY, comment_linear_id TEXT NOT NULL, board_id TEXT NOT NULL, tldraw_id TEXT NOT NULL);
	CREATE INDEX reactions_comment ON reactions (comment_linear_id);`,
	// 7: the MCP sign-in server's records (clients, grants, codes, tokens), one row each; see mcp-auth.mjs.
	`CREATE TABLE oauth (
		model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, grant_id TEXT, uid TEXT, user_code TEXT,
		expires_at INTEGER, consumed_at INTEGER, PRIMARY KEY (model, id)
	);
	CREATE INDEX oauth_grant ON oauth (grant_id);
	CREATE INDEX oauth_uid ON oauth (uid);`,
	// 8: boards.server_clock was never used (every connection loads the whole board).
	`ALTER TABLE boards DROP COLUMN server_clock;`,
]

function addColumn(db, table, column) {
	const name = column.split(' ')[0]
	const has = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name)
	if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`)
}

function migrate(db) {
	const version = Number(db.prepare('PRAGMA user_version').get().user_version)
	for (let i = version; i < MIGRATIONS.length; i++) {
		db.exec('BEGIN')
		try {
			const step = MIGRATIONS[i]
			if (typeof step === 'string') db.exec(step)
			else step(db)
			db.exec(`PRAGMA user_version = ${i + 1}`)
			db.exec('COMMIT')
		} catch (e) {
			db.exec('ROLLBACK')
			throw new Error(`bridge database migration ${i + 1} failed: ${e.message}`)
		}
	}
}

export function openStore(path) {
	const dir = dirname(path)
	mkdirSync(dir, { recursive: true })
	// The database and its -wal/-shm files hold the Linear key. main.mjs sets umask 077 so they're
	// created private; tighten them too in case they already existed.
	const db = new DatabaseSync(path)
	db.exec('PRAGMA journal_mode = WAL')
	db.exec('PRAGMA busy_timeout = 5000')
	migrate(db)
	for (const f of [path, `${path}-wal`, `${path}-shm`]) {
		try {
			chmodSync(f, 0o600)
		} catch {} // -wal/-shm may not exist yet; umask covers them when they're created
	}
	const q = (sql) => db.prepare(sql)
	/** Rows come back untyped from node:sqlite; the typedefs above describe them. */
	const any = (v) => /** @type {any} */ (v)
	const tx = (fn) => {
		db.exec('BEGIN')
		try {
			const out = fn()
			db.exec('COMMIT')
			return out
		} catch (e) {
			db.exec('ROLLBACK')
			throw e
		}
	}

	const store = {
		db,
		tx,
		/** @returns {string | null} */
		get: (key) => /** @type {string | null} */ (any(q('SELECT value FROM settings WHERE key = ?').get(key))?.value ?? null),
		set: (key, value) =>
			value == null
				? q('DELETE FROM settings WHERE key = ?').run(key)
				: q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value),
		getJson: (key) => JSON.parse(store.get(key) ?? 'null'),
		setJson: (key, value) => store.set(key, value == null ? null : JSON.stringify(value)),

		// ----- boards -----
		board: (id) => /** @type {BoardRow | null} */ (any(q('SELECT * FROM boards WHERE board_id = ?').get(id)) ?? null),
		boards: () => /** @type {BoardRow[]} */ (any(q('SELECT * FROM boards ORDER BY name').all())),
		upsertBoard: (b) =>
			q(`INSERT INTO boards (board_id, name, issue_key, issue_id, issue_title, issue_url, link_error, linked_at, seen_at, active_at, link_source)
				VALUES ($board_id, $name, $issue_key, $issue_id, $issue_title, $issue_url, $link_error, $linked_at, $seen_at, $active_at, $link_source)
				ON CONFLICT (board_id) DO UPDATE SET name = excluded.name, issue_key = excluded.issue_key, issue_id = excluded.issue_id,
					issue_title = excluded.issue_title, issue_url = excluded.issue_url, link_error = excluded.link_error,
					linked_at = excluded.linked_at, seen_at = excluded.seen_at, active_at = excluded.active_at,
					link_source = excluded.link_source`).run(
				withNulls(b, ['board_id', 'name', 'issue_key', 'issue_id', 'issue_title', 'issue_url', 'link_error', 'linked_at', 'seen_at', 'active_at', 'link_source'])
			),
		setCard: (id, issueId, title) => q('UPDATE boards SET card_issue_id = ?, card_title = ? WHERE board_id = ?').run(issueId, title, id),

		// ----- people's Linear tokens -----
		/** @returns {import('./linear-oauth.mjs').Tokens | null} */
		personTokens: (email) => JSON.parse(/** @type {string} */ (any(q('SELECT tokens FROM person_tokens WHERE email = ?').get(email))?.tokens ?? 'null')),
		setPersonTokens: (email, name, tokens) =>
			q(`INSERT INTO person_tokens (email, name, tokens, updated_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (email) DO UPDATE SET name = coalesce(excluded.name, name), tokens = excluded.tokens, updated_at = excluded.updated_at`).run(email, name, JSON.stringify(tokens), Date.now()),
		deletePersonTokens: (email) => q('DELETE FROM person_tokens WHERE email = ?').run(email),
		peopleWithTokens: () => /** @type {string[]} */ (q('SELECT email FROM person_tokens').all().map((r) => r.email)),
		/** Who has given the bridge their Linear tokens, with the scopes granted (never the tokens). */
		personGrants: () =>
			/** @type {{ email: string, name: string | null, scope: string, updated_at: number }[]} */ (
				any(q('SELECT email, name, tokens, updated_at FROM person_tokens ORDER BY email').all()).map((r) => ({ email: r.email, name: r.name, scope: JSON.parse(r.tokens).scope ?? '', updated_at: r.updated_at }))
			),
		reactionCount: () => Number(any(q('SELECT count(*) n FROM reactions').get()).n),

		/** Record a place a board's link appears. Returns true if it's new. */
		addBoardLink: (l) =>
			q(`INSERT INTO board_links (board_id, source, issue_id, issue_key, issue_title, issue_url, first_seen)
				VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (board_id, source) DO NOTHING`).run(
				l.board_id, l.source, l.issue_id, l.issue_key, l.issue_title, l.issue_url, l.first_seen
			).changes > 0,
		/** The ticket a board was most recently pasted into. */
		latestBoardLink: (boardId) => /** @type {BoardLinkRow | null} */ (any(q('SELECT * FROM board_links WHERE board_id = ? ORDER BY first_seen DESC, source DESC LIMIT 1').get(boardId)) ?? null),

		// ----- threads -----
		thread: (id) => /** @type {ThreadRow | null} */ (any(q('SELECT * FROM threads WHERE thread_id = ?').get(id)) ?? null),
		threadByRoot: (linearId) => /** @type {ThreadRow | null} */ (any(q('SELECT * FROM threads WHERE root_linear_id = ?').get(linearId)) ?? null),
		addThread: (t) =>
			q('INSERT INTO threads (thread_id, board_id, issue_id, root_linear_id, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
				t.thread_id, t.board_id, t.issue_id, t.root_linear_id, t.origin, Date.now()
			),
		forgetThread: (id) => q('DELETE FROM threads WHERE thread_id = ?').run(id),
		threadCount: (boardId) => /** @type {number} */ (any(q('SELECT count(*) n FROM threads WHERE board_id = ?').get(boardId)).n),
		issuesWithThreads: () => /** @type {string[]} */ (q('SELECT DISTINCT issue_id FROM threads').all().map((r) => r.issue_id)),
		boardsWithThreads: () => /** @type {string[]} */ (q('SELECT DISTINCT board_id FROM threads').all().map((r) => r.board_id)),

		// ----- comments (the outbox) -----
		comment: (tldrawId) => /** @type {CommentRow | null} */ (any(q('SELECT * FROM comments WHERE tldraw_id = ?').get(tldrawId)) ?? null),
		commentByLinear: (linearId) => /** @type {CommentRow | null} */ (any(q('SELECT * FROM comments WHERE linear_id = ?').get(linearId)) ?? null),
		addComment: (c) =>
			q(`INSERT INTO comments (tldraw_id, linear_id, thread_id, board_id, direction, status, payload, created_at, queued_at)
				VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(
				c.tldraw_id, c.linear_id, c.thread_id, c.board_id, c.direction, JSON.stringify(c.payload), c.created_at, Date.now()
			),
		due: (direction, now = Date.now()) =>
			/** @type {CommentRow[]} */ (any(q(`SELECT * FROM comments WHERE direction = ? AND status = 'pending' AND next_try_at <= ? ORDER BY created_at`).all(direction, now))),
		markDone: (tldrawId) => q(`UPDATE comments SET status = 'done', error = NULL, done_at = ? WHERE tldraw_id = ?`).run(Date.now(), tldrawId),
		/** Deliberately not sent (e.g. deleted before it could be). Kept so it's never picked up again. */
		markSkipped: (tldrawId, reason) => q(`UPDATE comments SET status = 'skipped', error = ?, done_at = ? WHERE tldraw_id = ?`).run(reason, Date.now(), tldrawId),
		/**
		 * Give up on a comment that has failed for a day: it stops counting against health (so the
		 * alert means something again) and waits on the settings page for a person to retry it.
		 */
		markFailed: (tldrawId, error) => q(`UPDATE comments SET status = 'failed', error = ?, done_at = ? WHERE tldraw_id = ?`).run(error, Date.now(), tldrawId),
		failed: (limit = 20) => /** @type {CommentRow[]} */ (any(q(`SELECT * FROM comments WHERE status = 'failed' ORDER BY done_at DESC LIMIT ?`).all(limit))),
		retryFailed: () => q(`UPDATE comments SET status = 'pending', attempts = 0, next_try_at = 0, queued_at = ? WHERE status = 'failed'`).run(Date.now()),
		markRetry: (tldrawId, error, attempts) => {
			// 5s, 10s, 20s ... capped at 10 minutes. After a day of failures the bridge calls markFailed.
			const delay = Math.min(5000 * 2 ** attempts, 10 * 60 * 1000)
			q(`UPDATE comments SET attempts = ?, error = ?, next_try_at = ? WHERE tldraw_id = ?`).run(attempts + 1, error, Date.now() + delay, tldrawId)
		},
		/** Note why a row is waiting without counting it as a failed attempt. */
		noteWaiting: (tldrawId, reason) => q(`UPDATE comments SET error = ? WHERE tldraw_id = ?`).run(reason, tldrawId),
		/**
		 * The thread's first comment won't be sent: make its next waiting comment the first one, so
		 * replies don't point at a Linear comment that will never exist. Returns false if none left.
		 */
		promoteRoot: (threadId) =>
			tx(() => {
				const next = /** @type {CommentRow | undefined} */ (any(q(`SELECT * FROM comments WHERE thread_id = ? AND direction = 'to_linear' AND status = 'pending' ORDER BY created_at LIMIT 1`).get(threadId)))
				if (!next) {
					q('DELETE FROM threads WHERE thread_id = ?').run(threadId)
					return false
				}
				q(`UPDATE comments SET payload = ? WHERE tldraw_id = ?`).run(JSON.stringify({ ...JSON.parse(next.payload), root: true }), next.tldraw_id)
				q('UPDATE threads SET root_linear_id = ? WHERE thread_id = ?').run(next.linear_id, threadId)
				return true
			}),
		retryNow: () => q(`UPDATE comments SET next_try_at = 0 WHERE status = 'pending'`).run(),
		counts: () => q(`SELECT direction, status, count(*) n FROM comments GROUP BY direction, status`).all(),
		/** Waiting comments, oldest first. */
		waiting: (limit = 20) => /** @type {CommentRow[]} */ (any(q(`SELECT * FROM comments WHERE status = 'pending' ORDER BY queued_at LIMIT ?`).all(limit))),
		oldestWaitingSince: () => /** @type {number | null} */ (any(q(`SELECT min(queued_at) t FROM comments WHERE status = 'pending'`).get()).t ?? null),
		lastDone: (direction) => /** @type {number | null} */ (any(q(`SELECT max(done_at) t FROM comments WHERE direction = ? AND status = 'done'`).get(direction)).t ?? null),

		// ----- reactions (Linear -> board) -----
		/** @returns {{ linear_id: string, comment_linear_id: string, board_id: string, tldraw_id: string }[]} */
		reactionsOn: (commentLinearId) => any(q('SELECT * FROM reactions WHERE comment_linear_id = ?').all(commentLinearId)),
		addReaction: (r) => q('INSERT OR IGNORE INTO reactions (linear_id, comment_linear_id, board_id, tldraw_id) VALUES (?, ?, ?, ?)').run(r.linear_id, r.comment_linear_id, r.board_id, r.tldraw_id),
		deleteReaction: (linearId) => q('DELETE FROM reactions WHERE linear_id = ?').run(linearId),
		/** Comments on boards (either direction) created since `since`, newest first. */
		commentsOnBoardsSince: (since) => /** @type {CommentRow[]} */ (any(q(`SELECT * FROM comments WHERE status = 'done' AND created_at >= ? ORDER BY created_at DESC`).all(since))),

		// ----- devices -----
		/** The person a device belongs to, or null if unknown or disputed. */
		device: (id) => /** @type {DeviceRow | null} */ (any(q('SELECT * FROM devices WHERE device_id = ? AND conflict = 0').get(id)) ?? null),
		devicesOf: (personId) => /** @type {DeviceRow[]} */ (any(q('SELECT * FROM devices WHERE person_id = ? AND conflict = 0 ORDER BY bound_at DESC').all(personId))),
		/**
		 * Record that a device belongs to a person. If it was already matched to someone else, the
		 * evidence disagrees: stop trusting it at all (their comments show as "Someone").
		 * Returns 'new' | 'same' | 'conflict'.
		 */
		bindDevice: (id, personId, name) => {
			const existing = /** @type {DeviceRow | undefined} */ (any(q('SELECT * FROM devices WHERE device_id = ?').get(id)))
			if (!existing) {
				q('INSERT INTO devices (device_id, person_id, name, bound_at) VALUES (?, ?, ?, ?)').run(id, personId, name, Date.now())
				return 'new'
			}
			if (existing.conflict) return 'conflict'
			if (existing.person_id === personId) return 'same'
			q('UPDATE devices SET conflict = 1 WHERE device_id = ?').run(id)
			return 'conflict'
		},

		// ----- activity log -----
		log: (level, message) => {
			q('INSERT INTO events (at, level, message) VALUES (?, ?, ?)').run(Date.now(), level, message)
			q('DELETE FROM events WHERE id <= (SELECT max(id) - 500 FROM events)').run()
			const line = JSON.stringify({ time: new Date().toISOString(), level, message })
			if (level === 'error') console.error(line)
			else console.log(line)
		},
		events: (limit = 30) => /** @type {EventRow[]} */ (any(q('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit))),
	}
	return store
}

const withNulls = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k] ?? null]))
