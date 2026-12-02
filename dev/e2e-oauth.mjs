// End-to-end test of the production setup against the fake Linear: Sign in with Linear,
// Connect Linear (app), comments posted as their author (or by the app under the author's name),
// replies by webhook, token refresh.
// Needs `npm run start:oauth` running (separate data: office-data-oauth/, bridge-data/oauth.sqlite).
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'
import { SyncClient, randomId } from '../src/sync-client.mjs'

mkdirSync('captures/shots', { recursive: true }) // screenshots (not committed)
const ORIGIN = 'http://localhost:3333'
const MOCK = 'http://127.0.0.1:3399'
const shots = 'captures/shots/oauth'
const headers = { 'x-bridge-secret': process.env.BRIDGE_SECRET }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mock = async () => (await fetch(`${MOCK}/_mock/comments`)).json()
const check = (ok, what) => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`)
	if (!ok) process.exitCode = 1
}
async function until(fn, ms = 20_000) {
	const end = Date.now() + ms
	for (;;) {
		const v = await fn()
		if (v || Date.now() > end) return v
		await sleep(250)
	}
}
const boundDevice = (personId) => {
	const db = new DatabaseSync('bridge-data/oauth.sqlite', { readOnly: true })
	const v = db.prepare(`SELECT device_id FROM devices WHERE person_id = ? AND conflict = 0`).get(personId)?.device_id
	db.close()
	return v ? String(v) : null
}
const savedTokens = () => {
	const db = new DatabaseSync('bridge-data/oauth.sqlite', { readOnly: true })
	const v = db.prepare(`SELECT value FROM settings WHERE key = 'linear_oauth'`).get()?.value
	db.close()
	return v ? JSON.parse(String(v)) : null
}

if (!(await fetch(`${MOCK}/_mock/comments`).then(() => true, () => false))) {
	console.error('The fake Linear isn’t running. Start the test setup with `npm run start:oauth`.')
	process.exit(1)
}

const browser = await chromium.launch()
const page = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage()

// 1. Sign in with Linear.
await page.goto(`${ORIGIN}/linear`)
check(page.url().startsWith(`${MOCK}/oauth/authorize`), 'signing in sends people to Linear')
check(new URL(page.url()).searchParams.get('scope') === 'read,write', 'sign-in asks to read and to act as the person (comments and reactions)')
await page.click('text=Approve as Alice Test')
await page.waitForURL(`${ORIGIN}/linear`)
check(await page.isVisible('h1:has-text("Linear sync")'), 'after approving, Alice is signed in and back on /linear')
await page.goto(`${ORIGIN}/`) // as anyone would: open tldraw office itself
await page.waitForLoadState('networkidle')
await page.goto(`${ORIGIN}/linear`)

// 2. Connect Linear as an app.
await page.screenshot({ path: `${shots}-01-not-connected.png`, fullPage: true })
await page.click('text=Connect Linear')
const authorize = new URL(page.url())
check(authorize.searchParams.get('actor') === 'app' && authorize.searchParams.get('scope') === 'read,comments:create,issues:create', 'connecting asks for the app actor and the least scopes')
await page.click('text=Approve as Alice Test')
await page.waitForURL(/\/linear\?m=/)
check(await page.isVisible('dd:has-text("Linear app")'), 'connected as the Linear app')
const firstTokens = savedTokens()

// 3. Alice signed in with Linear, so her board comment is posted as her. Bob hasn't: his is posted
// by the app under his Linear name and picture.
const board = await (await fetch(`${ORIGIN}/api/boards`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: `ENG-1 OAuth test ${randomId().slice(0, 4)}` }) })).json()
await until(async () => {
	await page.goto(`${ORIGIN}/linear`)
	return page.isVisible(`a:has-text("${board.name}")`)
})
const schema = (await (await fetch(`${ORIGIN}/api/boards/${board.boardId}`, { headers })).json()).schema.serialized
const sc = new SyncClient({ origin: ORIGIN, boardId: board.boardId, schema, headers })
await sc.connect()
const pageId = sc.byType('page')[0].id
// Alice opens the board in her browser; the bridge learns which device is hers.
await page.goto(`${ORIGIN}/f/${board.boardId}`)
const aliceDevice = await until(() => boundDevice('linear:alice@example.test'), 30_000)
check(Boolean(aliceDevice), 'the bridge matched Alice’s browser to her sign-in')
const tid = `comment-thread:${randomId()}`
await sc.put([
	{ id: tid, typeName: 'comment-thread', pageId, anchor: { type: 'point', x: 0, y: 0 }, createdBy: aliceDevice, createdAt: Date.now(), resolved: null, isDeleted: false, meta: {} },
	{ id: `comment:${randomId()}`, typeName: 'comment', threadId: tid, pageId, authorId: aliceDevice, createdAt: Date.now(), editedAt: null, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Posted through the app' }] }] }, isDeleted: false, meta: {} },
])
const root = await until(async () => (await mock()).comments.find((c) => c.body.includes('Posted through the app')))
check(root?.user.email === 'alice@example.test' && !root.createAsUser, `Alice’s comment is posted by Alice’s own Linear account (author: ${root?.user.email ?? root?.user.name})`)
check(root?.subscribed === true, 'posting as Alice subscribes her to the issue, as commenting in Linear does')
check(root?.body.startsWith('On [') && !root.body.includes('**Alice'), 'no bold name in the text')
await sc.put([{ id: `comment:${randomId()}`, typeName: 'comment', threadId: tid, pageId, authorId: 'linear:bob@example.test', createdAt: Date.now(), editedAt: null, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bob, without permission' }] }] }, isDeleted: false, meta: {} }])
const bobs = await until(async () => (await mock()).comments.find((c) => c.body.includes('Bob, without permission')))
check(bobs?.createAsUser === 'bob' && bobs?.displayIconUrl === 'https://avatars.example.test/bob.png' && bobs?.parent?.id === root?.id, `Bob’s reply is posted by the app as “bob (via app)” with his picture, in the thread (createAsUser: ${bobs?.createAsUser})`)

// 4. A reply in Linear reaches the board through the webhook (polling is every 2 min here).
const sentAt = Date.now()
await fetch(`${MOCK}/_mock/comment`, { method: 'POST', body: JSON.stringify({ issue: 'ENG-1', parentId: root.id, userEmail: 'bob@example.test', body: 'Reply delivered by webhook' }) })
const arrived = await until(() => sc.byType('comment').find((c) => JSON.stringify(c.body).includes('Reply delivered by webhook')), 15_000)
check(Boolean(arrived), `a Linear reply reached the board by webhook in ${((Date.now() - sentAt) / 1000).toFixed(1)} s`)

// 5. A forged webhook is refused.
const forged = await fetch(`${ORIGIN}/linear/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'linear-signature': 'f'.repeat(64) }, body: JSON.stringify({ type: 'Comment', action: 'create', webhookTimestamp: Date.now(), data: { id: 'x' } }) })
check(forged.status === 401, `a webhook with a bad signature is refused (HTTP ${forged.status})`)

// 6. Tokens refresh before they expire (the fake Linear issues 320-second tokens; the bridge refreshes when under 5 minutes remain).
await until(async () => savedTokens()?.accessToken !== firstTokens?.accessToken, 90_000)
const refreshed = savedTokens()
check(refreshed?.accessToken !== firstTokens?.accessToken && refreshed?.refreshToken !== firstTokens?.refreshToken, 'tokens were refreshed and the rotated refresh token was saved')
await fetch(`${MOCK}/_mock/comment`, { method: 'POST', body: JSON.stringify({ issue: 'ENG-1', parentId: root.id, userEmail: 'bob@example.test', body: 'After the refresh' }) })
check(Boolean(await until(() => sc.byType('comment').find((c) => JSON.stringify(c.body).includes('After the refresh')), 15_000)), 'syncing still works with the refreshed tokens')

await page.goto(`${ORIGIN}/linear`)
await page.screenshot({ path: `${shots}-02-connected.png`, fullPage: true })
sc.close()
await browser.close()
