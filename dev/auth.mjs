// @ts-check
// Dev sign-in module. NOT for production: anyone on this machine can sign in as a test person.
// Production swaps the /login part for Microsoft Entra and keeps the bridge hooks.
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
const page = (returnTo) => `<!doctype html><title>Dev sign in</title>
<form method="post" style="max-width:320px;margin:15vh auto;font-family:system-ui">
<h1>Dev sign in</h1><input type="hidden" name="returnTo" value="${escape(returnTo)}">
<p style="color:#666">Sign in as yourself (use your work email so Linear can match you):</p>
<p><input name="name" placeholder="Your name" style="width:100%;padding:8px"></p>
<p><input name="email" type="email" placeholder="you@company.com" style="width:100%;padding:8px"></p>
<p><button name="who" value="custom">Sign in</button></p>
<p style="color:#666;margin-top:24px">Or a test person:</p>
${PEOPLE.map((p) => `<p><button name="who" value="${p.userId}" formnovalidate>${escape(p.name)}</button></p>`).join('')}
</form>`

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
