// Export a board page as PNG or SVG with tldraw office's own export (the editor in its web page,
// as the app's Export as uses), in a headless browser opened as the person. Nothing from tldraw is
// bundled here: the page is tldraw office's.
//
// The browser (Playwright's Chromium) starts for each export and closes after, one export at a
// time, so it uses memory only while exporting. While open, the page is on the board like a
// visitor, named so others can see what it is.
//
// The page may only load from tldraw office itself and tldraw's image host (images pasted from
// tldraw.com): everything else (embeds, bookmark images, any other site) is blocked. That keeps board content from pulling in outside code, which
// matters because Chromium's own sandbox can't run inside the bridge's systemd sandbox.
import { stableId } from './ids.mjs'

const TIMEOUT_MS = 60_000
// Images pasted from tldraw.com keep their files on tldraw's image host.
const TLDRAW_IMAGE_HOSTS = ['https://tldrawusercontent.com']

const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** An image from an allowed host, fetched without any of the bridge's headers. */
async function fetchImage(url) {
	const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
	const type = res.headers.get('content-type') ?? ''
	if (!res.ok || !type.startsWith('image/') || Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) return null
	const body = Buffer.from(await res.arrayBuffer())
	return body.length > MAX_IMAGE_BYTES ? null : { type, body }
}

/** @type {Promise<unknown>} */
let queue = Promise.resolve()
/**
 * One headless page at a time, for exports and measurements alike.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
const serially = (fn) => {
	const run = queue.then(fn)
	queue = run.catch(() => {})
	return run
}

/**
 * @typedef {{ x: number, y: number, w: number, h: number }} Box
 * @typedef {{ boardId: string, pageId: string, shapeCount: number, personId: string, visitorName: string }} Visit
 */

/**
 * Export a board page, or part of it, as an image.
 * @param {{ origin: string, headers: Record<string, string> }} as  office.asPerson(person)
 * @param {Visit & { format: 'png' | 'svg', bounds?: Box, shapeIds?: string[], maxSide: number }} job
 *   bounds: only this area of the page; shapeIds: only these shapes. maxSide: longest side in pixels.
 * @returns {Promise<{ empty?: boolean, data: Buffer, mimeType: string, width: number, height: number, scale: number, area: Box, pageBounds: Box }>}
 */
export function exportBoard(as, job) {
	return serially(() => onBoardPage(as, job, (page) => exportFrom(page, job)))
}

/**
 * Every shape's bounds on a page, in page coordinates, as tldraw office's editor computes them
 * (text, drawings, groups and arrows included).
 * @param {{ origin: string, headers: Record<string, string> }} as
 * @param {Visit} visit
 * @returns {Promise<{ bounds: Record<string, Box>, pageBounds: Box | null }>}
 */
export function measureBoard(as, visit) {
	return serially(() =>
		onBoardPage(as, visit, (page) =>
			page.evaluate(() => {
				const editor = /** @type {any} */ (window).editor
				const r = (b) => b && { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) }
				const bounds = {}
				for (const id of editor.getCurrentPageShapeIds()) bounds[id] = r(editor.getShapePageBounds(id))
				return { bounds, pageBounds: r(editor.getCurrentPageBounds()) }
			})
		)
	)
}

/** Width and height from a PNG's header. */
const pngSize = (buf) =>
	buf.length > 24 && buf.toString('latin1', 1, 4) === 'PNG' ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null

/**
 * Open the board page as the person in a fresh headless browser, run `use(page)` once every shape
 * has loaded, and close the browser.
 * @template T
 * @param {(page: any) => Promise<T>} use
 * @returns {Promise<T>}
 */
