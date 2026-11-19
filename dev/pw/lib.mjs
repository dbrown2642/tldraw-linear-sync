// Playwright helpers: sign in as a test person and record WebSocket frames.
import { chromium } from 'playwright'
import { appendFileSync } from 'node:fs'
export const ORIGIN = 'http://localhost:3333'
export async function launch() {
	return chromium.launch({ headless: process.env.HEADED ? false : true })
}
export async function signedIn(browser, who, { log } = {}) {
	const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
	const page = await ctx.newPage()
	if (log) {
		page.on('websocket', (ws) => {
			const w = (dir, payload) =>
				appendFileSync(log, JSON.stringify({ t: Date.now(), who, url: ws.url(), dir, payload: String(payload) }) + '\n')
			ws.on('framesent', (f) => w('out', f.payload))
			ws.on('framereceived', (f) => w('in', f.payload))
		})
	}
	page.on('console', (m) => { if (m.type() === 'error') console.log(`[${who} console]`, m.text().slice(0, 200)) })
	await page.goto(`${ORIGIN}/login?returnTo=/`)
	await page.click(`button[value="${who}"]`)
	await page.waitForLoadState('networkidle')
	return { ctx, page }
}
