// @ts-check
// Production sign-in module for tldraw office: sign in with Linear, plus the bridge hooks.
// Installed into the tldraw office data folder with bridge-hooks.mjs, linear-signin.mjs and
// linear-oauth.mjs beside it (deploy/setup.sh does this). Settings come from the environment:
// LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET, LINEAR_WORKSPACE, BRIDGE_SECRET.
import { bridgeHooks } from './bridge-hooks.mjs'
import { linearSignIn } from './linear-signin.mjs'

const bridge = bridgeHooks({ provider: 'linear' })
// Signing in also lets the bridge post each person's comments to Linear as them.
const signin = linearSignIn({ onTokens: (person, tokens) => bridge.saveLinearTokens(person, tokens) })

/** @type {import('./auth-adapter.d.ts').AuthAdapter} */
export default {
	signInPath: signin.signInPath,
	getUser: (ctx) => bridge.getUser(ctx),
	async middleware(ctx) {
		return (await bridge.middleware(ctx)) ?? (await signin.middleware(ctx))
	},
}
