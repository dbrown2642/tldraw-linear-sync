// @ts-check
// Dev sign-in module. NOT for production: anyone on this machine can sign in as a test person.
// Production uses deploy/auth.mjs (Sign in with Linear) with the same bridge hooks.
import { bridgeHooks } from './bridge-hooks.mjs'

const PROVIDER = 'dev'
const PEOPLE = [
	{ userId: 'alice@example.test', name: 'Alice Test' },
	{ userId: 'bob@example.test', name: 'Bob Test' },
	{ userId: 'carol@example.test', name: 'Carol Test' },
]
const bridge = bridgeHooks({ provider: PROVIDER })

const isLocal = (ip) => ip === '127.0.0.1' || ip === '::1' || ip.startsWith('::ffff:127.')
const escape = (t) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const page = (returnTo) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in (development)</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;max-width:360px;margin:12vh auto;padding:0 16px}
label{display:block;margin:8px 0}input{display:block;width:100%;padding:6px 8px;font:inherit;margin-top:2px}button{font:inherit;padding:6px 12px;margin:4px 0}</style>
<h1 style="font-size:18px">Sign in (development)</h1>
<p>This sign-in page is for local development only.</p>
<form method="post"><input type="hidden" name="returnTo" value="${escape(returnTo)}">
<label>Name <input name="name" autocomplete="name"></label>
<label>Email <input name="email" type="email" autocomplete="email"></label>
<button name="who" value="custom">Sign in</button>
<p>Test users:</p>
${PEOPLE.map((p) => `<button name="who" value="${p.userId}" formnovalidate>${escape(p.name)}</button>`).join(' ')}
</form>`

// tldraw office writes auth-adapter.d.ts beside this module when it starts.
/** @type {import('./auth-adapter.d.ts').AuthAdapter} */
export default {
	signInPath: '/login',
	getUser: (ctx) => bridge.getUser(ctx),
	async middleware(ctx) {
		const handled = await bridge.middleware(ctx)
		if (handled) return handled
		const { request, ip, signIn } = ctx
		const url = new URL(request.url)
		if (url.pathname !== '/login') return null
		if (!isLocal(ip)) return new Response('forbidden', { status: 403 })
		if (request.method === 'GET') {
			return new Response(page(url.searchParams.get('returnTo') ?? '/'), {
				headers: { 'content-type': 'text/html; charset=utf-8' },
			})
		}
		const form = new URLSearchParams(await request.text())
		const email = form.get('email')?.trim().toLowerCase()
		const person =
			form.get('who') === 'custom' && email && /^[^@\s]+@[^@\s]+$/.test(email)
				? { userId: email, name: form.get('name')?.trim() || email }
				: PEOPLE.find((p) => p.userId === form.get('who'))
		if (!person) return new Response('unknown person', { status: 400 })
		return signIn({ provider: PROVIDER, ...person }, form.get('returnTo') ?? '/')
	},
}
