// The sign-in server for MCP clients (Claude Code, Cursor, ...): OAuth 2.1 as the MCP spec asks,
// provided by oidc-provider. People approve a client while signed in to tldraw office (Sign in with
// Linear in production), so no second account exists. Tokens are bound to `<origin>/mcp` and name
// the person (their tldraw sign-in id), whom the bridge then acts as.
//
// Clients identify themselves by a Client ID Metadata Document (the spec's preferred way) or, for
// older clients, Dynamic Client Registration. Either way the person sees a consent page first, and
// codes are only sent back to the person's own machine (loopback or an app's private URL scheme) or
// to the exact web addresses listed in MCP_REDIRECT_URIS.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server'
import Provider, { errors } from 'oidc-provider'

export const SCOPE = 'boards'
const DAY = 24 * 3600

const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** URL schemes a browser opens itself, never an app on the person's machine. */
const BROWSER_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:', 'view-source:', 'vbscript:', 'filesystem:', 'chrome:', 'edge:', 'mailto:', 'tel:', 'sms:'])

/** Where an authorization code may be sent: the person's machine, an app's own URL scheme, or a listed web address. */
export function redirectAllowed(uri, uris) {
	const u = URL.parse(String(uri))
	if (!u) return false
	if (u.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
	// Exactly a listed address: any other page on the same site could leak the code.
	if (u.protocol === 'https:') return uris.some((x) => URL.parse(x)?.href === u.href)
	// An app's own URL scheme (RFC 8252 private-use, e.g. cursor:// or com.example.app://) opens that
	// app on the person's machine. Schemes a browser handles itself could leak the code elsewhere.
	return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !BROWSER_SCHEMES.has(u.protocol)
}

const PRIVATE = new BlockList()
/** @type {[string, number][]} */
const V4 = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]
/** @type {[string, number][]} */
const V6 = [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]
for (const [net, bits] of V4) PRIVATE.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of V6) PRIVATE.addSubnet(net, bits, 'ipv6')
// BlockList also matches IPv4-mapped IPv6 addresses (::ffff:127.0.0.1) against the IPv4 ranges.
const isPublicAddress = (address) => !PRIVATE.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')

/** oidc-provider storage in the bridge database (table `oauth`). */
export function sqliteAdapter(db, now) {
	const q = (sql) => db.prepare(sql)
	let lastSweep = 0
	return (model) => ({
		async upsert(id, payload, expiresIn) {
			const t = now()
			if (t - lastSweep > 3600_000) {
				lastSweep = t
				q('DELETE FROM oauth WHERE expires_at IS NOT NULL AND expires_at < ?').run(t)
			}
			q(`INSERT INTO oauth (model, id, payload, grant_id, uid, user_code, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
				ON CONFLICT (model, id) DO UPDATE SET payload = excluded.payload, grant_id = excluded.grant_id, uid = excluded.uid,
				user_code = excluded.user_code, expires_at = excluded.expires_at`).run(
				model, id, JSON.stringify(payload), payload.grantId ?? null, payload.uid ?? null, payload.userCode ?? null,
				typeof expiresIn === 'number' ? t + expiresIn * 1000 : null
			)
		},
		async find(id) {
			return read(q('SELECT * FROM oauth WHERE model = ? AND id = ?').get(model, id))
		},
		async findByUid(uid) {
			return read(q('SELECT * FROM oauth WHERE model = ? AND uid = ?').get(model, uid))
		},
		async findByUserCode(userCode) {
			return read(q('SELECT * FROM oauth WHERE model = ? AND user_code = ?').get(model, userCode))
		},
		async consume(id) {
			// Atomic: a code or refresh token can be used once, even by two requests at the same moment.
			const r = q('UPDATE oauth SET consumed_at = ? WHERE model = ? AND id = ? AND consumed_at IS NULL').run(Math.floor(now() / 1000), model, id)
			if (!r.changes) throw new Error('already consumed')
		},
		async destroy(id) {
			q('DELETE FROM oauth WHERE model = ? AND id = ?').run(model, id)
		},
		async revokeByGrantId(grantId) {
			q('DELETE FROM oauth WHERE grant_id = ?').run(grantId)
		},
	})
	function read(row) {
		if (!row || (row.expires_at != null && row.expires_at < now())) return undefined
		const payload = JSON.parse(String(row.payload))
		return row.consumed_at != null ? { ...payload, consumed: row.consumed_at } : payload
	}
}

