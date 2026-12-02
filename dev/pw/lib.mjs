// Playwright helpers for the end-to-end tests: sign in as a test person.
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
export const ORIGIN = 'http://localhost:3333'
export async function launch() {
	return chromium.launch({ headless: process.env.HEADED ? false : true })
}
/** Screenshots from the end-to-end tests go here (not committed). */
export const SHOTS = 'captures/shots'
mkdirSync(SHOTS, { recursive: true })
export async function signedIn(browser, who) {
	const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
	const page = await ctx.newPage()
	page.on('console', (m) => { if (m.type() === 'error') console.log(`[${who} console]`, m.text().slice(0, 200)) })
	await page.goto(`${ORIGIN}/login?returnTo=/`)
	await page.click(`button[value="${who}"]`)
	await page.waitForLoadState('networkidle')
	return { ctx, page }
}
