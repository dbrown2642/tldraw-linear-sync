// Small Linear GraphQL client: only the calls the bridge needs.
// It never decides anything from the wording of an error message. "Does this exist?" questions
// are asked as queries that return an empty list when the answer is no.
const DEFAULT_URL = 'https://api.linear.app/graphql'
const TIMEOUT_MS = 20_000

/** Subtitle on the link cards the bridge adds, so it can tell its own cards from people's links. */
export const CARD_SUBTITLE = 'tldraw board · comments sync both ways'

export class LinearError extends Error {
	/** @param {string} message @param {{ status?: number, code?: string }} [info] */
	constructor(message, { status, code } = {}) {
		super(message)
		this.status = status
		this.code = code
	}
	/** True when Linear says the key itself is bad (revoked, expired, wrong). */
	get isAuth() {
		return this.status === 401 || /AUTHENTICATION/i.test(this.code ?? '')
	}
}

export class Linear {
	/** @param {string} apiKey @param {{ url?: string }} [options] */
	constructor(apiKey, { url = process.env.LINEAR_API_URL ?? DEFAULT_URL } = {}) {
		this.apiKey = apiKey
		this.url = url
		/** Linear's quota as of the last answer: { limit, remaining, reset (epoch ms) } */
		this.rate = { limit: 0, remaining: 0, reset: 0 }
		/** After Linear says "too many requests", don't call it again until this time. */
		this.pausedUntil = 0
	}

	/** Under a quarter of the hourly quota left: do only what's needed. */
	get quotaLow() {
		return this.rate.limit > 0 && this.rate.remaining < this.rate.limit / 4 && Date.now() < this.rate.reset
	}

