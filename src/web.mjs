// The settings page, shown at <tldraw office>/linear. tldraw office's sign-in module proxies it
// here and passes the signed-in person in `x-office-person`; only that proxy can reach it.
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const ago = (ms) => {
	const s = Math.round((Date.now() - ms) / 1000)
	if (s < 60) return 'just now'
	if (s < 3600) return `${Math.round(s / 60)} min ago`
	if (s < 86400) return `${Math.round(s / 3600)} h ago`
	return new Date(ms).toLocaleDateString()
}

export function startWeb({ bridge, port, secret }) {
	const secretBuf = Buffer.from(secret)
	const trusted = (req) => {
		const got = Buffer.from(String(req.headers['x-bridge-secret'] ?? ''))
		return got.length === secretBuf.length && timingSafeEqual(got, secretBuf)
	}
	const server = createServer(async (req, res) => {
		const send = (status, html) => {
			res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
			res.end(html)
		}
		const back = (notice) => {
			res.writeHead(303, { location: `/linear${notice ? `?notice=${encodeURIComponent(notice)}` : ''}` })
			res.end()
		}
		if (!trusted(req)) return send(403, 'forbidden')
		// Health, for uptime monitors. Public through the proxy, so it carries no names or details.
		if (req.url === '/health') {
			const h = bridge.health()
			res.writeHead(h.ok ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
			return res.end(JSON.stringify({ ok: h.ok, problems: h.problems.map((p) => p.public) }))
		}
		let person
		try {
			person = JSON.parse(String(req.headers['x-office-person']))
		} catch {
			return send(403, 'forbidden')
		}
		const url = new URL(req.url, 'http://bridge')
		try {
			if (req.method === 'GET' && url.pathname === '/linear') {
				return send(200, page(bridge.status(), person, url.searchParams.get('notice'), url.searchParams.get('error')))
			}
			if (req.method === 'POST') {
				const form = new URLSearchParams(await readBody(req))
				const account = bridge.store.getJson('linear_account')
				const mayChange = canChange(person, account)
				const notAllowed = person.adminsExist ? 'Only server admins can change the Linear connection.' : `Only ${account?.connectedBy?.name} can change the Linear connection.`
				if (url.pathname === '/linear/connect') {
					if (!mayChange) return back(notAllowed)
					const key = form.get('apiKey') ?? ''
					if (!key.trim()) return back('Paste a Linear API key first.')
					try {
						await bridge.connectLinear(key, person)
					} catch (e) {
						res.writeHead(303, { location: `/linear?error=${encodeURIComponent(`Linear didn't accept that key: ${e.message}`)}` })
						return res.end()
					}
					return back('Connected. Paste a board’s link into a Linear ticket to link it.')
				}
				if (url.pathname === '/linear/disconnect') {
					if (!mayChange) return back(notAllowed)
					bridge.disconnectLinear(person)
					return back('Disconnected. Nothing syncs until someone connects again.')
				}
				if (url.pathname === '/linear/retry') {
					if (!mayChange) return back(notAllowed)
					bridge.store.retryFailed()
					bridge.store.retryNow()
					bridge.kick()
					return back('Retrying now.')
				}
			}
			send(404, 'not found')
		} catch (e) {
			bridge.store.log('error', `settings page: ${e.message}`)
			send(500, 'Something went wrong. Check the bridge log.')
		}
	})
	server.listen(port, '127.0.0.1')
	return server
}

/**
 * Who may connect or disconnect Linear: server admins if the server has any; otherwise whoever
 * connected it (and anyone, while it isn't connected).
 */
export const canChange = (person, account) => (person.adminsExist ? Boolean(person.admin) : !account || account.connectedBy?.id === person.id)

const readBody = (req) =>
	new Promise((resolve, reject) => {
		let s = ''
		req.on('data', (d) => {
			s += d
			if (s.length > 64 * 1024) req.destroy()
		})
		req.on('end', () => resolve(s))
		req.on('error', reject)
	})

function page(st, person, notice, error) {
	const a = st.account
	const linked = st.boards.filter((b) => b.issue_id)
	const broken = st.boards.filter((b) => b.link_error)
	const keys = (a?.teams ?? []).map((t) => t.key)
	const example = `${keys[0] ?? 'ENG'}-123`
	const mayChange = canChange(person, a)
	// Board names, comment previews and the activity log can reveal invite-only boards, so only the
	// people who manage the connection see them. Everyone sees health and how to link a board.
	const manager = mayChange && Boolean(a)
	const pending = st.counts.filter((c) => c.status === 'pending').reduce((n, c) => n + c.n, 0)
	const synced = st.counts.filter((c) => c.status === 'done').reduce((n, c) => n + c.n, 0)
	const h = st.health
	const last = (t) => (t ? ago(t) : 'not yet')
	const healthCard = !st.connected
		? ''
		: h.ok
			? `<section class="card ok"><b>Syncing normally.</b> <span class="muted">Last board → Linear: ${last(h.lastToLinear)} · last Linear → board: ${last(h.lastToBoard)} · checked Linear ${last(h.lastLinearCheck)}</span></section>`
			: `<section class="card problem"><b>Something’s wrong with syncing</b><ul>${h.problems.map((p) => `<li>${esc(p.message)}</li>`).join('')}</ul><p class="muted">Nothing is lost: comments wait and go through once this is fixed. Last board → Linear: ${last(h.lastToLinear)} · last Linear → board: ${last(h.lastToBoard)}</p></section>`

	const connectForm = `
		<div class="steps">
			<div class="step">
				<span class="num">1</span>
				<div>
					<p><b>Get a key from Linear.</b> This opens Linear in a new tab:</p>
					<p><a class="button" href="https://linear.app/settings/account/security" target="_blank" rel="noopener">Open Linear’s API key page ↗</a></p>
					<p class="muted">There, under <b>Personal API keys</b>, click <b>New API key</b>. Name it <code>tldraw office</code>, leave access as <b>Full access</b>, click <b>Create</b>, then <b>Copy</b>.</p>
				</div>
			</div>
			<div class="step">
				<span class="num">2</span>
				<form method="post" action="/linear/connect" id="connect">
					<p><b>Paste it here.</b> It connects as soon as you paste.</p>
					<div class="row"><input name="apiKey" id="apiKey" type="password" placeholder="lin_api_…" autocomplete="off" required><button id="go">Connect</button></div>
					<p class="muted" id="hint">Comments copied into Linear are posted with this key and say who wrote them on the board. The key stays on this server.</p>
				</form>
			</div>
		</div>
		<script>
			const input = document.getElementById('apiKey'), form = document.getElementById('connect'), hint = document.getElementById('hint')
			input.addEventListener('input', () => {
				const v = input.value.trim()
				if (/^lin_api_\\w{20,}$/.test(v)) { hint.textContent = 'Checking with Linear…'; document.getElementById('go').disabled = true; form.submit() }
				else if (v && !v.startsWith('lin_')) hint.textContent = 'That doesn’t look like a Linear key. Keys start with lin_api_.'
			})
		</script>`

	const body = !st.connected
		? `<section class="card">
				<h2>Connect Linear</h2>
				<p>Comments on boards will show up on the matching Linear ticket, with @mentions and notifications. Replies in Linear come back to the board.</p>
				${connectForm}
			</section>`
		: `<section class="card">
				<div class="split">
					<div>
						<h2>Connected to ${esc(a.viewer.organization.name)}</h2>
						<p class="muted">Posting as ${esc(a.viewer.name)} · set up by ${esc(a.connectedBy?.name ?? 'someone')}</p>
					</div>
					${mayChange ? `<form method="post" action="/linear/disconnect" onsubmit="return confirm('Stop syncing comments with Linear?')"><button class="quiet">Disconnect</button></form>` : ''}
				</div>
				<div class="stats">
					<div><b>${linked.length}</b><span>linked boards</span></div>
					<div><b>${synced}</b><span>comments synced</span></div>
					<div><b>${pending}</b><span>waiting</span></div>
				</div>
			</section>

			<section class="card">
				<h2>How to link a board</h2>
				<p><b>Paste the board’s link into the Linear ticket</b>: in the description, a comment, or the ticket’s links. To get the link, open the board and click <b>Share → Copy link</b>. Within a few seconds the ticket shows a card for the board, and from then on every new comment thread on the board goes to that ticket. Replies sync both ways.</p>
				<p class="muted">Paste the link into a different ticket later and new threads go there instead; threads already synced stay where they are. Boards that aren’t linked don’t sync. Shortcut: a ticket ID in the board’s name (like <code>${esc(example)} Ingestion flow</code>) also links it, and wins over pasted links.</p>
			</section>

			${manager ? `<section class="card">
				<h2>Linked boards</h2>
				${
					linked.length
						? `<table><thead><tr><th>Board</th><th>Ticket</th><th>Threads</th></tr></thead><tbody>${linked
								.map(
									(b) => `<tr>
										<td><a href="${esc(st.origin)}/f/${esc(b.board_id)}">${esc(b.name)}</a></td>
										<td><a href="${esc(b.issue_url)}" target="_blank" rel="noopener">${esc(b.issue_key)}</a> <span class="muted">${esc(b.issue_title)}</span></td>
										<td>${b.threads}${b.live ? '' : ' <span class="warn" title="The bridge isn’t connected to this board right now">●</span>'}</td>
									</tr>`
								)
								.join('')}</tbody></table>`
						: `<p class="muted">No boards are linked yet. Paste a board’s link into a Linear ticket to link it.</p>`
				}
				${broken.length ? `<h3>Couldn’t link</h3><ul>${broken.map((b) => `<li><a href="${esc(st.origin)}/f/${esc(b.board_id)}">${esc(b.name)}</a>: ${esc(b.link_error)}</li>`).join('')}</ul>` : ''}
			</section>` : `<section class="card"><p class="muted">Board details, waiting comments and activity are visible to ${a?.connectedBy?.name ? esc(a.connectedBy.name) : 'whoever set this up'}${person.adminsExist ? ' and server admins' : ''}.</p></section>`}

			${
				manager && st.failed.length
					? `<section class="card problem">
						<div class="split"><h2>Couldn’t sync</h2><form method="post" action="/linear/retry"><button>Retry these</button></form></div>
						<p class="muted">The bridge tried for a day and stopped. Fix the cause (see the error), then retry.</p>
						<ul>${st.failed.map((r) => `<li>${r.direction === 'to_linear' ? 'Board → Linear' : 'Linear → board'}: “${esc(r.preview)}” <span class="muted">· ${esc(r.error)}</span></li>`).join('')}</ul>
					</section>`
					: ''
			}
			${
				manager && st.waiting.length
					? `<section class="card ${st.waiting.some((r) => Date.now() - r.queued_at > 120_000) ? 'problem' : ''}">
						<div class="split"><h2>Waiting to sync</h2><form method="post" action="/linear/retry"><button>Retry now</button></form></div>
						<p class="muted">These keep retrying on their own. Nothing is dropped.</p>
						<ul>${st.waiting.map((r) => `<li>${r.direction === 'to_linear' ? 'Board → Linear' : 'Linear → board'}: “${esc(r.preview)}” <span class="muted">· waiting ${ago(r.queued_at).replace(' ago', '')}${r.error ? ` · ${esc(r.error)}` : ''}</span></li>`).join('')}</ul>
					</section>`
					: ''
			}

			${manager ? `<section class="card">
				<h2>Recent activity</h2>
				${st.events.length ? `<ul class="log">${st.events.map((e) => `<li class="${esc(e.level)}"><span class="muted">${ago(e.at)}</span> ${esc(e.message)}</li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>'}
			</section>` : ''}`

	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Linear · tldraw office</title>
<style>
:root { --bg:#f7f7f8; --card:#fff; --text:#1d1d1f; --muted:#6b6b73; --line:#e6e6ea; --accent:#5e6ad2; --warn:#b54708; --bad:#b42318; }
@media (prefers-color-scheme: dark) { :root { --bg:#141416; --card:#1e1e21; --text:#ececef; --muted:#9a9aa3; --line:#2e2e33; --accent:#8b93ff; --warn:#f5a524; --bad:#ff6b5e; } }
* { box-sizing:border-box } body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,sans-serif }
main { max-width:760px; margin:0 auto; padding:32px 16px 64px }
header { display:flex; align-items:center; justify-content:space-between; margin-bottom:20px }
header h1 { font-size:22px; margin:0 } header a { color:var(--muted); text-decoration:none; font-size:14px }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px 22px; margin-bottom:16px }
.card h2 { font-size:16px; margin:0 0 8px } .card h3 { font-size:14px; margin:16px 0 4px }
.muted { color:var(--muted); font-size:13px } a { color:var(--accent) } code { background:var(--bg); border:1px solid var(--line); border-radius:4px; padding:0 4px; font-size:13px }
.split { display:flex; justify-content:space-between; align-items:flex-start; gap:12px }
.row { display:flex; gap:8px; margin:8px 0 } input { flex:1; min-width:0; padding:9px 11px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--text); font:inherit }
button { padding:9px 16px; border:0; border-radius:8px; background:var(--accent); color:#fff; font:inherit; font-weight:500; cursor:pointer }
button.quiet { background:transparent; color:var(--muted); border:1px solid var(--line) }
ol { padding-left:20px }
.steps { margin-top:16px; display:grid; gap:18px } .step { display:flex; gap:14px } .step > div, .step > form { flex:1; min-width:0 } .step p { margin:0 0 8px }
.num { flex:none; width:26px; height:26px; border-radius:50%; background:var(--accent); color:#fff; display:grid; place-items:center; font-size:13px; font-weight:600 }
a.button { display:inline-block; padding:9px 16px; border-radius:8px; background:var(--accent); color:#fff; text-decoration:none; font-weight:500 }
button:disabled { opacity:.6 } .stats { display:flex; gap:28px; margin-top:14px } .stats b { display:block; font-size:22px } .stats span { color:var(--muted); font-size:13px }
table { width:100%; border-collapse:collapse; font-size:14px } th { text-align:left; color:var(--muted); font-weight:500; font-size:13px } th,td { padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top }
.notice { background:color-mix(in srgb, var(--accent) 12%, var(--card)); border-color:color-mix(in srgb, var(--accent) 35%, var(--line)) }
.ok { border-color:color-mix(in srgb, #12b76a 45%, var(--line)) } .ok b { color:#12b76a }
.problem, .error { border-color:color-mix(in srgb, var(--bad) 45%, var(--line)) } .warn { color:var(--warn) }
.log { list-style:none; padding:0; margin:0; font-size:14px } .log li { padding:4px 0 } .log .error { color:var(--bad) } .log .warn { color:var(--warn) }
@media (max-width:560px) { .stats { gap:18px } td .muted { display:block } }
</style></head>
<body><main>
<header><h1>Linear</h1><a href="/">← Back to files</a></header>
${notice ? `<section class="card notice">${esc(notice)}</section>` : ''}
${healthCard}
${error ? `<section class="card error">${esc(error)}</section>` : ''}
${body}
</main></body></html>`
}
