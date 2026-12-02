// End-to-end: what names people see. Two people sign in with Linear in separate browsers and open the
// same board at the same moment. Each browser is named by its owner's Linear username and matched to
// them; a comment made on the board and a reply made in Linear show the same name to both people.
// Needs `npm run start:oauth` running. Screenshots: captures/shots/names-*.png
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'
import { DatabaseSync } from 'node:sqlite'
import { SyncClient, randomId } from '../src/sync-client.mjs'
mkdirSync('captures/shots', { recursive: true }) // screenshots (not committed)
const ORIGIN = 'http://localhost:3333', MOCK = 'http://127.0.0.1:3399'
const headers = { 'x-bridge-secret': process.env.BRIDGE_SECRET }
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) process.exitCode = 1 }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 30000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(300) } }
const bound = (p) => { const db = new DatabaseSync('bridge-data/oauth.sqlite', { readOnly: true }); const v = db.prepare('SELECT device_id FROM devices WHERE person_id = ?').get(p)?.device_id; db.close(); return v ? String(v) : null }
const browser = await chromium.launch()
const ctx = async (who) => { const c = await browser.newContext({ viewport: { width: 1200, height: 800 } }); const p = await c.newPage(); await p.goto(`${ORIGIN}/linear`); await p.click(`text=Approve as ${who}`); await p.waitForURL(`${ORIGIN}/linear`); return p }
const alice = await ctx('Alice Test')
await alice.click('text=Connect Linear'); await alice.click('text=Approve as Alice Test'); await alice.waitForURL(/\/linear\?m=/)
const bob = await ctx('Bob Test')
const board = await (await fetch(`${ORIGIN}/api/boards`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ name: `ENG-1 names ${randomId().slice(0, 4)}` }) })).json()
await until(async () => (await (await fetch(`${ORIGIN}/linear/status`, { headers })).text()).includes(board.boardId), 60000)
await alice.goto(`${ORIGIN}/f/${board.boardId}`); await bob.goto(`${ORIGIN}/f/${board.boardId}`)
const ad = await until(() => bound('linear:alice@example.test'), 5000), bd = await until(() => bound('linear:bob@example.test'), 5000)
check(Boolean(ad && bd), 'both browsers were matched to their sign-ins, though they opened the board at the same moment')
if (!ad || !bd) { await browser.close(); process.exit(1) }
await sleep(3000)
const { users } = await (await fetch(`${ORIGIN}/api/users`, { headers })).json()
const nameOf = (id) => users.find((u) => u.id === id)?.name
check(nameOf(ad) === 'alice' && nameOf(bd) === 'bob', `browsers are named by Linear username (${nameOf(ad)}, ${nameOf(bd)})`)
check(nameOf('linear:alice@example.test') === 'alice', 'sign-ins are named by Linear username, not full name')
const schema = (await (await fetch(`${ORIGIN}/api/boards/${board.boardId}`, { headers })).json()).schema.serialized
const sc = new SyncClient({ origin: ORIGIN, boardId: board.boardId, schema, headers }); await sc.connect()
const pageId = sc.byType('page')[0].id, tid = `comment-thread:${randomId()}`
const doc = (t) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
await sc.put([
 { id: tid, typeName: 'comment-thread', pageId, anchor: { type: 'point', x: 200, y: 200 }, createdBy: ad, createdAt: Date.now(), resolved: null, isDeleted: false, meta: {} },
 { id: `comment:${randomId()}`, typeName: 'comment', threadId: tid, pageId, authorId: ad, createdAt: Date.now(), editedAt: null, body: doc('alice on canvas'), isDeleted: false, meta: {} },
])
const root = await until(async () => (await (await fetch(`${MOCK}/_mock/comments`)).json()).comments.find((c) => c.body.includes('alice on canvas')))
await fetch(`${MOCK}/_mock/comment`, { method: 'POST', body: JSON.stringify({ issue: 'ENG-1', parentId: root.id, userEmail: 'alice@example.test', body: 'alice in linear' }) })
await until(() => sc.byType('comment').find((c) => JSON.stringify(c.body).includes('alice in linear')))
const fromLinear = sc.byType('comment').find((c) => JSON.stringify(c.body).includes('alice in linear'))
check(fromLinear?.authorId === ad, 'Alice’s reply in Linear appears on the board from her browser, like her board comment')
// Reactions made in Linear appear on the board (webhook), and go when removed in Linear.
const mockReact = async (body, remove = false) => (await fetch(`${MOCK}/_mock/reaction${remove ? '?remove' : ''}`, { method: 'POST', body: JSON.stringify(body) })).json()
const bobThumb = await mockReact({ commentId: root.id, userEmail: 'bob@example.test', emoji: '+1' })
await mockReact({ commentId: root.id, userEmail: 'alice@example.test', emoji: 'rocket' })
const reacted = await until(() => sc.byType('comment-reaction').length === 2, 10000)
const rs = sc.byType('comment-reaction')
check(reacted && rs.some((r) => r.emoji === '👍' && r.userId === bd) && rs.some((r) => r.emoji === '🚀' && r.userId === ad), `Linear reactions appear on the board as each person's (${rs.map((r) => r.emoji).join(' ')})`)
await sleep(1500)
for (const [n, p] of [['alice', alice], ['bob', bob]]) { await p.mouse.click(213, 185); await sleep(1200); await p.screenshot({ path: `captures/shots/reactions-${n}.png` }); await p.keyboard.press('Escape'); await sleep(300) }
await mockReact({ id: bobThumb.id }, true)
check(await until(() => sc.byType('comment-reaction').length === 1, 10000), 'a reaction removed in Linear is removed from the board')
await sleep(2000)
for (const [n, p] of [['alice', alice], ['bob', bob]]) { await p.mouse.click(213, 185); await sleep(1200); await p.screenshot({ path: `captures/shots/names-${n}.png` }); const names = await p.locator('text=/^(alice|bob|You|Anonymous)$/').allTextContents(); check(names.filter((x) => x === 'alice').length >= 2 && !names.includes('Anonymous') && !names.includes('You'), `${n} sees both comments as “alice” (${names.join(', ')})`) }
// A reaction made on the board goes to Linear as the person (their sign-in includes `write`), and goes when removed.
const boardTada = { id: `comment-reaction:${encodeURIComponent(sc.byType('comment').find((c) => JSON.stringify(c.body).includes('alice on canvas')).id)}:${encodeURIComponent(bd)}:${encodeURIComponent('🎉')}`, typeName: 'comment-reaction', commentId: sc.byType('comment').find((c) => JSON.stringify(c.body).includes('alice on canvas')).id, threadId: tid, pageId, userId: bd, emoji: '🎉', createdAt: Date.now(), meta: {} }
await sc.put([boardTada])
const linearReactions = async () => (await (await fetch(`${MOCK}/_mock/comments`)).json()).reactions.filter((r) => r.commentId === root.id)
const tada = await until(async () => (await linearReactions()).find((r) => r.emoji === 'tada'), 10000)
check(tada?.user.email === 'bob@example.test', 'a board reaction is added in Linear by the person who reacted')
await sc.remove([boardTada.id])
check(await until(async () => !(await linearReactions()).some((r) => r.emoji === 'tada'), 10000), 'a reaction removed on the board is removed in Linear')
check(sc.byType('comment-reaction').length === 1, 'nothing was copied back to the board')
for (const [n, p] of [['admin', alice], ['member', bob]]) { await p.goto(`${ORIGIN}/linear`); await p.screenshot({ path: `captures/shots/linear-page-${n}.png`, fullPage: true }) }
sc.close(); await browser.close()