	/** @returns {Promise<any>} */
	async gql(operationName, query, variables = {}) {
		if (Date.now() < this.pausedUntil) {
			throw new LinearError(`Linear asked the bridge to slow down; resuming at ${new Date(this.pausedUntil).toISOString()}`, { code: 'RATELIMITED' })
		}
		let res
		try {
			res = await fetch(this.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: this.apiKey },
				body: JSON.stringify({ operationName, query, variables }),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			})
		} catch (e) {
			throw new LinearError(`Can't reach Linear (${e.message})`, { code: 'network' })
		}
		const header = (name) => Number(res.headers.get(name) ?? NaN)
		if (Number.isFinite(header('x-ratelimit-requests-limit'))) {
			this.rate = { limit: header('x-ratelimit-requests-limit'), remaining: header('x-ratelimit-requests-remaining'), reset: header('x-ratelimit-requests-reset') }
		}
		const json = await res.json().catch(() => ({}))
		const code = json.errors?.[0]?.extensions?.code ?? json.errors?.[0]?.extensions?.type
		if (res.status === 429 || code === 'RATELIMITED') {
			const reset = header('x-ratelimit-endpoint-requests-reset') || header('x-ratelimit-requests-reset')
			this.pausedUntil = Number.isFinite(reset) && reset > Date.now() ? reset : Date.now() + 5 * 60_000
			throw new LinearError(`Linear says too many requests; pausing until ${new Date(this.pausedUntil).toISOString()}`, { status: res.status, code: 'RATELIMITED' })
		}
		if (json.errors?.length) {
			const e = json.errors[0]
			throw new LinearError(e.message, { status: res.status, code })
		}
		if (!res.ok) throw new LinearError(`Linear answered ${res.status}`, { status: res.status })
		return json.data
	}

	/** Fetch every page of a connection. `pick(data)` returns the connection object. */
	async all(operationName, query, variables, pick, cursorName = 'after') {
		const out = []
		let after = variables[cursorName] ?? null
		for (let page = 0; page < 50; page++) {
			const conn = pick(await this.gql(operationName, query, { ...variables, [cursorName]: after }))
			out.push(...conn.nodes)
			if (!conn.pageInfo?.hasNextPage) return out
			after = conn.pageInfo.endCursor
		}
		throw new LinearError(`${operationName}: too many results to page through`)
	}

	async viewer() {
		const d = await this.gql('Viewer', `query Viewer { viewer { id name email } organization { name urlKey } }`)
		return { ...d.viewer, organization: d.organization }
	}

	async teams() {
		return this.all('Teams', `query Teams($after: String) { teams(first: 250, after: $after) { nodes { id key name } pageInfo { hasNextPage endCursor } } }`, {}, (d) => d.teams)
	}

	async users() {
		return this.all(
			'Users',
			`query Users($after: String) { users(first: 250, after: $after) { nodes { id name displayName email url active } pageInfo { hasNextPage endCursor } } }`,
			{},
			(d) => d.users
		)
	}

	/** Look up an issue by identifier like "ENG-123". Returns null if there's no such ticket. */
	async issue(identifier) {
		const m = /^([A-Za-z0-9]+)-(\d+)$/.exec(identifier)
		if (!m) return null
		const d = await this.gql(
			'Issue',
			`query Issue($key: String!, $number: Float!) {
				issues(first: 1, filter: { team: { key: { eq: $key } }, number: { eq: $number } }) { nodes { id identifier title url } }
			}`,
			{ key: m[1].toUpperCase(), number: Number(m[2]) }
		)
		return d.issues.nodes[0] ?? null
	}

	/** Comments on the given issues created after `since` (ISO), oldest first. */
	async commentsSince(issueIds, since) {
		if (!issueIds.length) return []
		const nodes = await this.all(
			'Comments',
			`query Comments($ids: [ID!], $since: DateTimeOrDuration!, $after: String) {
				comments(first: 100, after: $after, orderBy: createdAt,
					filter: { createdAt: { gt: $since }, issue: { id: { in: $ids } } }) {
					nodes { id body createdAt parent { id } issue { id } user { id name email } }
					pageInfo { hasNextPage endCursor }
				}
			}`,
			{ ids: issueIds, since },
			(d) => d.comments
		)
		return nodes.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
	}

	/** Create a comment with a client-chosen id, so a retry can't post it twice. */
	async createComment({ id, issueId, body, parentId }) {
		const d = await this.gql(
			'CommentCreate',
			`mutation CommentCreate($input: CommentCreateInput!) {
				commentCreate(input: $input) { success comment { id url } }
			}`,
			// doNotSubscribeToIssue: the comment is posted with the connecting person's key, and they
			// shouldn't end up following every ticket the bridge writes on.
			{ input: { id, issueId, body, doNotSubscribeToIssue: true, ...(parentId && { parentId }) } }
		)
		return d.commentCreate.comment
	}

	/** Whether a comment with this id exists, e.g. because an earlier attempt to create it worked. */
	async commentExists(id) {
		const d = await this.gql(
			'CommentExists',
			`query CommentExists($id: ID!) { comments(first: 1, filter: { id: { eq: $id } }) { nodes { id } } }`,
			{ id }
		)
		return d.comments.nodes.length > 0
	}

	/**
	 * Places on tickets where someone pasted a link starting with `prefix` (a board URL prefix):
	 * link attachments, descriptions and comments. Returns [{ source, text, at, by, issue }]:
	 * `source` identifies the place (stable across polls), `at` is when it was made (for
	 * descriptions, unknown: null), `by` is who made it (email, or null when Linear doesn't say).
	 * @returns {Promise<Array<{ source: string, commentId?: string, text: string, at: string | null, by: string | null,
	 *   issue: { id: string, identifier: string, title: string, url: string } }>>}
	 */
	async linksTo(prefix, since) {
		const issueFields = 'id identifier title url'
		const vars = { prefix, since }
		const cursorVar = { attachments: 'afterA', issues: 'afterI', comments: 'afterC' }
		const parts = {
			attachments: `attachments(first: 100, after: $afterA, filter: { url: { startsWith: $prefix }, createdAt: { gt: $since } }) {
				nodes { id url subtitle createdAt creator { email } issue { ${issueFields} } } pageInfo { hasNextPage endCursor } }`,
			issues: `issues(first: 100, after: $afterI, filter: { description: { contains: $prefix }, updatedAt: { gt: $since } }) {
				nodes { ${issueFields} description } pageInfo { hasNextPage endCursor } }`,
			comments: `comments(first: 100, after: $afterC, filter: { body: { contains: $prefix }, createdAt: { gt: $since } }) {
				nodes { id body createdAt user { email } issue { ${issueFields} } } pageInfo { hasNextPage endCursor } }`,
		}
		// One request for all three places; page further only where there's more (rare).
		const first = await this.gql(
			'BoardLinks',
			`query BoardLinks($prefix: String!, $since: DateTimeOrDuration!, $afterA: String, $afterI: String, $afterC: String) {
				${Object.values(parts).join('\n')}
			}`,
			vars
		)
		const rest = async (key) => {
			const conn = first[key]
			if (!conn.pageInfo?.hasNextPage) return conn.nodes
			const v = cursorVar[key]
			const more = await this.all(
				'BoardLinksMore',
				`query BoardLinksMore($prefix: String!, $since: DateTimeOrDuration!, $${v}: String) { ${parts[key]} }`,
				{ ...vars, [v]: conn.pageInfo.endCursor },
				(d) => d[key],
				v
			)
			return [...conn.nodes, ...more]
		}
		const [attachments, issues, comments] = await Promise.all([rest('attachments'), rest('issues'), rest('comments')])
		return [
			...attachments
				.filter((a) => a.subtitle !== CARD_SUBTITLE)
				.map((a) => ({ source: `attachment:${a.id}`, text: a.url, at: a.createdAt, by: a.creator?.email ?? null, issue: a.issue })),
			...issues.map((i) => ({ source: `description:${i.id}`, text: i.description ?? '', at: null, by: null, issue: i })),
			...comments
				.filter((c) => c.issue)
				.map((c) => ({ source: `comment:${c.id}`, commentId: c.id, text: c.body, at: c.createdAt, by: c.user?.email ?? null, issue: c.issue })),
		]
	}

	/** Show the board as a link card on the ticket. Safe to repeat: same URL updates the card. */
	async addBoardCard({ issueId, url, title }) {
		await this.gql(
			'AttachmentCreate',
			`mutation AttachmentCreate($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }`,
			{ input: { issueId, url, title, subtitle: CARD_SUBTITLE } }
		)
	}
}
