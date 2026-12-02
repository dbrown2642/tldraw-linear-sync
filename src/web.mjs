// The bridge's HTTP server. tldraw office's sign-in module (bridge-hooks.mjs) proxies these
// paths to it and passes the signed-in person in `x-office-person`; nothing else can reach it.
//   /linear, /linear/*   settings and status page (signed-in people)
//   /health              health summary for uptime monitors (public, no names)
//   /webhook             Linear webhook deliveries (public, verified by signature)
//   /mcp, /oauth/*, /.well-known/oauth-*   agents (MCP); see mcp-http.mjs
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { PendingAuth, authorizeUrl, exchangeCode } from './linear-oauth.mjs'
import { agentRoutes } from './mcp-http.mjs'

/** The picture Linear shows beside comments agents wrote (assets/agent-icon.svg, as PNG). */
const AGENT_ICON = readFileSync(new URL('../assets/agent-icon.png', import.meta.url))

const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const APP_SCOPES = 'read,comments:create,issues:create'
const WEBHOOK_MAX_AGE_MS = 60_000

function relative(ms) {
	if (!ms) return 'never'
	const s = Math.round((Date.now() - ms) / 1000)
	if (s < 60) return `${s} s ago`
	if (s < 3600) return `${Math.round(s / 60)} min ago`
	if (s < 86400) return `${Math.round(s / 3600)} h ago`
	return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
}

/**
 * Who may connect or disconnect Linear: server admins if the server has any; otherwise whoever
 * connected it (and anyone, while it isn't connected).
 */
export const canChange = (person, account) => (person.adminsExist ? Boolean(person.admin) : !account || account.connectedBy?.id === person.id)

/** Verify a Linear webhook delivery: HMAC-SHA256 of the raw body, and a recent timestamp. */
export function verifyWebhook(secret, rawBody, headers, now = Date.now()) {
	const signature = String(headers['linear-signature'] ?? '')
	const expected = createHmac('sha256', secret).update(rawBody).digest('hex')
	if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null
	let payload
	try {
		payload = JSON.parse(rawBody)
	} catch {
		return null
	}
	const sentAt = Number(payload.webhookTimestamp ?? headers['linear-timestamp'])
	if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > WEBHOOK_MAX_AGE_MS) return null
	return payload
}

/**
 * @param {{ bridge: import('./bridge.mjs').Bridge, port: number, secret: string,
 *   oauth: ReturnType<typeof import('./linear-oauth.mjs').oauthConfig>, webhookSecret: string | null }} options
 */
// Claude's web and desktop apps receive MCP sign-ins here.
const DEFAULT_REDIRECT_URIS = 'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback'

