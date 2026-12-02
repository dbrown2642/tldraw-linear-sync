// The MCP server at <origin>/mcp: lets coding agents use boards without the tldraw office app.
// Every call acts as the person who connected the agent (see mcp-auth.mjs), through tldraw
// office's own API, so the server applies that person's board access; nothing here decides it.
// Shapes are read-only. Output formats follow the tldraw office app's agent API (getShapes,
// getComments), so agents' tldraw skills already know them.
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { emailOf } from './office.mjs'
import { exportBoard as defaultExport, measureBoard as defaultMeasure } from './export.mjs'
import { fromMarkdown, toPlainText } from './richtext.mjs'
import { randomId, SyncClient } from './sync-client.mjs'

const SIZES = { small: 800, medium: 2000, large: 4000, full: 8000 }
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
 * Where each shape is on the page: { x, y, w?, h? } in page coordinates (its parents' offsets
 * added; rotation ignored). w and h come from the shape's own props where it has them (geo,
 * frame, image, note, fixed-width text); other shapes report only their position.
 */
export function pageBoundsOf(records) {
	const byId = new Map(records.map((r) => [r.id, r]))
	const out = new Map()
	const at = (shape, depth = 0) => {
		if (out.has(shape.id)) return out.get(shape.id)
		const parent = byId.get(shape.parentId)
		const origin = parent?.typeName === 'shape' && depth < 100 ? at(parent, depth + 1) : { x: 0, y: 0 }
		const p = shape.props ?? {}
		const scale = p.scale ?? 1
		const size =
			typeof p.w === 'number' && typeof p.h === 'number' ? { w: p.w * scale, h: p.h * scale }
			: shape.type === 'note' ? { w: 200 * scale, h: (200 + (p.growY ?? 0)) * scale }
			: typeof p.w === 'number' && shape.type === 'text' && p.autoSize === false ? { w: p.w * scale }
			: {}
		const b = { x: Math.round(origin.x + (shape.x ?? 0)), y: Math.round(origin.y + (shape.y ?? 0)), ...Object.fromEntries(Object.entries(size).map(([k, v]) => [k, Math.round(v)])) }
		out.set(shape.id, b)
		return b
	}
	for (const r of records) if (r.typeName === 'shape') at(r)
	return out
}

/** Whether a shape's page bounds overlap an area (a shape without a size counts as its position). */
export const overlaps = (b, area) => b.x <= area.x + area.w && b.x + (b.w ?? 0) >= area.x && b.y <= area.y + area.h && b.y + (b.h ?? 0) >= area.y

/**
 * The board's outline: each shape cut down to what says what it is and where (tldraw's own field
 * names; nothing added but `bounds` and `text`), in reading order, top to bottom. Arrows name the
 * shapes their ends are attached to (tldraw's arrow bindings; null for a loose end), images their
 * file name. `measured`: bounds from tldraw office's editor; without them, estimates from the records.
 * @param {Record<string, { x: number, y: number, w: number, h: number }> | null} [measured]
 */
export function outline(records, shapes, measured = null) {
	const estimated = pageBoundsOf(records)
	const bounds = new Map(shapes.map((s) => [s.id, measured?.[s.id] ?? estimated.get(s.id)]))
	const byId = new Map(records.map((r) => [r.id, r]))
	const ends = new Map()
	for (const b of records) if (b.typeName === 'binding' && b.type === 'arrow') ends.set(`${b.fromId}:${b.props?.terminal}`, b.toId)
	const assets = new Map(records.filter((r) => r.typeName === 'asset').map((a) => [a.id, a]))
	return shapes
		.map((s) => {
			const o = { id: s.id, type: s.type, parentId: s.parentId, bounds: bounds.get(s.id) }
			if (s.type === 'geo') o.geo = s.props?.geo
			if (s.props?.color) o.color = s.props.color
			const text = s.props?.richText ? toPlainText(s.props.richText) : s.props?.name || s.props?.text || ''
			if (text.trim()) o.text = text.trim()
			if (s.type === 'arrow') Object.assign(o, { start: ends.get(`${s.id}:start`) ?? null, end: ends.get(`${s.id}:end`) ?? null })
			if (s.type === 'image' || s.type === 'video') o.asset = assets.get(s.props?.assetId)?.props?.name ?? null
			if (s.props?.url) o.url = s.props.url
			return o
		})
		.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x || depth(a.id) - depth(b.id))
	// A group or frame starts where its first child does: list it before its children.
	function depth(id, n = 0) {
		const parent = byId.get(byId.get(id)?.parentId)
		return parent?.typeName === 'shape' && n < 100 ? depth(parent.id, n + 1) : n
	}
}