async function onBoardPage(as, { boardId, pageId, shapeCount, personId, visitorName }, use) {
	let chromium
	try {
		;({ chromium } = await import('playwright-core'))
	} catch {
		throw new Error('exporting is not installed on this server (playwright-core)')
	}
	const sandboxed = process.env.EXPORT_CHROMIUM_SANDBOX !== 'off'
	const browser = await chromium.launch({ headless: true, chromiumSandbox: sandboxed, args: ['--disable-dev-shm-usage'] }).catch((e) => {
		throw new Error(`exporting is not available on this server: the browser didn't start (${e.message.split('\n')[0]})`)
	})
	const timer = setTimeout(() => browser.close().catch(() => {}), TIMEOUT_MS)
	try {
		const context = await browser.newContext({
			extraHTTPHeaders: as.headers,
			viewport: { width: 1280, height: 800 },
			serviceWorkers: 'block',
		})
		const own = new URL(as.origin).origin
		await context.route('**/*', async (route) => {
			const request = route.request()
			const url = request.url()
			const origin = URL.parse(url)?.origin ?? ''
			if (origin === own || url.startsWith('data:') || url.startsWith('blob:')) return route.continue()
			// The page's requests carry the bridge's headers (secret included), so it never reaches another
			// host itself: images from tldraw's image host are fetched here, without them.
			if (TLDRAW_IMAGE_HOSTS.includes(origin) && request.method() === 'GET') {
				const image = await fetchImage(url).catch(() => null)
				return image
					? route.fulfill({ status: 200, headers: { 'content-type': image.type, 'access-control-allow-origin': '*' }, body: image.body })
					: route.abort('failed')
			}
			if (TLDRAW_IMAGE_HOSTS.includes(origin) && request.method() === 'OPTIONS') {
				return route.fulfill({
					status: 204,
					headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET' },
				})
			}
			return route.abort('blockedbyclient')
		})
		// The page joins the board as a visitor with this tldraw device id and name (one id per person).
		await context.addInitScript(
			({ id, name }) => {
				try {
					localStorage.setItem('tldraw:userPreferences', JSON.stringify({ editor: { id, name } }))
				} catch {}
			},
			{ id: `export-${stableId(`export:${personId}`)}`, name: visitorName }
		)
		const page = await context.newPage()
		await page.goto(`${as.origin}/f/${encodeURIComponent(boardId)}`, { timeout: TIMEOUT_MS })
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).editor), null, { timeout: 30_000 })
		await page.evaluate((pageId) => {
			;/** @type {any} */ (window).editor.setCurrentPage(pageId)
		}, pageId)
		// Wait until the page has every shape the board held when asked (it loads over live sync), or
		// until its count holds still for 2 s: someone may have deleted a shape since.
		await page.waitForFunction(
			(n) => {
				const w = /** @type {any} */ (window)
				const size = w.editor.getCurrentPageShapeIds().size
				if (size >= n) return true
				if (w.__shapeCount !== size) {
					w.__shapeCount = size
					w.__shapeCountSince = Date.now()
				}
				return size > 0 && Date.now() - w.__shapeCountSince > 2000
			},
			shapeCount,
			{ timeout: 30_000, polling: 200 }
		)
		return await use(page)
	} finally {
		clearTimeout(timer)
		await browser.close().catch(() => {})
	}
}

/** @param {any} page */
async function exportFrom(page, { format, bounds = undefined, shapeIds = undefined, maxSide }) {
	const out = await page.evaluate(
		async ({ format, maxSide, bounds, shapeIds }) => {
			const editor = /** @type {any} */ (window).editor
			const Box = editor.getViewportPageBounds().constructor
			const plain = (b) => b && { x: b.x, y: b.y, w: b.w, h: b.h }
			const pageBounds = plain(editor.getCurrentPageBounds())
			let ids = [...editor.getCurrentPageShapeIds()]
			if (shapeIds) ids = ids.filter((id) => shapeIds.includes(id))
			const box = bounds ? new Box(bounds.x, bounds.y, bounds.w, bounds.h) : null
			if (box) ids = ids.filter((id) => editor.getShapePageBounds(id)?.collides(box))
			if (!ids.length) return { empty: true }
			const padding = box ? 0 : 32
			const area = box ?? editor.getShapesPageBounds(ids)
			// One image pixel per scaled page unit (pixelRatio 1), so maxSide is the real limit.
			const scale = format === 'png' ? Math.min(4, maxSide / (Math.max(area.w, area.h) + 2 * padding)) : 1
			const { blob, width, height } = await editor.toImage(ids, {
				format,
				background: true,
				padding,
				scale,
				pixelRatio: 1,
				...(box && { bounds: box }),
			})
			const bytes = new Uint8Array(await blob.arrayBuffer())
			let s = ''
			for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
			return { base64: btoa(s), mimeType: blob.type, width, height, scale, area: plain(area), pageBounds }
		},
		{ format, maxSide, bounds: bounds ?? null, shapeIds: shapeIds ?? null }
	)
	if (out.empty) return /** @type {any} */ ({ empty: true })
	const data = Buffer.from(out.base64, 'base64')
	const size = pngSize(data) ?? { width: Math.round(out.width), height: Math.round(out.height) }
	return { ...out, ...size, data, mimeType: out.mimeType || (format === 'png' ? 'image/png' : 'image/svg+xml') }
}