export function startWeb({ bridge, port, secret, oauth, webhookSecret }) {
	const secretBuf = Buffer.from(secret)
	const trusted = (req) => {
		const got = Buffer.from(String(req.headers['x-bridge-secret'] ?? ''))
		return got.length === secretBuf.length && timingSafeEqual(got, secretBuf)
	}
	const pending = new PendingAuth()
	// Messages shown after an action are kept here and referenced by id, so a crafted link can't
	// make the page display arbitrary text.
	const flashes = new Map()
	const redirectUri = () => `${bridge.origin}/linear/oauth/callback`
	const redirectUris = (process.env.MCP_REDIRECT_URIS ?? DEFAULT_REDIRECT_URIS).split(',').map((h) => h.trim()).filter(Boolean)
	const agents = agentRoutes({ bridge, redirectUris, readBody })

	const server = createServer(async (req, res) => {
		const send = (status, body, type = 'text/html; charset=utf-8') => {
			res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
			res.end(body)
		}
		const back = (kind, text) => {
			const id = randomBytes(12).toString('base64url')
			flashes.set(id, { kind, text, expires: Date.now() + 60_000 })
			for (const [k, v] of flashes) if (v.expires < Date.now()) flashes.delete(k)
			res.writeHead(303, { location: `/linear?m=${id}` })
			res.end()
		}
		const redirect = (location) => {
			res.writeHead(302, { location })
			res.end()
		}
		if (!trusted(req)) return send(403, 'Forbidden', 'text/plain')
		const url = new URL(req.url ?? '/', 'http://bridge')

		if (url.pathname === '/health') {
			const h = bridge.health()
			return send(h.ok ? 200 : 503, JSON.stringify({ ok: h.ok, problems: h.problems.map((p) => p.public) }), 'application/json')
		}

		if (url.pathname === '/agent-icon.png' && req.method === 'GET') {
			res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' })
			return res.end(AGENT_ICON)
		}

		if (url.pathname === '/webhook' && req.method === 'POST') {
			if (!webhookSecret) return send(404, 'Not found', 'text/plain')
			const raw = await readBody(req)
			const payload = verifyWebhook(webhookSecret, raw, req.headers)
			if (!payload) return send(401, 'Invalid signature or timestamp', 'text/plain')
			send(200, 'OK', 'text/plain') // Linear expects an answer within 5 s; do the work after.
			bridge.onWebhook(payload).catch((e) => bridge.store.log('warn', `Processing a Linear webhook failed: ${e.message}. The next poll retrieves the comment.`))
			return
		}

		try {
			if (await agents.handle(req, res, url)) return
		} catch (e) {
			bridge.store.log('error', `Agent request ${url.pathname} failed: ${e.stack ?? e.message}`)
			if (!res.headersSent) return send(500, 'Internal error', 'text/plain')
			return res.end()
		}

		// From the sign-in module (tldraw office process), never proxied from outside: see bridge-hooks.mjs.
		if (url.pathname === '/person-token' && req.method === 'POST') {
			let b
			try {
				b = JSON.parse(await readBody(req))
			} catch {
				return send(400, 'Bad request', 'text/plain')
			}
			const t = b?.tokens
			if (typeof b?.email !== 'string' || !b.email.includes('@') || typeof t?.accessToken !== 'string' || typeof t?.expiresAt !== 'number') return send(400, 'Bad request', 'text/plain')
			bridge.savePersonTokens(b.email, String(b.name ?? b.email), t)
			return send(204, '', 'text/plain')
		}

		let person
		try {
			person = JSON.parse(String(req.headers['x-office-person']))
		} catch {
			return send(403, 'Forbidden', 'text/plain')
		}
		try {
			const account = bridge.store.getJson('linear_account')
			const mayChange = canChange(person, account)
			const notAllowed = person.adminsExist
				? 'Only server admins can change the Linear connection.'
				: `Only ${account?.connectedBy?.name ?? 'the person who connected Linear'} can change the Linear connection.`

			if (req.method === 'GET' && url.pathname === '/linear') {
				const flash = flashes.get(url.searchParams.get('m') ?? '')
				const auth = agents.ready()?.auth
				const connected = auth ? await auth.agentsOf(person.id) : []
				return send(200, page(bridge.status(), person, { oauth: Boolean(oauth), notice: flash?.kind === 'notice' ? flash.text : null, error: flash?.kind === 'error' ? flash.text : null, agents: connected, mcpUrl: auth?.mcpUrl ?? `${bridge.origin}/mcp` }))
			}

			if (req.method === 'GET' && url.pathname === '/linear/connect') {
				if (!oauth) return back('error', 'Connecting as an app is not configured on this server.')
				if (!mayChange) return back('error', notAllowed)
				const { state, challenge } = pending.start({ personId: person.id })
				return redirect(authorizeUrl(oauth, { redirectUri: redirectUri(), scope: APP_SCOPES, state, challenge, actor: 'app' }))
			}

			if (req.method === 'GET' && url.pathname === '/linear/oauth/callback') {
				const started = pending.take(url.searchParams.get('state'))
				if (!started || started.personId !== person.id) return back('error', 'The Linear authorization expired or was started by someone else. Try again.')
				if (url.searchParams.get('error')) return back('error', `Linear returned an error: ${url.searchParams.get('error_description') ?? url.searchParams.get('error')}`)
				try {
					const tokens = await exchangeCode(oauth, { code: url.searchParams.get('code') ?? '', redirectUri: redirectUri(), verifier: started.verifier })
					await bridge.connectLinearApp(tokens, person)
				} catch (e) {
					return back('error', `Connecting failed: ${e.message}`)
				}
				return back('notice', 'Connected.')
			}

			// From the page shown right after signing in: this browser's tldraw id belongs to this person.
			if (req.method === 'POST' && url.pathname === '/linear/device') {
				let deviceId
				try {
					deviceId = JSON.parse(await readBody(req))?.deviceId
				} catch {}
				if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) return send(400, 'Bad request', 'text/plain')
				bridge.claimDevice(deviceId, person)
				return send(204, '', 'text/plain')
			}

			if (req.method === 'POST') {
				const form = new URLSearchParams(await readBody(req))
				if (url.pathname === '/linear/connect-key') {
					if (!mayChange) return back('error', notAllowed)
					const key = (form.get('apiKey') ?? '').trim()
					if (!key) return back('error', 'Enter an API key.')
					try {
						await bridge.connectLinear(key, person)
					} catch (e) {
						return back('error', `Connecting with the API key failed: ${e.message}`)
					}
					return back('notice', 'Connected.')
				}
				if (url.pathname === '/linear/revoke') {
					if (!person.id?.includes('@')) return back('error', 'No Linear tokens are stored for you.')
					bridge.forgetOwnTokens(person.id.slice(person.id.indexOf(':') + 1), person.name)
					return back('notice', 'Your Linear tokens were deleted.')
				}
				if (url.pathname === '/linear/agents/disconnect') {
					const auth = agents.ready()?.auth
					const ok = auth ? await auth.disconnect(person.id, form.get('grantId') ?? '') : false
					return ok ? back('notice', 'The agent was disconnected. It has to be approved again to use this server.') : back('error', 'No such agent is connected for you.')
				}
				if (url.pathname === '/linear/disconnect') {
					if (!mayChange) return back('error', notAllowed)
					bridge.disconnectLinear(person)
					return back('notice', 'Disconnected. Nothing is synced until Linear is connected again.')
				}
				if (url.pathname === '/linear/settings') {
					if (!mayChange) return back('error', notAllowed)
					const on = form.get('topLevelToBoard') === 'on'
					if (on !== bridge.topLevelToBoard) bridge.setTopLevelToBoard(on, person)
					return back('notice', 'Saved.')
				}
				if (url.pathname === '/linear/retry') {
					if (!mayChange) return back('error', notAllowed)
					bridge.store.retryFailed()
					bridge.store.retryNow()
					bridge.kick()
					return back('notice', 'Retrying now.')
				}
			}
			send(404, 'Not found', 'text/plain')
		} catch (e) {
			bridge.store.log('error', `Settings page: ${e.message}`)
			send(500, 'Internal error. See the bridge log.', 'text/plain')
		}
	})
	server.listen(port, '127.0.0.1')
	return server
}

