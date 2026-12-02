// @ts-check
// Production sign-in module for tldraw office: sign in with Linear, plus the bridge hooks.
// Installed into the tldraw office data folder with bridge-hooks.mjs, linear-signin.mjs and
// linear-oauth.mjs beside it (deploy/setup.sh does this). Settings come from the environment:
// LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET, LINEAR_WORKSPACE, BRIDGE_SECRET.
import { bridgeHooks } from './bridge-hooks.mjs'
import { linearSignIn } from './linear-signin.mjs'

const bridge = bridgeHooks({ provider: 'linear' })
// Signing in also lets the bridge post each person's comments to Linear as them.
// After sign-in, the browser names itself with the person's Linear username and reports its tldraw id,
// so the bridge knows whose comments come from it.
const signin = linearSignIn({ onTokens: (person, tokens) => bridge.saveLinearTokens(person, tokens), deviceReportPath: '/linear/device' })

// tldraw office writes auth-adapter.d.ts beside this module when it starts.
/** @type {import('./auth-adapter.d.ts').AuthAdapter} */
export default {
	signInPath: signin.signInPath,
	getUser: (ctx) => bridge.getUser(ctx),
	async middleware(ctx) {
		return (await bridge.middleware(ctx)) ?? (await signin.middleware(ctx))
	},
}
