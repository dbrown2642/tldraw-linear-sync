// Minimal client for tldraw office's live-sync WebSocket (protocol v8).
// Written from the wire format only; uses no tldraw-licensed packages.
// Holds a plain map of records and applies the server's diffs to it.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'

const PROTOCOL_VERSION = 8
const PING_MS = 5000 // the server drops sessions idle for 20s
const CHUNK_RE = /^(\d+)_(.*)$/s

export const randomId = () => randomBytes(16).toString('base64url').slice(0, 21)

/** Apply a value-level ObjectDiff (put / patch / append / delete) to a plain object. */
export function applyObjectDiff(obj, diff) {
	const out = Array.isArray(obj) ? [...obj] : { ...obj }
	for (const [key, op] of Object.entries(diff)) {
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
 * Events: 'connected' (serverClock), 'records' (changes: {put: rec[], removed: id[]}, source),
 *         'push_result' (msg), 'error' (err), 'close' (code, reason)
 */
export class SyncClient extends EventEmitter {
	constructor({ origin, boardId, schema, headers = {}, storeId = randomId() }) {
		super()
		Object.assign(this, { origin, boardId, schema, headers, storeId })
		this.records = new Map()
		this.serverClock = -1
		this.clientClock = 0
		this.pending = new Map() // clientClock -> {resolve, reject, diff}
		this.chunks = null
	}

	connect() {
		const url = new URL(`/connect/${this.boardId}`, this.origin.replace(/^http/, 'ws'))
		url.searchParams.set('sessionId', `bridge-${randomId()}`)
		url.searchParams.set('storeId', this.storeId)
		this.ws = new WebSocket(url, { headers: this.headers })
		return new Promise((resolve, reject) => {
			this.ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode} on connect`)))
			this.ws.once('error', reject)
			this.ws.on('open', () => {
				this.send({
					type: 'connect',
					connectRequestId: randomId(),
					lastServerClock: this.serverClock,
					protocolVersion: PROTOCOL_VERSION,
					schema: this.schema,
				})
			})
			this.ws.on('message', (raw) => this.onRaw(String(raw), resolve, reject))
			this.ws.on('close', (code, reason) => {
				clearInterval(this.pinger)
				for (const p of this.pending.values()) p.reject(new Error(`socket closed (${code})`))
				this.pending.clear()
				this.emit('close', code, String(reason))
			})
		})
	}

	close() {
		this.ws?.close()
	}

	send(msg) {
		this.ws.send(JSON.stringify(msg))
	}

	onRaw(text, resolveConnect, rejectConnect) {
		// Reassemble chunked messages ("<remaining>_<data>").
		if (!text.startsWith('{')) {
			const m = CHUNK_RE.exec(text)
			if (!m) return this.emit('error', new Error('bad chunk'))
			const remaining = Number(m[1])
			this.chunks = this.chunks ?? []
			this.chunks.push(m[2])
			if (remaining > 0) return
			text = this.chunks.join('')
			this.chunks = null
		}
		const msg = JSON.parse(text)
		switch (msg.type) {
			case 'connect':
				this.objectAccess = msg.objectAccess
				this.isReadonly = msg.isReadonly
				if (msg.hydrationType === 'wipe_all') this.records.clear()
				this.applyNetworkDiff(msg.diff, 'connect')
				this.serverClock = msg.serverClock
				clearInterval(this.pinger)
				this.pinger = setInterval(() => this.ws.readyState === WebSocket.OPEN && this.send({ type: 'ping' }), PING_MS)
				this.emit('connected', msg)
				resolveConnect(msg)
				break
			case 'incompatibility_error':
				rejectConnect(new Error(`incompatibility_error: ${msg.reason}`))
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
			default:
				this.emit('unknown', msg)
		}
	}

	onData(d) {
		if (d.type === 'patch') {
			this.applyNetworkDiff(d.diff, 'remote')
			this.serverClock = d.serverClock
		} else if (d.type === 'push_result') {
			const p = this.pending.get(d.clientClock)
			this.pending.delete(d.clientClock)
			if (d.action === 'commit') this.applyNetworkDiff(p?.diff ?? {}, 'self')
			else if (d.action?.rebaseWithDiff) this.applyNetworkDiff(d.action.rebaseWithDiff, 'rebase')
			this.serverClock = d.serverClock
			this.emit('push_result', d)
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

	/** Push full records. Resolves with the push_result ({action: 'commit'|'discard'|{rebaseWithDiff}}). */
	put(records) {
		const diff = Object.fromEntries(records.map((r) => [r.id, ['put', r]]))
		const clientClock = this.clientClock++
		return new Promise((resolve, reject) => {
			this.pending.set(clientClock, { resolve, reject, diff })
			this.send({ type: 'push', clientClock, diff })
		})
	}

	byType(typeName) {
		return [...this.records.values()].filter((r) => r.typeName === typeName)
	}
}
