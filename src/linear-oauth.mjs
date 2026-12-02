// Linear OAuth 2.0 (authorization code + PKCE), per https://linear.app/developers/oauth-2-0-authentication.
// Used twice: signing people in to tldraw office (actor=user; scope read, or read,write when the bridge keeps their tokens), and connecting the
// bridge (actor=app, so comments appear as "<name> (via <app>)").
import { createHash, randomBytes } from 'node:crypto'

const AUTHORIZE_URL = 'https://linear.app/oauth/authorize'
const TOKEN_URL = 'https://api.linear.app/oauth/token'

/** Reads LINEAR_CLIENT_ID / LINEAR_CLIENT_SECRET (and test overrides). Null if not configured. */
export function oauthConfig(env = process.env) {
	if (!env.LINEAR_CLIENT_ID || !env.LINEAR_CLIENT_SECRET) return null
	return {
		clientId: env.LINEAR_CLIENT_ID,
		clientSecret: env.LINEAR_CLIENT_SECRET,
		authorizeUrl: env.LINEAR_AUTHORIZE_URL ?? AUTHORIZE_URL,
		tokenUrl: env.LINEAR_TOKEN_URL ?? TOKEN_URL,
	}
}

/** A PKCE verifier and its S256 challenge. */
export function pkce() {
	const verifier = randomBytes(32).toString('base64url')
	const challenge = createHash('sha256').update(verifier).digest('base64url')
	return { verifier, challenge }
}

/**
 * Pending authorizations, keyed by `state`. In memory: a restart in the middle of signing in
 * means signing in again.
 */
export class PendingAuth {
	constructor(ttlMs = 10 * 60_000, max = 1000) {
		this.ttlMs = ttlMs
		this.max = max
		this.map = new Map()
	}
	/** @returns {{ state: string, verifier: string, challenge: string }} */
	start(data) {
		const now = Date.now()
		// Bounded: anyone can start a sign-in. Oldest entries go first (Map keeps insertion order).
		for (const [k, v] of this.map) {
			if (v.expires >= now && this.map.size < this.max) break
			this.map.delete(k)
		}
		const state = randomBytes(24).toString('base64url')
		const { verifier, challenge } = pkce()
		this.map.set(state, { ...data, verifier, expires: now + this.ttlMs })
		return { state, verifier, challenge }
	}
	/** The data stored for `state`, once; null if unknown or expired. */
	take(state) {
		const v = state ? this.map.get(state) : undefined
		if (!v) return null
		this.map.delete(state)
		return v.expires >= Date.now() ? v : null
	}
}

export function authorizeUrl(config, { redirectUri, scope, state, challenge, actor = 'user' }) {
	const url = new URL(config.authorizeUrl)
	url.search = new URLSearchParams({
		client_id: config.clientId,
		redirect_uri: redirectUri,
		response_type: 'code',
		scope,
		state,
		actor,
		code_challenge: challenge,
		code_challenge_method: 'S256',
		...(actor === 'app' && { prompt: 'consent' }),
	}).toString()
	return url.toString()
}

/** @typedef {{ accessToken: string, refreshToken: string | null, expiresAt: number, scope: string }} Tokens */

/** A token request Linear refused (bad, expired or revoked grant): reconnecting is required. */
export class OAuthError extends Error {
	constructor(message, status) {
		super(message)
		this.status = status
	}
}

async function tokenRequest(config, params) {
	let res
	try {
		res = await fetch(config.tokenUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
			signal: AbortSignal.timeout(20_000),
		})
	} catch (e) {
		throw new Error(`Linear token request failed: ${e.message}`)
	}
	const json = await res.json().catch(() => ({}))
	if (!res.ok || !json.access_token) {
		const message = `Linear token request failed: ${json.error_description ?? json.error ?? `HTTP ${res.status}`}`
		throw res.status === 400 || res.status === 401 ? new OAuthError(message, 401) : new Error(message)
	}
	return /** @type {Tokens} */ ({
		accessToken: json.access_token,
		refreshToken: json.refresh_token ?? params.refresh_token ?? null,
		expiresAt: Date.now() + (Number(json.expires_in) || 86_400) * 1000,
		scope: Array.isArray(json.scope) ? json.scope.join(' ') : String(json.scope ?? ''),
	})
}

export const exchangeCode = (config, { code, redirectUri, verifier }) =>
	tokenRequest(config, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })

export const refreshTokens = (config, refreshToken) => tokenRequest(config, { grant_type: 'refresh_token', refresh_token: refreshToken })