const boundsSchema = z
	.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() })
	.describe('An area in page coordinates, as in the outline\'s bounds')

/** The people a rich-text body @mentions: { id, label } from its mention nodes. */
export function mentionsIn(doc) {
	const out = []
	const walk = (n) => {
		if (n?.type === 'mention' && n.attrs?.id && !out.some((m) => m.id === n.attrs.id)) out.push({ id: n.attrs.id, label: n.attrs.label ?? null })
		for (const c of n?.content ?? []) walk(c)
	}
	walk(doc)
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
				mentions: mentionsIn(c.body),
				reactions: reactions.filter((r) => r.commentId === c.id).map((r) => ({ emoji: r.emoji, userId: r.userId })),
			})
		}
		if (mine.length) threads.push({ id: t.id, pageId: t.pageId, anchor: t.anchor, createdBy: t.createdBy, createdByName: await nameOf(t.createdBy), createdAt: t.createdAt, resolved: t.resolved, comments: mine })
	}
	return threads
}

/**
 * @param {{ office: import('./office.mjs').Office, bridge: import('./bridge.mjs').Bridge,
 *   publicOrigin: () => string, makeClient?: (options: any) => any, exportBoard?: typeof defaultExport, measureBoard?: typeof defaultMeasure }} deps
 */
export function createMcp({ office, bridge, publicOrigin, makeClient = (o) => new SyncClient(o), exportBoard = defaultExport, measureBoard = defaultMeasure }) {
	const link = (boardId) => `${publicOrigin()}/f/${boardId}`

	/**
	 * Shape bounds from tldraw office's editor (headless), kept until the board changes (keyed by
	 * its document clock). Null if measuring isn't possible; callers then estimate from the records.
	 */
	const measuredCache = new Map()
	async function measured(as, visit, clock) {
		const key = `${visit.boardId}:${visit.pageId}:${clock}`
		if (measuredCache.has(key)) return measuredCache.get(key)
		const result = await measureBoard(as, visit).catch(() => null)
		if (result) {
			measuredCache.set(key, result)
			while (measuredCache.size > 30) measuredCache.delete(measuredCache.keys().next().value)
		}
		return result
	}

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
	 * @param {(loaded: { info: any, client: any, records: any[], pages: any[], clock: number }) => Promise<T>} [use]
	 */
	async function load(as, boardId, use) {
		const info = await as.get(`/api/boards/${encodeURIComponent(boardId)}`)
		const client = makeClient({ origin: as.origin, boardId, schema: info.schema.serialized, headers: as.headers })
		await client.connect()
		try {
			const records = [...client.records.values()]
			const pages = records.filter((r) => r.typeName === 'page').sort((a, b) => (a.index < b.index ? -1 : 1))
			const loaded = { info, client, records, pages, clock: Number(client.serverClock) }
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
					'Boards on this tldraw office server, as the person who connected you. Boards hold diagrams, wireframes, notes and comments; read them like design docs. ' +
					'Use list_boards to find a board, then read_board for its outline (text, layout, comments). Use export_board to see what the text leaves out: wireframes, screenshots, diagrams, hand-drawn marks. ' +
					'On a large board, export the area you need (bounds from the outline) rather than the whole page. ' +
					'When you discuss a board with a person, show them the parts you refer to: export those areas and include the images in your reply if your client can display them, and give the board link. ' +
					'Shapes are read-only here; to change a board, comment on it.',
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
				inputSchema: z.object({ name: z.string().min(1).max(100).describe('Board name. A Linear issue id in it (e.g. "ENG-123 ingestion flow") links the board to that issue.') }),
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
					'A board page and its comments. By default, an outline: every shape except freehand drawings, with id, type, parentId, color, bounds (page coordinates, as tldraw office computes them) and text, top to bottom. ' +
					'Arrows give the shapes their ends are attached to (start, end; null means that end is loose). Freehand drawings are listed apart, in `drawings`, with id, color and bounds. ' +
					'With shapeIds and/or bounds (both: shapes matching both): the full tldraw records of those shapes, as the app\'s getShapes() returns them, with only the comment threads on them. ' +
					'To see part of the board, pass a shape\'s or an area\'s bounds to export_board.',
				inputSchema: z.object({
					board: z.string().describe('Board id or link'),
					page: z.string().optional().describe('Page id or name; defaults to the first page'),
					shapeIds: z.array(z.string()).max(500).optional().describe('Full records for these shapes'),
					bounds: boundsSchema.optional().describe('Full records for the shapes overlapping this area (page coordinates)'),
					drawingPaths: z.boolean().optional().describe('Full records of freehand drawings leave out their path data (long, encoded) unless this is true. Default false.'),
				}),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guard(async ({ board, page, shapeIds, bounds, drawingPaths }) => {
				const boardId = boardIdFrom(board)
				if (!boardId) return fail('That is not a board id or link.')
				const { person, as } = await ctx()
				const { info, records, pages, clock } = await load(as, boardId)
				const chosen = page ? pages.find((p) => p.id === page || p.name.toLowerCase() === page.toLowerCase()) : pages[0]
				if (!chosen) return fail(`No page "${page}". Pages: ${pages.map((p) => p.name).join(', ')}`)
				const onPage = shapesOnPage(records, chosen.id)
				if (shapeIds && !shapeIds.some((id) => onPage.some((s) => s.id === id))) return fail(`None of those shapes are on page "${chosen.name}".`)
				const head = { board: { id: boardId, name: info.displayName ?? info.name ?? null, url: link(boardId) }, pages: pages.map((p) => ({ id: p.id, name: p.name })), page: { id: chosen.id, name: chosen.name } }
				const m = onPage.length
					? await measured(as, { boardId, pageId: chosen.id, shapeCount: onPage.length, personId: person.id, visitorName: `${agentName(authInfo?.extra?.clientName)} (${agentName(person.name)})` }, clock)
					: null
				const boundsNote = m || !onPage.length ? undefined : 'Shape sizes could not be measured; bounds are estimates, and text, drawings, groups and arrows have a position only.'
				const threads = (await readableThreads(records, nameOf)).filter((t) => t.pageId === chosen.id)

				if (!shapeIds && !bounds) {
					const drawings = onPage.filter((s) => s.type === 'draw' || s.type === 'highlight')
					// Estimate once, and only if some drawing has no measured bounds.
					const estimated = drawings.some((d) => !m?.bounds[d.id]) ? pageBoundsOf(records) : null
					const shapes = outline(records, onPage.filter((s) => !drawings.includes(s)), m?.bounds)
					return json({
						...head,
						pageBounds: m?.pageBounds ?? null,
						...(boundsNote && { boundsNote }),
						shapes,
						...(drawings.length && { drawings: drawings.map((d) => ({ id: d.id, color: d.props?.color, bounds: m?.bounds[d.id] ?? estimated?.get(d.id) })).sort((a, b) => (a.bounds?.y ?? 0) - (b.bounds?.y ?? 0) || (a.bounds?.x ?? 0) - (b.bounds?.x ?? 0)) }),
						comments: { supported: true, threads },
					})
				}
				const estimated = pageBoundsOf(records)
				const where = (id) => m?.bounds[id] ?? estimated.get(id)
				const wanted = onPage.filter((s) => (!shapeIds || shapeIds.includes(s.id)) && (!bounds || overlaps(where(s.id), bounds)))
				const ids = new Set(wanted.map((s) => s.id))
				const onThem = (t) => {
					const a = t.anchor ?? {}
					if (a.type === 'shape') return ids.has(a.shapeId)
					if (!bounds || shapeIds) return false
					if (a.type === 'point') return overlaps({ x: a.x, y: a.y }, bounds)
					if (a.type === 'region') return overlaps(a, bounds)
					return false
				}
				return json({
					...head,
					...(boundsNote && { boundsNote }),
					shapes: wanted.map((s) => ({ ...readableShape(s, { drawingPaths }), bounds: where(s.id) })),
					bindings: records.filter((r) => r.typeName === 'binding' && (ids.has(r.fromId) || ids.has(r.toId))),
					comments: { supported: true, threads: threads.filter(onThem) },
				})
			})
		)

		server.registerTool(
			'comment',
			{
				title: 'Comment on a board',
				description:
					'Reply to a comment thread, or start a new one pinned to a shape or a point (without either, it is pinned just above-left of the page\'s content). Shown on the board as your agent\'s comment. On a board linked to a Linear issue, it is also copied to the issue. ' +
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
					'A board page as an image, exported by tldraw office itself (as the app\'s Export as). By default the whole page. ' +
					'The image is scaled to fit `size`, so on a large board text gets small: export an area or some shapes (bounds and ids from read_board\'s outline) to see them in detail. ' +
					'SVG embeds fonts and can be large; use PNG to look at the board.',
				inputSchema: z.object({
					board: z.string().describe('Board id or link'),
					page: z.string().optional().describe('Page id or name; defaults to the first page'),
					bounds: boundsSchema.optional().describe('Only this area (page coordinates)'),
					shapeIds: z.array(z.string()).max(500).optional().describe('Only these shapes, framed (like exporting a selection)'),
					size: z.enum(['small', 'medium', 'large', 'full']).optional().describe('Longest side of the image at most 800, 2000 (default), 4000 or 8000 px. Agents are usually shown images at about 2000 px, so medium is enough to look; large and full are for saving the file.'),
					format: z.enum(['png', 'svg']).optional().describe('Default png'),
				}),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guard(async ({ board, page, bounds, shapeIds, size, format }) => {
				const boardId = boardIdFrom(board)
				if (!boardId) return fail('That is not a board id or link.')
				const { person, as } = await ctx()
				const { records, pages } = await load(as, boardId)
				const chosen = page ? pages.find((p) => p.id === page || p.name.toLowerCase() === page.toLowerCase()) : pages[0]
				if (!chosen) return fail(`No page "${page}". Pages: ${pages.map((p) => p.name).join(', ')}`)
				const onPage = shapesOnPage(records, chosen.id)
				if (!onPage.length) return fail(`Page "${chosen.name}" is empty.`)
				if (shapeIds && !shapeIds.some((id) => onPage.some((s) => s.id === id))) return fail(`None of those shapes are on page "${chosen.name}".`)
				const kind = format ?? 'png'
				const out = await exportBoard(as, {
					boardId, pageId: chosen.id, format: kind, shapeCount: onPage.length, personId: person.id, bounds, shapeIds, maxSide: SIZES[size ?? 'medium'],
					visitorName: `${agentName(authInfo?.extra?.clientName)} export (${agentName(person.name)})`,
				})
				if (out.empty) return fail('Nothing is drawn in that area.')
				const r = (b) => `x ${Math.round(b.x)}, y ${Math.round(b.y)}, w ${Math.round(b.w)}, h ${Math.round(b.h)}`
				const about = `${chosen.name}: area ${r(out.area)} of the page (${r(out.pageBounds)}); image ${out.width}×${out.height} px, ${Math.round(out.scale * 100)}% of page size.`
				return kind === 'svg'
					? { content: [{ type: 'text', text: about }, { type: 'resource', resource: { uri: `${link(boardId)}#export.svg`, mimeType: 'image/svg+xml', text: out.data.toString('utf8') } }] }
					: { content: [{ type: 'image', data: out.data.toString('base64'), mimeType: out.mimeType }, { type: 'text', text: about }] }
			})
		)
		return server
	}

	const handler = createMcpHandler(({ authInfo }) => build(authInfo), { responseMode: 'json' })
	return { handler }
}