/** Signing keys, made once and kept in the bridge database. */
function keysOf(store) {
	let keys = store.getJson('mcp_oauth_keys')
	if (!keys) {
		const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
		keys = { cookies: [randomBytes(32).toString('base64url')], jwks: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig', kid: randomBytes(8).toString('hex') }] }
		store.setJson('mcp_oauth_keys', keys)
	}
	return keys
}

const page = (title, body, status = 200) => ({
	status,
	html: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:0 16px}
h1{font-size:18px}button{font:inherit;padding:6px 14px;margin-right:8px}code{font:13px ui-monospace,Menlo,monospace}.muted{opacity:.7}</style>
<h1>${esc(title)}</h1>${body}</html>`,
})

/**
 * @param {{ store: any, issuer: string, redirectUris?: string[], now?: () => number }} options
 *   issuer: tldraw office's public origin. The MCP endpoint is `<issuer>/mcp`.
 */
export function createAuthServer({ store, issuer, redirectUris = [], now = Date.now }) {
	const mcpUrl = `${issuer}/mcp`
	const keys = keysOf(store)
	const adapter = sqliteAdapter(store.db, now)
	const grants = adapter('Grant')

	const provider = new Provider(issuer, {
		adapter,
		clients: [],
		// Clients register with the scopes the MCP endpoint lists (and offline_access for refresh tokens).
		scopes: ['openid', 'offline_access', SCOPE],
		findAccount: async (_ctx, sub) => ({ accountId: sub, claims: async () => ({ sub }) }),
		cookies: { keys: keys.cookies },
		jwks: { keys: keys.jwks },
		routes: {
			authorization: '/oauth/authorize',
			token: '/oauth/token',
			registration: '/oauth/register',
			revocation: '/oauth/revoke',
			jwks: '/oauth/jwks',
			end_session: '/oauth/session/end',
			userinfo: '/oauth/me',
			introspection: '/oauth/introspect',
		},
		interactions: { url: async (_ctx, interaction) => `/oauth/interaction/${interaction.uid}` },
		features: {
			devInteractions: { enabled: false },
			pushedAuthorizationRequests: { enabled: false },
			userinfo: { enabled: false },
			revocation: { enabled: true },
			registration: { enabled: true, issueRegistrationAccessToken: false },
			clientIdMetadataDocument: {
				enabled: true,
				ack: 'draft-03',
				// Only fetch documents from public addresses (https is already required).
				async allowFetch(_ctx, clientId) {
					const host = new URL(clientId).hostname.replace(/^\[|\]$/g, '')
					const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => [])
					return addresses.length > 0 && addresses.every((a) => isPublicAddress(a.address))
				},
			},
			resourceIndicators: {
				enabled: true,
				defaultResource: async () => mcpUrl,
				useGrantedResource: async () => true,
				async getResourceServerInfo(_ctx, indicator) {
					if (indicator.replace(/\/$/, '') !== mcpUrl) throw new errors.InvalidTarget()
					return { scope: SCOPE, accessTokenFormat: 'opaque', accessTokenTTL: 3600 }
				},
			},
		},
		responseTypes: ['code'],
		clientDefaults: { grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
		pkce: { required: () => true },
		issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed('refresh_token'),
		// Refresh tokens outlive the short sign-in session here; they end when unused for 30 days or disconnected.
		expiresWithSession: async () => false,
		ttl: { AuthorizationCode: 60, Interaction: 600, Session: 600, Grant: 365 * DAY, RefreshToken: 30 * DAY },
		async renderError(ctx, out) {
			const p = page('Connecting the agent failed', `<p>${esc(out.error_description ?? out.error)}</p><p class="muted">Start the connection again from your agent.</p>`, ctx.status)
			ctx.type = 'html'
			ctx.body = p.html
		},
	})
	provider.proxy = true // behind tldraw office's sign-in module, which forwards the public host and scheme

	const callback = provider.callback()

	/** For requireBearerAuth: the token's person and client, or an invalid_token error. */
	async function verifyAccessToken(token) {
		const at = await provider.AccessToken.find(token).catch(() => undefined)
		if (!at || !at.accountId) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token')
		const client = await provider.Client.find(at.clientId).catch(() => undefined)
		const aud = [at.aud ?? []].flat()[0]
		return {
			token,
			clientId: at.clientId,
			scopes: String(at.scope ?? '').split(' ').filter(Boolean),
			expiresAt: at.exp,
			resource: aud ? new URL(aud) : undefined,
			extra: { personId: at.accountId, clientName: client?.clientName ?? null },
		}
	}

	/**
	 * The consent step, at /oauth/interaction/<uid>, for a person signed in to tldraw office.
	 * Returns a page to show, or null when it already answered (a redirect back to the client).
	 * @param {{ id: string, name: string }} person
	 */
	async function interaction(req, res, person, form) {
		let details
		try {
			details = await provider.interactionDetails(req, res)
		} catch {
			return page('This sign-in link expired', '<p>Start the connection again from your agent.</p>', 400)
		}
		const { prompt, params, session } = details
		if (prompt.name === 'login') {
			// Signed in to tldraw office already: that's the login. Consent comes next.
			await provider.interactionFinished(req, res, { login: { accountId: person.id, remember: false } }, { mergeWithLastSubmission: false })
			return null
		}
		const deny = async (description) => {
			await provider.interactionFinished(req, res, { error: 'access_denied', error_description: description }, { mergeWithLastSubmission: false })
			return null
		}
		if (prompt.name !== 'consent') return deny('unsupported step')
		// Someone else signed in to tldraw office in this browser since the login step.
		if (session?.accountId !== person.id) return deny('the signed-in person changed; start again')

		const client = await provider.Client.find(String(params.client_id))
		const redirect = String(params.redirect_uri ?? '')
		const clientName = client?.clientName || 'An unnamed app'
		const where = URL.parse(redirect)
		if (!redirectAllowed(redirect, redirectUris)) {
			if (form) return deny('this server does not send sign-ins to that address')
			return page(
				'This app can’t be connected',
				`<p>${esc(clientName)} asked to receive your sign-in at <code>${esc(redirect)}</code>. This server only sends sign-ins back to your own computer${redirectUris.length ? ` or to ${redirectUris.map((h) => `<code>${esc(h)}</code>`).join(', ')}` : ''}.</p>
				<form method="post"><button name="decision" value="deny">Close</button></form>`,
				400
			)
		}

		if (form) {
			if (form.get('decision') !== 'approve') return deny('the person declined')
			const grant = details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({ accountId: person.id, clientId: client.clientId })
			const d = prompt.details
			if (Array.isArray(d.missingOIDCScope)) grant.addOIDCScope(d.missingOIDCScope.join(' '))
			if (Array.isArray(d.missingOIDCClaims)) grant.addOIDCClaims(d.missingOIDCClaims)
			for (const [indicator, scopes] of Object.entries(d.missingResourceScopes ?? {})) grant.addResourceScope(indicator, /** @type {string[]} */ (scopes).join(' '))
			const grantId = await grant.save()
			await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true })
			return null
		}

		const fromUrl = /^https:\/\//.test(client.clientId) ? `<p class="muted">App identity: <code>${esc(client.clientId)}</code></p>` : ''
		return page(
			`Connect ${clientName} to tldraw office?`,
			`<p>${esc(clientName)} will act as you (${esc(person.name)}) on this server. It can:</p>
			<ul><li>list the boards you can open</li><li>read their shapes and comments, and export images</li><li>create boards, owned by you</li><li>post comments where you can comment, marked as your agent’s</li></ul>
			<p>It can’t edit or delete shapes, or change who has access.</p>
			${fromUrl}
			<p class="muted">After you approve, your browser returns to <code>${esc(where?.origin === 'null' ? where?.protocol : where?.origin)}</code>. You can disconnect it at any time under Agents on <a href="/linear">/linear</a>.</p>
			<form method="post"><button name="decision" value="approve">Approve</button><button name="decision" value="deny">Cancel</button></form>`
		)
	}

	/** A person's connected agents. */
	async function agentsOf(personId) {
		const rows = store.db.prepare("SELECT id, payload FROM oauth WHERE model = 'Grant' AND (expires_at IS NULL OR expires_at > ?)").all(now())
		const out = []
		for (const r of rows) {
			const g = JSON.parse(String(r.payload))
			if (g.accountId !== personId) continue
			const client = await provider.Client.find(g.clientId).catch(() => undefined)
			out.push({ grantId: String(r.id), clientId: g.clientId, clientName: client?.clientName ?? null, since: g.iat * 1000 })
		}
		return out.sort((a, b) => b.since - a.since)
	}

	/** Disconnect one of the person's agents: its grant and every token from it. */
	async function disconnect(personId, grantId) {
		const g = await grants.find(grantId)
		if (!g || g.accountId !== personId) return false
		await grants.revokeByGrantId(grantId)
		await grants.destroy(grantId)
		return true
	}

	return { provider, callback, verifyAccessToken, interaction, agentsOf, disconnect, mcpUrl }
}
