// Export a board page as PNG or SVG with tldraw office's own export (the editor in its web page,
// as the app's Export as uses), in a headless browser opened as the person. Nothing from tldraw is
// bundled here: the page is tldraw office's.
//
// The browser (Playwright's Chromium) starts for each export and closes after, one export at a
// time, so it uses memory only while exporting. While open, the page is on the board like a
// visitor, named so others can see what it is.
//
// The page may only load from tldraw office itself: everything else (embeds, bookmark images,
// any other site) is blocked. That keeps board content from pulling in outside code, which
// matters because Chromium's own sandbox can't run inside the bridge's systemd sandbox.
import { stableId } from './ids.mjs'

const TIMEOUT_MS = 60_000
const MAX_SIDE_PX = 4096

/** @type {Promise<unknown>} */
let queue = Promise.resolve()

/**
 * @param {{ origin: string, headers: Record<string, string> }} as  office.asPerson(person)
 * @param {{ boardId: string, pageId: string, format: 'png' | 'svg', shapeCount: number, personId: string, visitorName: string }} job
 * @returns {Promise<{ data: Buffer, mimeType: string, width: number, height: number }>}
 */
export function exportBoard(as, job) {
	const run = queue.then(() => exportNow(as, job))
	queue = run.catch(() => {})
	return run
}

async function exportNow(as, { boardId, pageId, format, shapeCount, personId, visitorName }) {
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
		const own = new URL(as.origin).origin
		await context.route('**/*', (route) => (new URL(route.request().url()).origin === own || route.request().url().startsWith('data:') || route.request().url().startsWith('blob:') ? route.continue() : route.abort('blockedbyclient')))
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
			async ({ format, maxSide }) => {
				const editor = /** @type {any} */ (window).editor
				const ids = [...editor.getCurrentPageShapeIds()]
				const bounds = editor.getCurrentPageBounds()
				const scale = format === 'png' ? Math.min(2, maxSide / Math.max(bounds?.w ?? 1, bounds?.h ?? 1, 1)) : 1
				const { blob, width, height } = await editor.toImage(ids, { format, background: true, padding: 32, scale })
				const bytes = new Uint8Array(await blob.arrayBuffer())
				let s = ''
				for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
				return { base64: btoa(s), mimeType: blob.type, width, height }
			},
			{ format, maxSide: MAX_SIDE_PX }
		)
		return { data: Buffer.from(out.base64, 'base64'), mimeType: out.mimeType || (format === 'png' ? 'image/png' : 'image/svg+xml'), width: out.width, height: out.height }
	} finally {
		clearTimeout(timer)
		await browser.close().catch(() => {})
	}
}
