// tldraw office's HTTP API, called as the bridge.
export class Office {
	constructor({ origin, secret }) {
		this.origin = origin
		this.headers = { 'x-bridge-secret': secret }
		this.peopleCache = { at: 0, people: [], users: [] }
	}

	get(path) {
		return this.request(path)
	}

	/**
	 * @param {string} path
	 * @param {{ method?: string, body?: unknown, headers?: Record<string, string> }} [options]
	 */
	async request(path, { method = 'GET', body = undefined, headers = this.headers } = {}) {
		let res
		try {
			res = await fetch(this.origin + path, {
				method,
				headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(30_000),
			})
		} catch (e) {
			throw new Error(`can't reach tldraw office (${e.message})`)
		}
		if (!res.ok) {
			const detail = await res.json().catch(() => null)
			throw Object.assign(new Error(`tldraw office ${path} answered ${res.status}${detail?.message ? `: ${detail.message}` : ''}`), { status: res.status })
		}
		return res.json()
	}

	/**
	 * tldraw office's API as a signed-in person (see bridgeHooks().getUser): the server applies that
	 * person's own access to boards. `headers` also work for a live-sync connection.
	 * @param {{ id: string }} person
	 */
	asPerson(person) {
		const headers = { ...this.headers, 'x-bridge-as': JSON.stringify({ id: person.id }) }
		return {
			headers,
			origin: this.origin,
			get: (path) => this.request(path, { headers }),
			post: (path, body) => this.request(path, { method: 'POST', body, headers }),
		}
	}

	info = () => this.get('/api/info')
	boards = async () => (await this.get('/api/boards')).boards
	board = (id) => this.get(`/api/boards/${encodeURIComponent(id)}`)
	access = (id) => this.get(`/api/boards/${encodeURIComponent(id)}/access`)
	connections = (boardId, since) =>
		this.get(`/_bridge/connections?board=${encodeURIComponent(boardId)}&since=${since}`)

	/** Signed-in people (`/api/people`) and every id with a name (`/api/users`), cached briefly. */
	async directory({ maxAgeMs = 30_000 } = {}) {
		if (Date.now() - this.peopleCache.at > maxAgeMs) {
			const [{ people }, { users }] = await Promise.all([this.get('/api/people'), this.get('/api/users')])
			this.peopleCache = { at: Date.now(), people, users }
		}
		return this.peopleCache
	}
}

/** Sign-in ids look like "<provider>:<userId>"; presence (device) ids never contain a colon. */
export const isSignInId = (id) => typeof id === 'string' && id.includes(':') && !id.startsWith('agent:')
/** The email part of a sign-in id, if it looks like one. */
export const emailOf = (signInId) => {
	const rest = signInId.slice(signInId.indexOf(':') + 1)
	return rest.includes('@') ? rest.toLowerCase() : null
}
