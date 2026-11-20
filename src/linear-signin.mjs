// Sign in to tldraw office with Linear (OAuth, actor=user, scope read). Only members of one
// Linear workspace are admitted. People are identified as provider "linear" + their email, so
// switching to another sign-in method later makes everyone a new person in tldraw office.
//
// Used by deploy/auth.mjs:
//   const signin = linearSignIn({ workspace: 'acme' })
//   export default { signInPath: '/login', middleware: (ctx) => signin.middleware(ctx), ... }
import { PendingAuth, authorizeUrl, exchangeCode, oauthConfig } from './linear-oauth.mjs'

const CALLBACK = '/login/callback'

const page = (title, text, status) =>
	new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px}</style>
<h1 style="font-size:18px">${title}</h1><p>${text}</p><p><a href="/login">Sign in again</a></p></html>`,
		{ status, headers: { 'content-type': 'text/html; charset=utf-8' } }
	)

/**
 * @param {{ workspace?: string, apiUrl?: string, env?: NodeJS.ProcessEnv }} options
 *   workspace: the Linear workspace URL key (linear.app/<key>) whose members may sign in.
 */
export function linearSignIn({ workspace = process.env.LINEAR_WORKSPACE, apiUrl = process.env.LINEAR_API_URL ?? 'https://api.linear.app/graphql', env = process.env } = {}) {
	const config = oauthConfig(env)
	if (!config) throw new Error('Sign in with Linear needs LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET.')
	if (!workspace) throw new Error('Sign in with Linear needs LINEAR_WORKSPACE (the workspace URL key, as in linear.app/<key>).')
	const pending = new PendingAuth()

	async function whoIs(accessToken) {
		const res = await fetch(apiUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
			body: JSON.stringify({ operationName: 'SignInViewer', query: 'query SignInViewer { viewer { name email active } organization { urlKey } }' }),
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
				const returnTo = url.searchParams.get('returnTo') ?? '/'
				const { state, challenge } = pending.start({ returnTo })
				return Response.redirect(authorizeUrl(config, { redirectUri: origin + CALLBACK, scope: 'read', state, challenge, actor: 'user' }), 302)
			}
			if (url.pathname === CALLBACK && request.method === 'GET') {
				const started = pending.take(url.searchParams.get('state'))
				if (!started) return page('Sign-in expired', 'The sign-in request expired or was already used.', 400)
				if (url.searchParams.get('error')) return page('Sign-in cancelled', 'Linear did not authorize the sign-in.', 400)
				let person
				try {
					const tokens = await exchangeCode(config, { code: url.searchParams.get('code') ?? '', redirectUri: origin + CALLBACK, verifier: started.verifier })
					person = await whoIs(tokens.accessToken)
				} catch (e) {
					console.error('[linear sign-in]', e)
					return page('Sign-in failed', 'Linear could not confirm your identity. Try again.', 502)
				}
				if (person.workspace !== workspace) return page('Not allowed', `Only members of the Linear workspace “${workspace}” can sign in.`, 403)
				if (!person.active || !person.email) return page('Not allowed', 'This Linear account is deactivated.', 403)
				return signIn({ provider: 'linear', userId: person.email.toLowerCase(), name: person.name }, started.returnTo)
			}
			return null
		},
	}
}
