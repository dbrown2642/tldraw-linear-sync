// The bridge's own state, in one SQLite file. Never touches tldraw office's files.
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- A board's current link. linked_at: threads started before this aren't synced.
CREATE TABLE IF NOT EXISTS boards (
	board_id TEXT PRIMARY KEY, name TEXT, issue_key TEXT, issue_id TEXT, issue_title TEXT, issue_url TEXT,
	link_error TEXT, linked_at INTEGER, server_clock INTEGER NOT NULL DEFAULT -1, seen_at INTEGER, active_at INTEGER
);
-- Board links pasted into Linear tickets. The newest one decides a board's ticket
-- (unless the board's name has a ticket ID, which wins).
CREATE TABLE IF NOT EXISTS board_refs (
	board_id TEXT NOT NULL, issue_id TEXT NOT NULL, issue_key TEXT, issue_title TEXT, issue_url TEXT, at TEXT NOT NULL,
	PRIMARY KEY (board_id, issue_id)
);
-- Each synced thread stays with the issue it was first synced to.
CREATE TABLE IF NOT EXISTS threads (
	thread_id TEXT PRIMARY KEY, board_id TEXT NOT NULL, issue_id TEXT NOT NULL,
	root_linear_id TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, created_at INTEGER NOT NULL
);
-- One row per comment that exists on both sides. Inserted before the write (outbox),
-- so a crash between "sent" and "recorded" retries with the same ids instead of duplicating.
CREATE TABLE IF NOT EXISTS comments (
	tldraw_id TEXT PRIMARY KEY, linear_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, board_id TEXT NOT NULL,
	direction TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0, next_try_at INTEGER NOT NULL DEFAULT 0, error TEXT,
	created_at INTEGER NOT NULL, done_at INTEGER
);
CREATE INDEX IF NOT EXISTS comments_pending ON comments (status, created_at);
-- tldraw stamps comments with a per-device id; this maps devices to signed-in people.
CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, person_id TEXT NOT NULL, name TEXT, bound_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL);
`

export function openStore(path) {
	mkdirSync(dirname(path), { recursive: true })
	const db = new DatabaseSync(path)
	try {
		chmodSync(path, 0o600) // holds the Linear key
	} catch {}
	db.exec('PRAGMA journal_mode = WAL')
	db.exec(SCHEMA)
	for (const col of ['link_source TEXT', 'card_issue_id TEXT']) {
		try {
			db.exec(`ALTER TABLE boards ADD COLUMN ${col}`)
		} catch {} // already there
	}
	const q = (sql) => db.prepare(sql)

	const store = {
		db,
		get: (key) => q('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null,
		set: (key, value) =>
			value == null
				? q('DELETE FROM settings WHERE key = ?').run(key)
				: q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value),
		getJson: (key) => JSON.parse(store.get(key) ?? 'null'),
		setJson: (key, value) => store.set(key, value == null ? null : JSON.stringify(value)),

		board: (id) => q('SELECT * FROM boards WHERE board_id = ?').get(id) ?? null,
		boards: () => q('SELECT * FROM boards ORDER BY name').all(),
		upsertBoard: (b) =>
			q(`INSERT INTO boards (board_id, name, issue_key, issue_id, issue_title, issue_url, link_error, linked_at, seen_at, active_at)
				VALUES ($board_id, $name, $issue_key, $issue_id, $issue_title, $issue_url, $link_error, $linked_at, $seen_at, $active_at)
				ON CONFLICT (board_id) DO UPDATE SET name = excluded.name, issue_key = excluded.issue_key, issue_id = excluded.issue_id,
					issue_title = excluded.issue_title, issue_url = excluded.issue_url, link_error = excluded.link_error,
					linked_at = excluded.linked_at, seen_at = excluded.seen_at, active_at = excluded.active_at`).run(withNulls(b, ['board_id', 'name', 'issue_key', 'issue_id', 'issue_title', 'issue_url', 'link_error', 'linked_at', 'seen_at', 'active_at'])),
		setLinkSource: (id, source) => q('UPDATE boards SET link_source = ? WHERE board_id = ?').run(source, id),
		setCardIssue: (id, issueId) => q('UPDATE boards SET card_issue_id = ? WHERE board_id = ?').run(issueId, id),
		addRef: (r) =>
			q(`INSERT INTO board_refs (board_id, issue_id, issue_key, issue_title, issue_url, at) VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT (board_id, issue_id) DO UPDATE SET at = max(at, excluded.at), issue_key = excluded.issue_key,
					issue_title = excluded.issue_title, issue_url = excluded.issue_url`).run(r.board_id, r.issue_id, r.issue_key, r.issue_title, r.issue_url, r.at),
		latestRef: (boardId) => q('SELECT * FROM board_refs WHERE board_id = ? ORDER BY at DESC LIMIT 1').get(boardId) ?? null,
		setServerClock: (id, clock) => q('UPDATE boards SET server_clock = ? WHERE board_id = ?').run(clock, id),
		forgetBoard: (id) => q('DELETE FROM boards WHERE board_id = ?').run(id),

		thread: (id) => q('SELECT * FROM threads WHERE thread_id = ?').get(id) ?? null,
		threadByRoot: (linearId) => q('SELECT * FROM threads WHERE root_linear_id = ?').get(linearId) ?? null,
		addThread: (t) =>
			q('INSERT INTO threads (thread_id, board_id, issue_id, root_linear_id, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
				t.thread_id, t.board_id, t.issue_id, t.root_linear_id, t.origin, Date.now()
			),
		threadCount: (boardId) => q('SELECT count(*) n FROM threads WHERE board_id = ?').get(boardId).n,
		issuesWithThreads: () => q('SELECT DISTINCT issue_id FROM threads').all().map((r) => r.issue_id),
		boardsWithThreads: () => q('SELECT DISTINCT board_id FROM threads').all().map((r) => r.board_id),

		comment: (tldrawId) => q('SELECT * FROM comments WHERE tldraw_id = ?').get(tldrawId) ?? null,
		commentByLinear: (linearId) => q('SELECT * FROM comments WHERE linear_id = ?').get(linearId) ?? null,
		addComment: (c) =>
			q(`INSERT INTO comments (tldraw_id, linear_id, thread_id, board_id, direction, status, payload, created_at)
				VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`).run(c.tldraw_id, c.linear_id, c.thread_id, c.board_id, c.direction, JSON.stringify(c.payload), c.created_at),
		due: (direction, now = Date.now()) =>
			q(`SELECT * FROM comments WHERE direction = ? AND status = 'pending' AND next_try_at <= ? ORDER BY created_at`).all(direction, now),
		markDone: (tldrawId) => q(`UPDATE comments SET status = 'done', error = NULL, done_at = ? WHERE tldraw_id = ?`).run(Date.now(), tldrawId),
		markRetry: (tldrawId, error, attempts) => {
			// 5s, 10s, 20s ... capped at 10 minutes. Never gives up: "no lost comments".
			const delay = Math.min(5000 * 2 ** attempts, 10 * 60 * 1000)
			q(`UPDATE comments SET attempts = ?, error = ?, next_try_at = ? WHERE tldraw_id = ?`).run(attempts + 1, error, Date.now() + delay, tldrawId)
		},
		retryNow: () => q(`UPDATE comments SET next_try_at = 0 WHERE status = 'pending'`).run(),
		counts: () => q(`SELECT direction, status, count(*) n FROM comments GROUP BY direction, status`).all(),
		stuck: () => q(`SELECT * FROM comments WHERE status = 'pending' AND attempts > 0 ORDER BY created_at LIMIT 20`).all(),

		device: (id) => q('SELECT * FROM devices WHERE device_id = ?').get(id) ?? null,
		bindDevice: (id, personId, name) =>
			q('INSERT INTO devices (device_id, person_id, name, bound_at) VALUES (?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET person_id = excluded.person_id, name = excluded.name, bound_at = excluded.bound_at').run(id, personId, name, Date.now()),

		log: (level, message) => {
			q('INSERT INTO events (at, level, message) VALUES (?, ?, ?)').run(Date.now(), level, message)
			q('DELETE FROM events WHERE id <= (SELECT max(id) - 500 FROM events)').run()
			console[level === 'error' ? 'error' : 'log'](`[bridge] ${level}: ${message}`)
		},
		events: (limit = 30) => q('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit),
	}
	return store
}

const withNulls = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k] ?? null]))
