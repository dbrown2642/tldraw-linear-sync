// Start the bridge: `node src/main.mjs`. Settings come from the environment (see .env.example).
import { Bridge } from './bridge.mjs'
import { oauthConfig } from './linear-oauth.mjs'
import { Office } from './office.mjs'
import { openStore } from './store.mjs'
import { startWeb } from './web.mjs'

const env = process.env
if (!env.BRIDGE_SECRET) {
	console.error('BRIDGE_SECRET is not set. It must match the one tldraw office’s sign-in module uses.')
	process.exit(1)
}
process.umask(0o077) // files the bridge creates (its database holds the Linear key) are private

// Anything unexpected: record it and exit. The supervisor (systemd in production, dev/up.sh
// locally) restarts the bridge, and the outbox means it picks up exactly where it left off.
let store
const die = (what) => (err) => {
	const message = `${what}: ${err?.stack ?? err}`
	try {
		store?.log('error', `Bridge restarting after an unexpected error: ${message}`)
	} catch {
		console.error(message)
	}
	process.exit(1)
}
process.on('uncaughtException', die('uncaught exception'))
process.on('unhandledRejection', die('unhandled rejection'))

store = openStore(env.BRIDGE_DB ?? 'bridge-data/bridge.sqlite')
const office = new Office({ origin: env.OFFICE_URL ?? 'http://127.0.0.1:3333', secret: env.BRIDGE_SECRET })
const oauth = oauthConfig()
const webhookSecret = env.LINEAR_WEBHOOK_SECRET || null
const bridge = new Bridge({ store, office, oauth, webhookSecret })
const port = Number(env.BRIDGE_PORT ?? 3334)
startWeb({ bridge, port, secret: env.BRIDGE_SECRET, oauth, webhookSecret })

// tldraw office may still be starting; keep trying.
for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
	try {
		await bridge.start()
		break
	} catch (e) {
		console.error(`[bridge] waiting for tldraw office (${e.message})`)
		await new Promise((r) => setTimeout(r, wait))
	}
}
console.log(`[bridge] running. Settings page: ${bridge.origin}/linear`)

// Watchdog: a job that's been running for 5 minutes is stuck somewhere nothing else caught.
// Restarting clears it, and the outbox means nothing is lost.
setInterval(() => {
	for (const [name, job] of Object.entries(bridge.jobs)) {
		if (job.busySince && Date.now() - job.busySince > 5 * 60_000) die(`watchdog`)(new Error(`the "${name}" job has been stuck for 5 minutes`))
	}
}, 30_000).unref()
const shutdown = async () => {
	bridge.stop()
	// Linear rotates refresh tokens: let an in-flight refresh finish and save before exiting.
	await bridge.linear?.refreshing?.catch(() => {})
	process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
