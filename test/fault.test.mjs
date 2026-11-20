// Fault tests for the live-sync client: a fake board server that misbehaves on purpose.
// The client must reject or report, never hang and never throw into the event loop.
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { WebSocketServer } from 'ws'
import { SyncClient } from '../src/sync-client.mjs'

let server
afterEach(() => new Promise((r) => (server ? server.close(() => r()) : r())))

/** A board server. `onMessage(msg, socket)` decides how to (mis)behave after connecting. */
async function fakeBoard({ onConnect = 'ok', onMessage = () => {} } = {}) {
	server = new WebSocketServer({ port: 0 })
	await new Promise((r) => server.once('listening', r))
	server.on('connection', (socket) => {
		socket.on('message', (raw) => {
			const msg = JSON.parse(String(raw))
			if (msg.type === 'connect') {
				if (onConnect === 'refuse') return socket.send(JSON.stringify({ type: 'incompatibility_error', reason: 'clientTooOld' }))
				if (onConnect === 'silent') return
				return socket.send(JSON.stringify({
					type: 'connect', hydrationType: 'wipe_all', connectRequestId: msg.connectRequestId, protocolVersion: 8,
					schema: {}, serverClock: 1, isReadonly: false, objectAccess: 'write',
					diff: { 'page:page': ['put', { id: 'page:page', typeName: 'page' }] },
				}))
			}
			onMessage(msg, socket)
		})
	})
	return `http://127.0.0.1:${server.address().port}`
}

const client = (origin, opts = {}) => new SyncClient({ origin, boardId: 'b', schema: {}, putTimeoutMs: 300, connectTimeoutMs: 300, ...opts })
const comment = { id: 'comment:1', typeName: 'comment' }

describe('SyncClient under faults', () => {
	it('connects and commits a push (baseline)', async () => {
		const origin = await fakeBoard({
			onMessage: (msg, s) => msg.type === 'push' && s.send(JSON.stringify({ type: 'data', data: [{ type: 'push_result', clientClock: msg.clientClock, serverClock: 2, action: 'commit' }] })),
		})
		const c = client(origin)
		await c.connect()
		assert.equal(c.records.size, 1)
		assert.equal((await c.put([comment])).action, 'commit')
		c.close()
	})

	it('refuses to push on a closed connection instead of hanging', async () => {
		const origin = await fakeBoard()
		const c = client(origin)
		await c.connect()
		c.ws.terminate()
		await new Promise((r) => c.once('close', r))
		await assert.rejects(c.put([comment]), /not open/)
	})

	it('rejects a push when the connection drops before the answer', async () => {
		const origin = await fakeBoard({ onMessage: (msg, s) => msg.type === 'push' && s.terminate() })
		const c = client(origin)
		await c.connect()
		await assert.rejects(c.put([comment]), /connection closed/)
	})

	it('times out a push the server never answers, and drops the connection', async () => {
		const origin = await fakeBoard({ onMessage: () => {} })
		const c = client(origin)
		const errors = []
		c.on('error', (e) => errors.push(e.message))
		await c.connect()
		const closed = new Promise((r) => c.once('close', r))
		await assert.rejects(c.put([comment]), /didn’t answer/)
		await closed
		assert.match(errors.join(), /stopped answering/)
	})

	it('reports garbage from the server as an error and disconnects, without crashing', async () => {
		const origin = await fakeBoard({ onMessage: (msg, s) => msg.type === 'push' && s.send('{not json') })
		const c = client(origin)
		const errors = []
		c.on('error', (e) => errors.push(e.message))
		await c.connect()
		const closed = new Promise((r) => c.once('close', r))
		c.put([comment]).catch(() => {})
		await closed
		assert.match(errors.join(), /couldn't read/)
	})

	it('does not throw when nobody listens for errors', async () => {
		const origin = await fakeBoard({ onMessage: (msg, s) => msg.type === 'push' && s.send('7_garbage-chunk-then-nothing{') })
		const c = client(origin)
		await c.connect()
		const closed = new Promise((r) => c.once('close', r))
		c.put([comment]).catch(() => {})
		c.onRaw = () => {
			throw new Error('boom')
		}
		await closed // reaching here means no uncaught exception
	})

	it('rejects connecting when the board refuses the client', async () => {
		const origin = await fakeBoard({ onConnect: 'refuse' })
		await assert.rejects(client(origin).connect(), /refused/)
	})

	it('times out connecting to a board that never answers', async () => {
		const origin = await fakeBoard({ onConnect: 'silent' })
		await assert.rejects(client(origin).connect(), /timed out/)
	})

	it('rejects connecting to nothing', async () => {
		await assert.rejects(client('http://127.0.0.1:1').connect())
	})
})
