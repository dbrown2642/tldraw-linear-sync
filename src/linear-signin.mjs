// Sign in to tldraw office with Linear (OAuth, actor=user). Only members of one Linear workspace
// (LINEAR_WORKSPACE) are admitted. With `onTokens`, sign-in also asks permission to act as the
// person (post their comments, add and remove their reactions) and hands their tokens to
// `onTokens`; the bridge keeps them, this process doesn't. People are identified as provider
// "linear" + their email, so switching to another sign-in method later makes everyone a new person
// in tldraw office.
//
// Used by deploy/auth.mjs:
//   const signin = linearSignIn({ onTokens: (person, tokens) => …, deviceReportPath: '/linear/device' })
//   export default { signInPath: signin.signInPath, middleware: (ctx) => signin.middleware(ctx), ... }
import { PendingAuth, authorizeUrl, exchangeCode, oauthConfig } from './linear-oauth.mjs'

const CALLBACK = '/login/callback'
const STATE_COOKIE = 'linear_signin_state'

/** A same-site path only: no scheme, no host, no //, no backslashes or control characters. */
export const safeReturnTo = (value) => (typeof value === 'string' && /^\/(?![/\\])[\x21-\x7e]*$/.test(value) ? value : '/')
const cookie = (request, name) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(request.headers.get('cookie') ?? '')?.[1] ?? null

const page = (title, text, status) =>
	new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px}</style>
<h1 style="font-size:18px">${title}</h1><p>${text}</p><p><a href="/login">Sign in again</a></p></html>`,
		{ status, headers: { 'content-type': 'text/html; charset=utf-8' } }
	)

/**
 * tldraw office keeps each browser's id and display name in localStorage (`tldraw:userPreferences`,
 * `editor.id` and `editor.name`); a missing name defaults to empty, which others see as anonymous.
 * After sign-in, this page sets the name to the person's Linear username, then (with `deviceReportPath`)
 * tells the bridge which browser id belongs to them, and continues to `target`.
 * @param {Response} signedIn the server's sign-in response (sets the session cookie, redirects)
 * @param {string} name
 * @param {string | null} deviceReportPath
 */
export function afterSignIn(signedIn, name, deviceReportPath) {
	const target = signedIn.headers.get('location')
	if (!target || signedIn.status < 300 || signedIn.status >= 400) return signedIn
	const js = (v) => JSON.stringify(v).replace(/</g, '\\u003c')
	const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
	for (const c of signedIn.headers.getSetCookie()) headers.append('set-cookie', c)
	const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signing in</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px}</style>
<p><a href="${target.replace(/"/g, '&quot;')}">Continue</a></p>
<script>
(async () => {
	try {
		const key = 'tldraw:userPreferences'
		let prefs = null
		try { prefs = JSON.parse(localStorage.getItem(key) ?? 'null') } catch {}
		if (!prefs || typeof prefs !== 'object') prefs = {}
		const editor = prefs.editor && typeof prefs.editor === 'object' ? prefs.editor : {}
		if (typeof editor.id !== 'string' || !editor.id) {
			const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
			editor.id = Array.from(crypto.getRandomValues(new Uint8Array(21)), (b) => a[b & 63]).join('')
		}
		editor.name = ${js(name)}
		prefs.editor = editor
		localStorage.setItem(key, JSON.stringify(prefs))
		const report = ${js(deviceReportPath)}
		if (report) await fetch(report, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: editor.id }), signal: AbortSignal.timeout(3000) })
	} catch {}
	location.replace(${js(target)})
})()
</script></html>`
	return new Response(html, { status: 200, headers })
}

/**
 * @param {{ workspace?: string, apiUrl?: string, env?: NodeJS.ProcessEnv, deviceReportPath?: string | null,
 *   onTokens?: (person: { email: string, name: string }, tokens: import('./linear-oauth.mjs').Tokens) => Promise<void> }} options
 *   workspace: the Linear workspace URL key (linear.app/<key>) whose members may sign in.
 *   deviceReportPath: where the page after sign-in POSTs the browser's tldraw id (see afterSignIn).
 */
