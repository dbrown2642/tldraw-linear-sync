// Minimal client for tldraw office's live-sync WebSocket (protocol v8).
// Written from the wire format only; uses no tldraw-licensed packages.
// Holds a plain map of records and applies the server's diffs to it.
//
// Failure rules: nothing here throws into the event loop. Problems become a rejected promise
// (connect, put) or an 'error' event followed by closing the socket; the bridge reconnects.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'

const PROTOCOL_VERSION = 8
const PING_MS = 5_000 // the server drops sessions idle for 20 s
const CONNECT_TIMEOUT_MS = 15_000
const PUT_TIMEOUT_MS = 15_000
const CHUNK_RE = /^(\d+)_(.*)$/s

export const randomId = () => randomBytes(16).toString('base64url').slice(0, 21)

/** Apply a value-level ObjectDiff (put / patch / append / delete) to a plain object. */
export function applyObjectDiff(obj, diff) {
	const out = Array.isArray(obj) ? [...obj] : { ...obj }
	for (const [key, op] of Object.entries(diff)) {
		if (key === '__proto__') continue // would replace the object's prototype
		switch (op[0]) {
			case 'put':
				out[key] = op[1]
				break
			case 'delete':
				delete out[key]
				break
			case 'patch':
				out[key] = applyObjectDiff(out[key] ?? {}, op[1])
				break
			case 'append': {
				const [, value, offset] = op
				const cur = out[key]
				if (typeof cur === 'string' && typeof value === 'string') out[key] = cur.slice(0, offset) + value
				else if (Array.isArray(cur) && Array.isArray(value)) out[key] = [...cur.slice(0, offset), ...value]
				break
			}
		}
	}
	return out
}

/**
 * Events: 'records' ({ put, removed }, source), 'error' (Error), 'close' (code, reason).
 * `source` is 'connect' | 'remote' | 'self' | 'rebase'.
 */
export class SyncClient extends EventEmitter {
	/**
	 * @param {{ origin: string, boardId: string, schema: object, headers?: Record<string, string>,
	 *   storeId?: string, putTimeoutMs?: number, connectTimeoutMs?: number }} options
	 */
	constructor({ origin, boardId, schema, headers = {}, storeId = randomId(), putTimeoutMs = PUT_TIMEOUT_MS, connectTimeoutMs = CONNECT_TIMEOUT_MS }) {
		super()
		this.origin = origin
		this.boardId = boardId
		this.schema = schema
		this.headers = headers
		this.storeId = storeId
		this.putTimeoutMs = putTimeoutMs
		this.connectTimeoutMs = connectTimeoutMs
		/** @type {Map<string, any>} */
		this.records = new Map()
		this.serverClock = -1
		this.clientClock = 0
		/** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, diff: object, timer: NodeJS.Timeout }>} */
		this.pending = new Map()
		/** @type {string[] | null} */
		this.chunks = null
		this.connected = false
		/** @type {WebSocket | null} */
		this.ws = null
		/** @type {NodeJS.Timeout | undefined} */
		this.pinger = undefined
	}

	get isOpen() {
		return this.connected && this.ws?.readyState === WebSocket.OPEN
	}

