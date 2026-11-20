// End-to-end test against the fake Linear. Needs `npm run start:mock` running (fresh BRIDGE_DB).
// Does what a person would do: open /linear, connect, name a board "ENG-1 …", comment, reply.
import { launch, signedIn, ORIGIN } from './pw/lib.mjs'

const MOCK = 'http://127.0.0.1:3399'
const shots = 'captures/shots/e2e'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mock = async () => (await fetch(`${MOCK}/_mock/comments`)).json()
const linearSays = (body) => fetch(`${MOCK}/_mock/comment`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json())
const check = (ok, what) => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`)
	if (!ok) process.exitCode = 1
}
async function until(fn, ms = 20_000) {
	const end = Date.now() + ms
	for (;;) {
		const v = await fn()
		if (v || Date.now() > end) return v
		await sleep(500)
	}
}

const b = await launch()
const { page: alice } = await signedIn(b, 'alice@example.test')
// Start clean: remove boards earlier runs left behind.
await alice.evaluate(async () => {
	for (const x of (await (await fetch('/api/boards')).json()).boards)
		if (/^ENG-/.test(x.name)) await fetch(`/api/boards/${x.boardId}`, { method: 'DELETE' })
})

// 1. Connect Linear from the settings page.
await alice.goto(`${ORIGIN}/linear`)
await alice.screenshot({ path: `${shots}-01-connect.png`, fullPage: true })
await alice.fill('input[name=apiKey]', 'wrong-key')
await alice.click('button:has-text("Connect")')
check(await alice.isVisible("text=Linear didn't accept that key"), 'a bad key shows a clear error')
await alice.fill('input[name=apiKey]', 'lin_api_mock')
await alice.click('button:has-text("Connect")')
check(await alice.isVisible('text=Connected to Acme (mock)'), 'connecting with a good key works')

// 2. Make a board and link it by name.
const board = await alice.evaluate(async () =>
	(await (await fetch('/api/boards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ENG-1 Ingestion flow' }) })).json())
)
const boardId = board.boardId ?? board.id
await until(async () => {
	await alice.goto(`${ORIGIN}/linear`)
	return alice.isVisible('td >> text=ENG-1')
})
check(await alice.isVisible('td >> text=ENG-1'), 'the board shows as linked to ENG-1')
await alice.screenshot({ path: `${shots}-02-linked.png`, fullPage: true })

// 3. Alice comments on a shape and mentions Bob.
await alice.goto(`${ORIGIN}/f/${boardId}`)
await sleep(2500)
await alice.keyboard.press('r')
await alice.mouse.move(400, 300); await alice.mouse.down(); await alice.mouse.move(600, 450, { steps: 5 }); await alice.mouse.up()
await alice.keyboard.press('Escape')
await alice.keyboard.press('c'); await alice.mouse.click(500, 370); await sleep(400)
await alice.keyboard.type('Can @Bob', { delay: 20 }); await sleep(700); await alice.keyboard.press('Enter')
await alice.keyboard.type(' check the retry logic?', { delay: 10 }); await alice.keyboard.press('Enter')
const root = await until(async () => (await mock()).comments.find((c) => c.body.includes('retry logic')))
check(root && root.body.includes('**Alice Test** commented on [ENG-1 Ingestion flow]'), 'board comment reached Linear under Alice’s name')
check(root?.body.includes('https://linear.app/acme/profiles/bob'), '@Bob became a Linear mention')
check(root?.body.includes(`/f/${boardId}?d=s`), 'the Linear comment links back to the spot')
console.log('      Linear body:', JSON.stringify(root?.body))

// 4. Bob replies on the board.
const { page: bob } = await signedIn(b, 'bob@example.test')
await bob.goto(`${ORIGIN}/f/${boardId}`); await sleep(2500)
await bob.getByTestId('comments.button').click(); await sleep(500)
await bob.getByText('check the retry logic').first().click(); await sleep(800)
await bob.screenshot({ path: `${shots}-bob-before-reply.png` })
await bob.mouse.click(720, 504); await sleep(300)
await bob.keyboard.type('Looking now', { delay: 10 }); await bob.keyboard.press('Enter')
const reply = await until(async () => (await mock()).comments.find((c) => c.body.includes('Looking now')))
check(reply?.parent?.id === root?.id, 'board reply is nested under the thread in Linear')
check(reply?.body.startsWith('**Bob Test:**'), 'board reply shows Bob as the author')

// 5. Replies and new comments from Linear.
await linearSays({ issue: 'ENG-1', parentId: root.id, userEmail: 'bob@example.test', body: 'Found it, fix is in https://linear.app/acme/profiles/alice' })
await linearSays({ issue: 'ENG-1', userEmail: 'dana@example.test', body: 'Top-level note from someone who only uses Linear' })
await sleep(15_000)
const { page: carol } = await signedIn(b, 'carol@example.test')
await carol.goto(`${ORIGIN}/f/${boardId}`); await sleep(2500)
await carol.mouse.click(513, 355); await sleep(800)
await carol.screenshot({ path: `${shots}-03-thread-on-board.png` })
check(await carol.isVisible('text=Found it, fix is in'), 'Linear reply shows in the board thread')
await carol.keyboard.press('Escape')
await carol.mouse.click(1307, 21); await sleep(800)
await carol.screenshot({ path: `${shots}-04-sidebar.png` })
check(await carol.isVisible('text=Top-level note from someone'), 'top-level Linear comment became a board thread')

// 6. No echoes, no duplicates.
await sleep(12_000)
const all = (await mock()).comments
check(all.length === 4, `Linear has exactly 4 comments (has ${all.length})`)

// 7. Link a board the way people would: paste its link into a ticket.
const other = await alice.evaluate(async () =>
	(await (await fetch('/api/boards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Design review' }) })).json())
)
const otherId = other.boardId ?? other.id
await fetch(`${MOCK}/_mock/describe`, { method: 'POST', body: JSON.stringify({ issue: 'ENG-2', description: `Sketches: ${ORIGIN}/f/${otherId}` }) })
const linkedByPaste = await until(async () => {
	await alice.goto(`${ORIGIN}/linear`)
	return alice.isVisible('td >> text=ENG-2')
}, 30_000)
check(linkedByPaste, 'pasting the board link into ENG-2 links "Design review" to it')
const card = await until(async () => (await mock()).attachments.find((a) => a.url === `${ORIGIN}/f/${otherId}` && a.issueId === 'i-eng-2'))
check(card?.title === 'Design review', 'ENG-2 got a link card for the board')
const { SyncClient, randomId } = await import('../src/sync-client.mjs')
const headers = { 'x-bridge-secret': process.env.BRIDGE_SECRET }
const schema = (await (await fetch(`${ORIGIN}/api/boards/${otherId}`, { headers })).json()).schema.serialized
const sc = new SyncClient({ origin: ORIGIN, boardId: otherId, schema, headers }); await sc.connect()
const pageId = sc.byType('page')[0].id, tid = `comment-thread:${randomId()}`
const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Comment on a board linked by pasting' }] }] }
await sc.put([
	{ id: tid, typeName: 'comment-thread', pageId, anchor: { type: 'point', x: 10, y: 10 }, createdBy: 'dev:carol@example.test', createdAt: Date.now(), resolved: null, isDeleted: false, meta: {} },
	{ id: `comment:${randomId()}`, typeName: 'comment', threadId: tid, pageId, authorId: 'dev:carol@example.test', createdAt: Date.now(), editedAt: null, body: doc, isDeleted: false, meta: {} },
])
sc.close()
const pasted = await until(async () => (await mock()).comments.find((c) => c.body.includes('linked by pasting')))
check(pasted?.issue.id === 'i-eng-2', 'a comment on that board lands on ENG-2')

await alice.goto(`${ORIGIN}/linear`); await sleep(500)
await alice.screenshot({ path: `${shots}-05-settings.png`, fullPage: true })
console.log(JSON.stringify({ boardId, rootId: root?.id }))
await b.close()
