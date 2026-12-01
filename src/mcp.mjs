// The MCP server at <origin>/mcp: lets coding agents use boards without the tldraw office app.
// Every call acts as the person who connected the agent (see mcp-auth.mjs), through tldraw
// office's own API, so the server applies that person's board access; nothing here decides it.
// Shapes are read-only. Output formats follow the tldraw office app's agent API (getShapes,
// getComments), so agents' tldraw skills already know them.
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { emailOf } from './office.mjs'
import { exportBoard as defaultExport } from './export.mjs'
import { fromMarkdown, toPlainText } from './richtext.mjs'
import { randomId, SyncClient } from './sync-client.mjs'

const json = (value) => ({ content: [{ type: /** @type {const} */ ('text'), text: JSON.stringify(value) }] })
const fail = (message) => ({ content: [{ type: /** @type {const} */ ('text'), text: message }], isError: true })

/** A board id from an id or a board link (".../f/<id>?d=..."). */
export function boardIdFrom(value) {
	const s = String(value ?? '').trim()
	const fromLink = /\/f\/([A-Za-z0-9_-]{1,64})(?:[/?#]|$)/.exec(s)?.[1]
	if (fromLink) return fromLink
	return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : null
}

/** The agent's name as tldraw shows it ("Claude Code (Dana's agent)"): no colons, short. */
export const agentName = (clientName) =>
	String(clientName ?? '')
		.replace(/[:\p{Cc}]/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 40) || 'Agent'

/** Shapes on a page, including those inside frames and groups. */
export function shapesOnPage(records, pageId) {
	const byId = new Map(records.map((r) => [r.id, r]))
	const pageOf = (shape, depth = 0) => {
		const parent = byId.get(shape.parentId)
		return parent?.typeName === 'shape' && depth < 100 ? pageOf(parent, depth + 1) : shape.parentId
	}
	return records.filter((r) => r.typeName === 'shape' && pageOf(r) === pageId)
}

/**
 * Shape records as the app's getShapes() returns them, plus `text` (the rich text as plain text).
 * Freehand drawing paths are long encoded strings that say nothing to a reader; they're left out
 * unless asked for.
 */
export function readableShape(shape, { drawingPaths = false } = {}) {
	const out = { ...shape, props: { ...shape.props } }
	if (shape.props?.richText) out.text = toPlainText(shape.props.richText)
	if (!drawingPaths && Array.isArray(shape.props?.segments)) out.props.segments = `[${shape.props.segments.length} freehand segment(s) left out]`
	return out
}

/**
 * Comment threads as the app's getComments() returns them, plus each author's name.
 * @param {any[]} records
 * @param {(authorId: string) => Promise<string>} nameOf
 */
export async function readableThreads(records, nameOf) {
	const live = (typeName) => records.filter((r) => r.typeName === typeName && !r.isDeleted)
	const comments = live('comment').sort((a, b) => a.createdAt - b.createdAt)
	const reactions = records.filter((r) => r.typeName === 'comment-reaction')
	const threads = []
	for (const t of live('comment-thread').sort((a, b) => a.createdAt - b.createdAt)) {
		const mine = []
		for (const c of comments.filter((c) => c.threadId === t.id)) {
			mine.push({
				id: c.id, authorId: c.authorId, author: await nameOf(c.authorId), createdAt: c.createdAt, editedAt: c.editedAt,
				text: toPlainText(c.body ?? { type: 'doc', content: [] }),
				reactions: reactions.filter((r) => r.commentId === c.id).map((r) => ({ emoji: r.emoji, userId: r.userId })),
			})
		}
		if (mine.length) threads.push({ id: t.id, pageId: t.pageId, anchor: t.anchor, createdBy: t.createdBy, createdAt: t.createdAt, resolved: t.resolved, comments: mine })
	}
	return threads
}

/**
 * @param {{ office: import('./office.mjs').Office, bridge: import('./bridge.mjs').Bridge,
 *   publicOrigin: () => string, makeClient?: (options: any) => any, exportBoard?: typeof defaultExport }} deps
 */
export function createMcp({ office, bridge, publicOrigin, makeClient = (o) => new SyncClient(o), exportBoard = defaultExport }) {
	const link = (boardId) => `${publicOrigin()}/f/${boardId}`

	/** The person behind a verified token, with the name tldraw office knows them by. */
	async function personOf(authInfo) {
		const id = String(authInfo?.extra?.personId ?? '')
		const find = (d) => d.people.find((p) => p.id === id) ?? d.users.find((u) => u.id === id && u.name)
		const known = find(await office.directory()) ?? find(await office.directory({ maxAgeMs: 0 }))
		return { id, name: known?.name || emailOf(id) || id }
	}

	const nameOf = async (authorId) => (await bridge.authorOf(authorId)).name

	/**
	 * A board's records as the person, over a live-sync connection (the snapshot API leaves out
	 * comments). tldraw office refuses if they can't open the board. With `use`, the connection
	 * stays open for it (to write), else it's closed once loaded.
	 * @template T
	 * @param {(loaded: { info: any, client: any, records: any[], pages: any[] }) => Promise<T>} [use]
	 */
	async function load(as, boardId, use) {
		const info = await as.get(`/api/boards/${encodeURIComponent(boardId)}`)
		const client = makeClient({ origin: as.origin, boardId, schema: info.schema.serialized, headers: as.headers })
		await client.connect()
		try {
			const records = [...client.records.values()]
			const pages = records.filter((r) => r.typeName === 'page').sort((a, b) => (a.index < b.index ? -1 : 1))
			const loaded = { info, client, records, pages }
			return use ? await use(loaded) : loaded
		} finally {
			client.close()
		}
	}

	const explain = (e) => {
		if (e?.status === 403) return 'You have no access to this board.'
		if (e?.status === 404) return 'There is no board with that id.'
		return `tldraw office refused: ${e.message}`
	}

	/** @param {any} authInfo */
	function build(authInfo) {
		const server = new McpServer(
			{ name: 'tldraw-office', version: '1.0.0' },
			{
				instructions:
					'Boards on this tldraw office server, as the person who connected you. Boards are where the team designs and reasons visually; read them like design docs. ' +
					'Use list_boards to find a board, read_board for its shapes and comments, export_board to see it as an image. Shapes are read-only here; to change a board, comment on it.',
			}
		)
		const ctx = async () => {
			const person = await personOf(authInfo)
			return { person, as: office.asPerson(person) }
		}
		const guard = (fn) => async (args) => {
			try {
				return await fn(args)
			} catch (e) {
				return fail(e?.status ? explain(e) : `Failed: ${e?.message ?? e}`)
			}
		}

		server.registerTool(
			'list_boards',
			{
				title: 'List boards',
				description: 'The boards you can open on this server, most recently active first. Optionally filter by name.',
				inputSchema: z.object({ query: z.string().optional().describe('Only boards whose name contains this (case-insensitive)') }),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guard(async ({ query }) => {
				const { as } = await ctx()
				const { boards } = await as.get('/api/boards')
				const q = query?.toLowerCase()
				return json({
					boards: boards
						.filter((b) => !q || b.name.toLowerCase().includes(q))
						.sort((a, b) => (a.lastActiveAt < b.lastActiveAt ? 1 : -1))
						.map((b) => ({ id: b.boardId, name: b.name, url: link(b.boardId), role: b.role, createdAt: b.createdAt, lastActiveAt: b.lastActiveAt })),
				})
			})
		)

		server.registerTool(
			'create_board',
			{
				title: 'Create a board',
				description: 'Create an empty board, owned by you. Returns its id and link.',
				inputSchema: z.object({ name: z.string().min(1).max(100).describe('Board name. A Linear issue id in it (e.g. "OPS-123 ingestion flow") links the board to that issue.') }),
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
			},
			guard(async ({ name }) => {
				const { as } = await ctx()
				const made = await as.post('/api/boards', { name })
				return json({ id: made.boardId, name: made.name, url: link(made.boardId) })
			})
		)

		server.registerTool(
			'read_board',
			{
				title: 'Read a board',
				description:
					'A board page\'s shapes and the board\'s comment threads, in the format of the tldraw office app\'s getShapes() and getComments(): raw tldraw shape records (with "text" added for shapes that have rich text) and threads with plain-text comments.',
				inputSchema: z.object({
					board: z.string().describe('Board id or link'),
					page: z.string().optional().describe('Page id or name; defaults to the first page'),
					drawingPaths: z.boolean().optional().describe('Include freehand drawing path data (long, encoded). Default false.'),
				}),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guard(async ({ board, page, drawingPaths }) => {
				const boardId = boardIdFrom(board)
				if (!boardId) return fail('That is not a board id or link.')
				const { as } = await ctx()
				const { info, records, pages } = await load(as, boardId)
				const chosen = page ? pages.find((p) => p.id === page || p.name.toLowerCase() === page.toLowerCase()) : pages[0]
				if (!chosen) return fail(`No page "${page}". Pages: ${pages.map((p) => p.name).join(', ')}`)
				return json({
					board: { id: boardId, name: info.displayName ?? info.name ?? null, url: link(boardId) },
					pages: pages.map((p) => ({ id: p.id, name: p.name })),
					page: { id: chosen.id, name: chosen.name },
					shapes: shapesOnPage(records, chosen.id).map((s) => readableShape(s, { drawingPaths })),
					comments: { supported: true, threads: await readableThreads(records, nameOf) },
				})
			})
		)

		server.registerTool(
			'comment',
			{
				title: 'Comment on a board',
				description:
					'Reply to a comment thread, or start a new one pinned to a shape or a point. Shown on the board as your agent\'s comment. On a board linked to a Linear issue, it is also copied to the issue. ' +
					'Text is plain text or simple markdown; "@Name" mentions a person by their tldraw name.',
				inputSchema: z.object({
					board: z.string().describe('Board id or link'),
					text: z.string().min(1).max(10_000),
					threadId: z.string().optional().describe('Reply to this thread (from read_board)'),
					shapeId: z.string().optional().describe('Start a thread pinned to this shape'),
					x: z.number().optional().describe('Start a thread pinned at this page point (with y)'),
					y: z.number().optional(),
					page: z.string().optional().describe('Page id or name for a new thread; defaults to the first page'),
				}),
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
			},
			guard(async ({ board, text, threadId, shapeId, x, y, page }) => {
				const boardId = boardIdFrom(board)
				if (!boardId) return fail('That is not a board id or link.')
				const { person, as } = await ctx()
				return load(as, boardId, async ({ client }) => {
					const { people, users } = await office.directory()
					const body = fromMarkdown(text, {
						resolveMention: (token) => {
							if (!token.startsWith('@')) return null
							const handle = token.slice(1).toLowerCase()
							const p = people.find((p) => p.name?.toLowerCase() === handle || emailOf(p.id)?.split('@')[0] === handle)
							return p ? { id: p.id, label: p.name } : null
						},
					})
					// tldraw's own form for agent comments: agent:<name>:<the person's device id>.
					const device = bridge.namedDeviceOf(person.id, users)
					const name = agentName(authInfo?.extra?.clientName)
					const authorId = device ? `agent:${name}:${device}` : `agent:${name} for ${agentName(person.name)}:`
					const now = Date.now()
					const records = []
					let thread
					if (threadId) {
						thread = client.records.get(threadId)
						if (thread?.typeName !== 'comment-thread' || thread.isDeleted) return fail('There is no such thread on this board.')
					} else {
						const all = [...client.records.values()]
						const pages = client.byType('page').sort((a, b) => (a.index < b.index ? -1 : 1))
						let onPage, anchor
						if (shapeId) {
							const shape = client.records.get(shapeId)
							if (shape?.typeName !== 'shape') return fail('There is no such shape on this board.')
							onPage = pages.find((pg) => shapesOnPage(all, pg.id).includes(shape))
							anchor = { type: 'shape', shapeId, x: 0.5, y: 0.5, isPrecise: false }
						} else {
							onPage = page ? pages.find((pg) => pg.id === page || pg.name.toLowerCase() === page.toLowerCase()) : pages[0]
							if (!onPage) return fail(`No page "${page}".`)
							anchor = x !== undefined && y !== undefined ? { type: 'point', x, y } : { type: 'point', ...bridge.linearPinSpot(client, onPage.id) }
						}
						if (!onPage) return fail('That shape is not on a page.')
						thread = { id: `comment-thread:${randomId()}`, typeName: 'comment-thread', pageId: onPage.id, anchor, createdBy: authorId, createdAt: now, resolved: null, isDeleted: false, meta: {} }
						records.push(thread)
					}
					const comment = { id: `comment:${randomId()}`, typeName: 'comment', threadId: thread.id, pageId: thread.pageId, authorId, createdAt: now, editedAt: null, body, isDeleted: false, meta: {} }
					records.push(comment)
					const result = await client.put(records)
					if (result.action === 'discard') return fail('The board refused the comment (you may only be able to view this board).')
					return json({ threadId: thread.id, commentId: comment.id, url: link(boardId) })
				})
			})
		)

		server.registerTool(
			'export_board',
			{
				title: 'Export a board as an image',
				description:
					'A board page exported by tldraw office itself, as with the app\'s Export as: every shape on the page, framed. PNG (default) to look at it; SVG embeds fonts and can be large.',
				inputSchema: z.object({
					board: z.string().describe('Board id or link'),
					format: z.enum(['png', 'svg']).optional().describe('Default png'),
					page: z.string().optional().describe('Page id or name; defaults to the first page'),
				}),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guard(async ({ board, format, page }) => {
				const boardId = boardIdFrom(board)
				if (!boardId) return fail('That is not a board id or link.')
				const { person, as } = await ctx()
				const { records, pages } = await load(as, boardId)
				const chosen = page ? pages.find((p) => p.id === page || p.name.toLowerCase() === page.toLowerCase()) : pages[0]
				if (!chosen) return fail(`No page "${page}". Pages: ${pages.map((p) => p.name).join(', ')}`)
				const shapeCount = shapesOnPage(records, chosen.id).length
				if (!shapeCount) return fail(`Page "${chosen.name}" is empty.`)
				const kind = format ?? 'png'
				const out = await exportBoard(as, { boardId, pageId: chosen.id, format: kind, shapeCount, personId: person.id, visitorName: `${agentName(authInfo?.extra?.clientName)} export (${agentName(person.name)})` })
				return kind === 'svg'
					? { content: [{ type: 'resource', resource: { uri: `${link(boardId)}#export.svg`, mimeType: 'image/svg+xml', text: out.data.toString('utf8') } }] }
					: { content: [{ type: 'image', data: out.data.toString('base64'), mimeType: out.mimeType }, { type: 'text', text: `${chosen.name}, ${out.width}×${out.height}` }] }
			})
		)
		return server
	}

	const handler = createMcpHandler(({ authInfo }) => build(authInfo), { responseMode: 'json' })
	return { handler }
}