const readBody = (req) =>
	new Promise((resolve, reject) => {
		let s = ''
		req.setEncoding('utf8')
		req.on('data', (d) => {
			s += d
			if (s.length > 256 * 1024) {
				req.destroy()
				reject(new Error('request body too large'))
			}
		})
		req.on('end', () => resolve(s))
		req.on('error', reject)
	})

const direction = (r) => (r.direction === 'to_linear' ? 'Board to Linear' : 'Linear to board')
const utc = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—')
const scopes = (scope) => {
	const list = String(scope ?? '').split(/[ ,]+/).filter(Boolean)
	return list.length ? list.map((x) => `<code>${esc(x)}</code>`).join(' ') : '—'
}
const hasWrite = (scope) => String(scope ?? '').split(/[ ,]+/).some((x) => x === 'write' || x === 'admin')

function page(st, person, { oauth, notice, error, agents = [], mcpUrl = '' }) {
	const a = st.account
	const mayChange = canChange(person, a)
	// Board names, comment text, people and the log can reveal invite-only boards: only the people
	// who manage the connection see them.
	const manager = mayChange && Boolean(a)
	const keys = (a?.teams ?? []).map((t) => t.key)
	const linked = st.boards.filter((b) => b.issue_id)
	const broken = st.boards.filter((b) => b.link_error)
	const count = (status) => st.counts.filter((c) => c.status === status).reduce((n, c) => n + c.n, 0)
	const h = st.health
	const email = person.id?.includes('@') ? person.id.slice(person.id.indexOf(':') + 1).toLowerCase() : null
	const mine = email ? st.grants.find((g) => g.email === email) : null
	const role = person.adminsExist ? (person.admin ? 'server admin' : 'member') : mayChange && a ? 'connected Linear' : 'member'

	const connectSection = !mayChange
		? `<p>Not connected. ${person.adminsExist ? 'A server admin' : 'Any signed-in user'} can connect it.</p>`
		: oauth
			? `<p>Not connected.</p>
				<p><a class="button" href="/linear/connect">Connect Linear</a></p>
				<p class="muted">Installs this server’s Linear app in the workspace with scopes <code>read</code> <code>comments:create</code> <code>issues:create</code>.</p>`
			: `<p>Not connected.</p>
				<form method="post" action="/linear/connect-key">
					<ol>
						<li>In Linear, create a personal API key: <a href="https://linear.app/settings/account/security" target="_blank" rel="noopener">Settings → Security &amp; access</a> → Personal API keys → New API key.</li>
						<li>Enter it here: <span class="row"><input name="apiKey" type="password" placeholder="lin_api_…" autocomplete="off" required aria-label="Linear API key"><button>Connect</button></span></li>
					</ol>
					<p class="muted">Everything is posted to Linear as the key’s owner. The key is stored on this server.</p>
				</form>`

	// What this person has granted. Their tokens are used only while connected as the app.
	const youSection = !email
		? ''
		: `<section>
			<h2>Your Linear authorization</h2>
			<dl>
				<dt>Scopes</dt><dd>${mine ? scopes(mine.scope) : 'None stored'}</dd>
				${mine ? `<dt>Granted</dt><dd>${utc(mine.updated_at)}</dd>` : ''}
				<dt>Your board comments</dt><dd>${a?.kind !== 'app' ? 'Posted as the API key’s owner' : mine ? 'Posted from your Linear account' : 'Posted by the app as “<i>name</i> (via <i>app</i>)”'}</dd>
				<dt>Your board reactions</dt><dd>${a?.kind === 'app' && mine && hasWrite(mine.scope) ? 'Added to Linear from your account' : 'Not sent to Linear'}</dd>
			</dl>
			${mine && !hasWrite(mine.scope) && a?.kind === 'app' ? '<p class="muted">Sign out and sign in again to grant <code>write</code>, which Linear requires for reactions.</p>' : ''}
			${!mine && a?.kind === 'app' ? '<p class="muted">Sign out and sign in again to grant access.</p>' : ''}
			${mine ? `<form method="post" action="/linear/revoke" onsubmit="return confirm('Delete your stored Linear tokens? Your comments are then posted by the app, and your reactions are not sent.')"><button class="secondary">Delete my tokens</button></form>
			<p class="muted">Stored on this server only. Revoking the app in Linear (Settings → Security &amp; access → Authorized applications) also ends it.</p>` : ''}
		</section>`

	const agentsSection = `<section>
			<h2>Agents (MCP)</h2>
			<p>A coding agent connected here can list and read the boards you can open, export them as images, create boards and comment, as you. It can’t edit shapes. The tldraw office app doesn’t need to be running.</p>
			<p>Connect Claude Code:</p>
			<p><code>claude mcp add --transport http tldraw-office ${esc(mcpUrl)}</code></p>
			<p class="muted">Other agents: add <code>${esc(mcpUrl)}</code> as a remote MCP server (HTTP). On first use your browser opens to approve it.</p>
			${
				agents.length
					? `<table><thead><tr><th>Connected agent</th><th>Since</th><th></th></tr></thead><tbody>${agents
							.map(
								(g) =>
									`<tr><td>${esc(g.clientName ?? 'Unnamed app')}${/^https:/.test(g.clientId) ? ` <span class="muted">${esc(new URL(g.clientId).host)}</span>` : ''}</td><td>${utc(g.since)}</td><td><form method="post" action="/linear/agents/disconnect" class="inline"><input type="hidden" name="grantId" value="${esc(g.grantId)}"><button class="secondary">Disconnect</button></form></td></tr>`
							)
							.join('')}</tbody></table>`
					: '<p class="muted">You have no agents connected.</p>'
			}
		</section>`

	const connection = !a
		? `<section><h2>Workspace connection</h2>${connectSection}</section>`
		: `<section>
			<h2>Workspace connection</h2>
			<dl>
				<dt>Workspace</dt><dd>${esc(a.viewer.organization.name)}</dd>
				<dt>Credential</dt><dd>${a.kind === 'app' ? 'Linear app' : `API key of ${esc(a.viewer.name)}`}</dd>
				${a.kind === 'app' ? `<dt>Scopes</dt><dd>${scopes(st.appScope ?? APP_SCOPES)}</dd>` : ''}
				<dt>Connected by</dt><dd>${esc(a.connectedBy?.name ?? 'unknown')}${a.connectedAt ? `, ${utc(a.connectedAt)}` : ''}</dd>
				<dt>Webhook</dt><dd>${st.webhook ? `Last delivery ${relative(st.lastWebhook)}` : 'Not configured; Linear is polled'}</dd>
			</dl>
			${mayChange ? `<form method="post" action="/linear/disconnect" onsubmit="return confirm('Disconnect Linear? Nothing is synced until it is connected again.')"><button class="secondary">Disconnect</button></form>` : ''}
		</section>
		<section>
			<h2>Status</h2>
			<dl>
				<dt>Health</dt><dd>${h.ok ? 'OK' : `<strong class="bad">Failing</strong><ul>${h.problems.map((p) => `<li>${esc(p.message)}</li>`).join('')}</ul>`}</dd>
				<dt>Last board → Linear</dt><dd>${relative(h.lastToLinear)}</dd>
				<dt>Last Linear → board</dt><dd>${relative(h.lastToBoard)}</dd>
				<dt>Last Linear poll</dt><dd>${relative(h.lastLinearCheck)}</dd>
				${manager ? `<dt>Comments</dt><dd>${count('done')} synced, ${count('pending')} waiting, ${count('failed')} failed</dd>
				<dt>Reactions</dt><dd>${st.reactions} synced</dd>` : ''}
			</dl>
		</section>`

	const rules = a
		? `<section>
			<h2>Sync rules</h2>
			<dl>
				<dt>Linking</dt><dd>A board links to an issue whose description, comments or links contain the board’s URL, added by someone who can open the board; the most recent one wins. An issue identifier in the board name (${keys.map((k) => `<code>${esc(k)}</code>`).join(' ') || 'no teams'}) overrides that.</dd>
				<dt>Threads</dt><dd>Unresolved board threads are copied to the linked issue, including those from before linking (without notifying @mentions). Replies sync both ways. A thread stays on its first issue.</dd>
				<dt>Linear comments</dt><dd>${st.topLevelToBoard ? 'Top-level comments on a linked issue become board threads.' : 'Top-level comments stay in Linear.'}</dd>
				<dt>Reactions</dt><dd>On synced comments, both ways. Board → Linear only for people whose authorization includes <code>write</code>.</dd>
			</dl>
		</section>`
		: ''

	const people = `<section>
			<h2>People</h2>
			${
				st.grants.length
					? `<table><thead><tr><th>Name</th><th>Email</th><th>Scopes</th><th>Granted</th></tr></thead><tbody>${st.grants
							.map((g) => `<tr><td>${esc(g.name ?? '')}</td><td>${esc(g.email)}</td><td>${scopes(g.scope)}</td><td>${utc(g.updated_at)}</td></tr>`)
							.join('')}</tbody></table>`
					: '<p>None.</p>'
			}
			<p class="muted">Linear tokens stored from signing in. Without them, a person’s comments are posted by the app and their reactions aren’t sent.</p>
		</section>`

	const managerSections = !manager
		? a
			? `<section><p class="muted">Linked boards, people, the queue and the activity log are visible to ${person.adminsExist ? 'server admins' : esc(a.connectedBy?.name ?? 'the person who connected Linear')}.</p></section>`
			: ''
		: `<section>
			<h2>Linked boards</h2>
			${
				linked.length
					? `<table><thead><tr><th>Board</th><th>Issue</th><th>Linked by</th><th>Threads</th><th>Connection</th></tr></thead><tbody>${linked
							.map(
								(b) => `<tr>
									<td><a href="${esc(st.origin)}/f/${esc(b.board_id)}">${esc(b.name)}</a></td>
									<td><a href="${esc(b.issue_url)}" target="_blank" rel="noopener">${esc(b.issue_key)}</a> ${esc(b.issue_title)}</td>
									<td>${b.link_source === 'name' ? 'board name' : 'pasted link'}</td>
									<td>${b.threads}</td>
									<td>${b.live ? 'open' : '<span class="bad">not connected</span>'}</td>
								</tr>`
							)
							.join('')}</tbody></table>`
					: '<p>None.</p>'
			}
			${broken.length ? `<h3>Not linked</h3><ul>${broken.map((b) => `<li><a href="${esc(st.origin)}/f/${esc(b.board_id)}">${esc(b.name)}</a>: ${esc(b.link_error)}</li>`).join('')}</ul>` : ''}
		</section>
		${people}
		${
			st.failed.length
				? `<section>
					<h2>Failed</h2>
					<p>Retried for 24 hours without success. Resolve the cause, then retry.</p>
					<table><thead><tr><th>Direction</th><th>Comment</th><th>Last error</th></tr></thead><tbody>${st.failed.map((r) => `<tr><td>${direction(r)}</td><td>${esc(r.preview)}</td><td>${esc(r.error)}</td></tr>`).join('')}</tbody></table>
					<form method="post" action="/linear/retry"><button>Retry failed and waiting comments</button></form>
				</section>`
				: ''
		}
		${
			st.waiting.length
				? `<section>
					<h2>Waiting</h2>
					<p>Retried with increasing delays, at most 10 minutes apart; moved to Failed after 24 hours.</p>
					<table><thead><tr><th>Direction</th><th>Comment</th><th>Waiting</th><th>Reason</th></tr></thead><tbody>${st.waiting.map((r) => `<tr><td>${direction(r)}</td><td>${esc(r.preview)}</td><td>${relative(r.queued_at).replace(' ago', '')}</td><td>${esc(r.error ?? '')}</td></tr>`).join('')}</tbody></table>
					${st.failed.length ? '' : '<form method="post" action="/linear/retry"><button>Retry now</button></form>'}
				</section>`
				: ''
		}
		<section>
			<h2>Settings</h2>
			<form method="post" action="/linear/settings">
				<p><label><input type="checkbox" name="topLevelToBoard"${st.topLevelToBoard ? ' checked' : ''}> Copy new top-level comments on a linked issue to the board</label></p>
				<p class="muted">Each becomes a thread pinned above-left of the board’s content, on the most recently used board if several are linked to the issue.</p>
				<p><button>Save</button></p>
			</form>
		</section>
		<section>
			<h2>Activity</h2>
			${st.events.length ? `<table class="log"><tbody>${st.events.map((e) => `<tr class="${esc(e.level)}"><td class="when">${new Date(e.at).toISOString().slice(0, 19).replace('T', ' ')} UTC</td><td>${esc(e.message)}</td></tr>`).join('')}</tbody></table>` : '<p>None.</p>'}
		</section>`

	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Linear sync · tldraw office</title>
<style>
:root { color-scheme: light dark; --text:#1d1d1f; --muted:#6b6b73; --bg:#fff; --line:#e3e3e8; --accent:#3d4bc7; --bad:#b42318; }
@media (prefers-color-scheme: dark) { :root { --text:#ececef; --muted:#9a9aa3; --bg:#161618; --line:#2e2e33; --accent:#9aa2ff; --bad:#ff6b5e; } }
* { box-sizing:border-box } body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,sans-serif }
main { max-width:820px; margin:0 auto; padding:24px 16px 48px }
header { display:flex; justify-content:space-between; align-items:baseline; border-bottom:1px solid var(--line); padding-bottom:12px }
h1 { font-size:20px; margin:0 } h2 { font-size:16px; margin:0 0 8px } h3 { font-size:14px; margin:16px 0 4px }
section { padding:20px 0; border-bottom:1px solid var(--line) } section:last-child { border-bottom:0 }
a { color:var(--accent) } .muted { color:var(--muted); font-size:13px } .bad { color:var(--bad) }
code { font:13px ui-monospace,SFMono-Regular,Menlo,monospace } ul, ol { padding-left:20px; margin:6px 0 }
dl { display:grid; grid-template-columns:max-content 1fr; gap:4px 16px; margin:0 0 12px } dt { color:var(--muted) } dd { margin:0 } dd ul { margin:2px 0 }
table { width:100%; border-collapse:collapse; font-size:14px; margin:8px 0 } th { text-align:left; font-weight:500; color:var(--muted) }
th, td { padding:6px 8px 6px 0; border-bottom:1px solid var(--line); vertical-align:top } .log .when { white-space:nowrap; color:var(--muted); width:1% }
.log .error td:last-child { color:var(--bad) }
.row { display:inline-flex; gap:8px; width:100%; max-width:480px; vertical-align:middle } input { flex:1; min-width:0; padding:6px 8px; font:inherit; color:inherit; background:transparent; border:1px solid var(--line); border-radius:4px }
button, a.button { display:inline-block; padding:6px 12px; font:inherit; border-radius:4px; border:1px solid var(--accent); background:var(--accent); color:var(--bg); cursor:pointer; text-decoration:none }
button.secondary { background:transparent; color:var(--text); border-color:var(--line) }
nav { font-size:14px; color:var(--muted) } form.inline { display:inline } button.link { padding:0; border:0; background:none; color:var(--accent); text-decoration:underline; font-size:inherit }
.message { padding:10px 12px; margin-top:16px; border:1px solid var(--line); border-radius:4px } .message.error { border-color:var(--bad); color:var(--bad) }
@media (max-width:600px) { table { display:block; overflow-x:auto } }
</style></head>
<body><main>
<header><h1>Linear sync</h1><nav>${esc(person.name)}${email && email !== person.name ? ` (${esc(email)})` : ''}, ${role} · <form method="post" action="/auth/sign-out" class="inline"><button class="link">Sign out</button></form> · <a href="/">Files</a></nav></header>
${notice ? `<p class="message" role="status">${esc(notice)}</p>` : ''}
${error ? `<p class="message error" role="alert">${esc(error)}</p>` : ''}
${connection}
${youSection}
${agentsSection}
${managerSections}
${rules}
</main></body></html>`
}