export function linearSignIn({ workspace = process.env.LINEAR_WORKSPACE, apiUrl = process.env.LINEAR_API_URL ?? 'https://api.linear.app/graphql', env = process.env, onTokens, deviceReportPath = null } = {}) {
	const config = oauthConfig(env)
	if (!config) throw new Error('Sign in with Linear needs LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET.')
	if (!workspace) throw new Error('Sign in with Linear needs LINEAR_WORKSPACE (the workspace URL key, as in linear.app/<key>).')
	const pending = new PendingAuth()
	// `write`: to add and remove the person's reactions (Linear has no narrower scope for that).
	const scope = onTokens ? 'read,write' : 'read'

	async function whoIs(accessToken) {
		const res = await fetch(apiUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
			body: JSON.stringify({ operationName: 'SignInViewer', query: 'query SignInViewer { viewer { name displayName email active guest } organization { urlKey } }' }),
			signal: AbortSignal.timeout(20_000),
		})
		const json = await res.json().catch(() => ({}))
		if (!res.ok || json.errors || !json.data?.viewer) throw new Error(json.errors?.[0]?.message ?? `HTTP ${res.status}`)
		return { ...json.data.viewer, workspace: json.data.organization.urlKey }
	}

	return {
		signInPath: '/login',
		/** Handles /login and its callback; null for every other request (without reading the body). */
		async middleware({ request, origin, signIn }) {
			const url = new URL(request.url)
			if (url.pathname === '/login' && request.method === 'GET') {
				const returnTo = safeReturnTo(url.searchParams.get('returnTo'))
				const { state, challenge } = pending.start({ returnTo })
				// The state is also set as a cookie, so a callback link started in someone else's browser
				// (login CSRF) is refused.
				const secure = origin.startsWith('https:') ? '; Secure' : ''
				return new Response(null, {
					status: 302,
					headers: {
						location: authorizeUrl(config, { redirectUri: origin + CALLBACK, scope, state, challenge, actor: 'user' }),
						'set-cookie': `${STATE_COOKIE}=${state}; Path=${CALLBACK}; Max-Age=600; HttpOnly; SameSite=Lax${secure}`,
					},
				})
			}
			if (url.pathname === CALLBACK && request.method === 'GET') {
				const state = url.searchParams.get('state')
				if (!state || cookie(request, STATE_COOKIE) !== state) return page('Sign-in failed', 'The sign-in was started in a different browser, or has expired.', 400)
				const started = pending.take(state)
				if (!started) return page('Sign-in expired', 'The sign-in request expired or was already used.', 400)
				if (url.searchParams.get('error')) return page('Sign-in cancelled', 'Linear did not authorize the sign-in.', 400)
				let person, tokens
				try {
					tokens = await exchangeCode(config, { code: url.searchParams.get('code') ?? '', redirectUri: origin + CALLBACK, verifier: started.verifier })
					person = await whoIs(tokens.accessToken)
				} catch (e) {
					console.error('[linear sign-in]', e)
					return page('Sign-in failed', 'Linear could not confirm your identity. Try again.', 502)
				}
				if (person.workspace !== workspace) return page('Not allowed', `Only members of the Linear workspace “${workspace}” can sign in.`, 403)
				if (!person.active) return page('Not allowed', 'This Linear account is deactivated.', 403)
				if (person.guest) return page('Not allowed', 'Linear guest accounts cannot sign in.', 403)
				if (!person.email) return page('Not allowed', 'This Linear account has no email address.', 403)
				// People appear under their Linear username (as on their Linear comments), not their full name.
				const name = person.displayName || person.name
				// Linear grants all or nothing; an answer without a scope list means what was asked.
				if (!tokens.scope) tokens.scope = scope
				if (onTokens && tokens.scope.split(/[ ,]/).some((s) => s === 'write' || s === 'comments:create')) {
					// Sign-in doesn't depend on this: without the tokens, the person's comments are posted by the app.
					await onTokens({ email: person.email.toLowerCase(), name }, tokens).catch((e) => console.error('[linear sign-in] passing tokens to the bridge failed:', e.message))
				}
				return afterSignIn(signIn({ provider: 'linear', userId: person.email.toLowerCase(), name }, started.returnTo), name, deviceReportPath)
			}
			return null
		},
	}
}
