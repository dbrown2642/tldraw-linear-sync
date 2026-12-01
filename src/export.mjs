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

/** @type {Promise<unknown>} */
let queue = Promise.resolve()

/**
 * @param {{ origin: string, headers: Record<string, string> }} as  office.asPerson(person)
 * @param {{ boardId: string, pageId: string, format: 'png' | 'svg', shapeCount: number, personId: string, visitorName: string,
 *   bounds?: { x: number, y: number, w: number, h: number }, shapeIds?: string[], maxSide: number }} job
 *   bounds: only this area of the page; shapeIds: only these shapes. maxSide: longest side in pixels.
 * @returns {Promise<{ empty?: boolean, data: Buffer, mimeType: string, width: number, height: number, scale: number,
 *   area: { x: number, y: number, w: number, h: number }, pageBounds: { x: number, y: number, w: number, h: number } }>}
 */
export function exportBoard(as, job) {
	const run = queue.then(() => exportNow(as, job))
	queue = run.catch(() => {})
	return run
}

async function exportNow(as, { boardId, pageId, format, shapeCount, personId, visitorName, bounds = undefined, shapeIds = undefined, maxSide }) {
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
		const context = await browser.newContext({ extraHTTPHeaders: as.headers, viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
		const allowed = new Set([new URL(as.origin).origin, ...TLDRAW_IMAGE_HOSTS])
		await context.route('**/*', (route) => {
			const url = route.request().url()
			return allowed.has(URL.parse(url)?.origin ?? '') || url.startsWith('data:') || url.startsWith('blob:') ? route.continue() : route.abort('blockedbyclient')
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
			/** @type {any} */ (window).editor.setCurrentPage(pageId)
		}, pageId)
		// Wait until the page has every shape the board holds (it loads over live sync).
		await page.waitForFunction((n) => /** @type {any} */ (window).editor.getCurrentPageShapeIds().size >= n, shapeCount, { timeout: 30_000 })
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
				const scale = format === 'png' ? Math.min(2, maxSide / (Math.max(area.w, area.h) + 2 * padding)) : 1
				const { blob, width, height } = await editor.toImage(ids, { format, background: true, padding, scale, ...(box && { bounds: box }) })
				const bytes = new Uint8Array(await blob.arrayBuffer())
				let s = ''
				for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
				return { base64: btoa(s), mimeType: blob.type, width, height, scale, area: plain(area), pageBounds }
			},
			{ format, maxSide, bounds: bounds ?? null, shapeIds: shapeIds ?? null }
		)
		if (out.empty) return /** @type {any} */ ({ empty: true })
		return { ...out, data: Buffer.from(out.base64, 'base64'), mimeType: out.mimeType || (format === 'png' ? 'image/png' : 'image/svg+xml') }
	} finally {
		clearTimeout(timer)
		await browser.close().catch(() => {})
	}
}