	/** Resolves with the server's connect message; rejects on refusal, error or timeout. */
	connect() {
		const url = new URL(`/connect/${this.boardId}`, this.origin.replace(/^http/, 'ws'))
		url.searchParams.set('sessionId', `bridge-${randomId()}`)
		url.searchParams.set('storeId', this.storeId)
		const ws = new WebSocket(url, { headers: this.headers })
		this.ws = ws
		return new Promise((resolve, reject) => {
			let settled = false
			const fail = (err) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				reject(err)
				ws.terminate()
			}
			const timer = setTimeout(() => fail(new Error('timed out connecting')), this.connectTimeoutMs)
			this.onConnected = (msg) => {
				if (settled) return
				settled = true
				clearTimeout(timer)
				resolve(msg)
			}
			this.onConnectFailed = fail
			ws.on('unexpected-response', (_req, res) => fail(new Error(`HTTP ${res.statusCode} on connect`)))
			ws.on('error', (err) => {
				if (!settled) return fail(err)
				this.fault(err)
			})
			ws.on('open', () => {
				this.send({
					type: 'connect',
					connectRequestId: randomId(),
					lastServerClock: this.serverClock,
					protocolVersion: PROTOCOL_VERSION,
					schema: this.schema,
				})
			})
			ws.on('message', (raw) => {
				try {
					this.onRaw(String(raw))
				} catch (err) {
					if (!settled) fail(err)
					else this.fault(new Error(`couldn't read a message from the board: ${err.message}`))
				}
			})
			ws.on('close', (code, reason) => {
				this.connected = false
				clearInterval(this.pinger)
				for (const p of this.pending.values()) {
					clearTimeout(p.timer)
					p.reject(new Error(`connection closed (${code})`))
				}
				this.pending.clear()
				fail(new Error(`connection closed (${code}) before it was ready`))
				this.emit('close', code, String(reason))
			})
		})
	}

	/** Report a problem and drop the connection; the owner reconnects. */
	fault(err) {
		if (this.listenerCount('error')) this.emit('error', err)
		this.ws?.terminate()
	}

	close() {
		this.ws?.close()
	}

	send(msg) {
		this.ws?.send(JSON.stringify(msg))
	}

	onRaw(text) {
		// Reassemble chunked messages ("<remaining>_<data>").
		if (!text.startsWith('{')) {
			const m = CHUNK_RE.exec(text)
			if (!m) throw new Error('bad message chunk')
			this.chunks = this.chunks ?? []
			this.chunks.push(m[2])
			if (Number(m[1]) > 0) return
			text = this.chunks.join('')
			this.chunks = null
		}
		const msg = JSON.parse(text)
		switch (msg.type) {
			case 'connect':
				if (msg.hydrationType === 'wipe_all') this.records.clear()
				this.applyNetworkDiff(msg.diff, 'connect')
				this.serverClock = msg.serverClock
				this.connected = true
				clearInterval(this.pinger)
				this.pinger = setInterval(() => this.isOpen && this.send({ type: 'ping' }), PING_MS)
				this.onConnected?.(msg)
				break
			case 'incompatibility_error':
				if (this.connected) this.fault(new Error(`board refused the bridge: ${msg.reason}`))
				else this.onConnectFailed?.(new Error(`board refused the bridge: ${msg.reason}`))
				break
			case 'data':
				for (const d of msg.data) this.onData(d)
				break
			case 'patch':
			case 'push_result':
				this.onData(msg)
				break
			case 'pong':
				break
		}
	}

	onData(d) {
		if (d.type === 'patch') {
			this.applyNetworkDiff(d.diff, 'remote')
			this.serverClock = d.serverClock
		} else if (d.type === 'push_result') {
			const p = this.pending.get(d.clientClock)
			this.pending.delete(d.clientClock)
			if (p) clearTimeout(p.timer)
			if (d.action === 'commit') this.applyNetworkDiff(p?.diff ?? {}, 'self')
			else if (d.action?.rebaseWithDiff) this.applyNetworkDiff(d.action.rebaseWithDiff, 'rebase')
			this.serverClock = d.serverClock
			p?.resolve(d)
		}
	}

	applyNetworkDiff(diff, source) {
		const put = []
		const removed = []
		for (const [id, op] of Object.entries(diff ?? {})) {
			if (op[0] === 'put') {
				this.records.set(id, op[1])
				put.push(op[1])
			} else if (op[0] === 'patch') {
				const next = applyObjectDiff(this.records.get(id) ?? { id }, op[1])
				this.records.set(id, next)
				put.push(next)
			} else if (op[0] === 'remove') {
				this.records.delete(id)
				removed.push(id)
			}
		}
		if (put.length || removed.length) this.emit('records', { put, removed }, source)
	}

	/**
	 * Push full records. Resolves with the push_result ({action: 'commit'|'discard'|{rebaseWithDiff}}).
	 * Rejects at once if the connection isn't open, and after a timeout if the server never answers
	 * (then the connection is dropped, since it's evidently broken).
	 */
	put(records) {
		return this.push(Object.fromEntries(records.map((r) => [r.id, ['put', r]])))
	}

	push(diff) {
		if (!this.isOpen) return Promise.reject(new Error('board connection is not open'))
		const clientClock = this.clientClock++
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(clientClock)
				reject(new Error('the board didn’t answer in time'))
				this.fault(new Error('the board stopped answering; reconnecting'))
			}, this.putTimeoutMs)
			this.pending.set(clientClock, { resolve, reject, diff, timer })
			this.send({ type: 'push', clientClock, diff })
		})
	}

	/** Remove records by id. Resolves with the push_result, like put. */
	remove(ids) {
		return this.push(Object.fromEntries(ids.map((id) => [id, ['remove']])))
	}

	byType(typeName) {
		return [...this.records.values()].filter((r) => r.typeName === typeName)
	}
}
