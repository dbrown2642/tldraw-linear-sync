// Small Linear GraphQL client: only the calls the bridge needs.
// It never decides anything from the wording of an error message. "Does this exist?" questions
// are asked as queries that return an empty list when the answer is no.
const DEFAULT_URL = 'https://api.linear.app/graphql'
const TIMEOUT_MS = 20_000

/** Subtitle on the link cards the bridge adds, so it can tell its own cards from people's links. */
export const CARD_SUBTITLE = 'tldraw board'
/** Subtitles of link cards the bridge made, including earlier versions': these aren't pasted links. */
export const OWN_CARD_SUBTITLES = new Set([CARD_SUBTITLE, 'tldraw board · comments sync both ways', 'tldraw board · deleted'])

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

/**
 * A credential: a personal API key (string), or app tokens from "Connect with Linear", which
 * expire after 24 hours. `refresh(tokens)` must return a new pair; `onRefresh(tokens)` must save
 * it before the old refresh token is used again (Linear rotates refresh tokens).
 * @typedef {string | { tokens: import('./linear-oauth.mjs').Tokens,
 *   refresh: (refreshToken: string) => Promise<import('./linear-oauth.mjs').Tokens>,
 *   onRefresh: (tokens: import('./linear-oauth.mjs').Tokens) => void }} Credential
 */

export class Linear {
	/** @param {Credential} credential @param {{ url?: string }} [options] */
	constructor(credential, { url = process.env.LINEAR_API_URL ?? DEFAULT_URL } = {}) {
		this.credential = credential
		/** True when connected as an app: comments can carry the board author's name. */
		this.isApp = typeof credential !== 'string'
		/** @type {Promise<void> | null} */
		this.refreshing = null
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
	/** The Authorization header value, refreshing app tokens shortly before they expire. */
	async authorization({ force = false } = {}) {
		const c = this.credential
		if (typeof c === 'string') return c
		if (force || c.tokens.expiresAt - Date.now() < 5 * 60_000) {
			// One refresh at a time: Linear rotates the refresh token, so two parallel refreshes
			// would leave one of them holding a dead token.
			this.refreshing ??= (async () => {
				if (!c.tokens.refreshToken) throw new LinearError('The Linear connection expired. Connect again.', { status: 401 })
				let next
				try {
					next = await c.refresh(c.tokens.refreshToken)
				} catch (e) {
					// 400/401 from the token endpoint: the refresh token expired (30 days) or was revoked.
					// Anything else (unreachable, 5xx) is temporary: retry later.
					throw e.status === 401 ? new LinearError(`${e.message}. Reconnect Linear.`, { status: 401 }) : new LinearError(e.message, { code: 'network' })
				}
				c.onRefresh(next)
				c.tokens = next
			})().finally(() => (this.refreshing = null))
			await this.refreshing
		}
		return `Bearer ${c.tokens.accessToken}`
	}

	async gql(operationName, query, variables = {}, { retried = false } = {}) {
		if (Date.now() < this.pausedUntil) {
			throw new LinearError(`Linear asked the bridge to slow down; resuming at ${new Date(this.pausedUntil).toISOString()}`, { code: 'RATELIMITED' })
		}
		// Outside the try below: a failed token refresh is an authentication problem, not a network one.
		const authorization = await this.authorization()
		let res
		try {
			res = await fetch(this.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization },
				body: JSON.stringify({ operationName, query, variables }),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			})
		} catch (e) {
			throw new LinearError(`Can't reach Linear (${e.message})`, { code: 'network' })
		}
		// An app token can be revoked or expire early: refresh once and try again.
		if (res.status === 401 && this.isApp && !retried) {
			await this.authorization({ force: true })
			return this.gql(operationName, query, variables, { retried: true })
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
			`query Users($after: String) { users(first: 250, after: $after) { nodes { id name displayName email url avatarUrl active } pageInfo { hasNextPage endCursor } } }`,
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

	/**
	 * The reactions on each of the given comments: Map of comment id -> reactions. Comments that no
	 * longer exist are absent.
	 * @returns {Promise<Map<string, { id: string, emoji: string, createdAt: string, user: { id: string, email: string | null } | null }[]>>}
	 */
	async reactionsOn(commentIds) {
		const out = new Map()
		for (let i = 0; i < commentIds.length; i += 50) {
			const nodes = await this.all(
				'CommentReactions',
				`query CommentReactions($ids: [ID!], $after: String) {
					comments(first: 50, after: $after, filter: { id: { in: $ids } }) {
						nodes { id reactions { id emoji createdAt user { id email } } }
						pageInfo { hasNextPage endCursor }
					}
				}`,
				{ ids: commentIds.slice(i, i + 50) },
				(d) => d.comments
			)
			for (const n of nodes) out.set(n.id, n.reactions)
		}
		return out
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

	/**
	 * Create a comment with a client-chosen id, so a retry can't post it twice. Connected as an
	 * app, `createAsUser` shows it as "<createAsUser> (via <app>)", with `displayIconUrl` as the
	 * picture. `subscribe`: the poster follows the issue afterwards, as when commenting in Linear.
	 * @param {{ id: string, issueId: string, body: string, parentId?: string, createAsUser?: string,
	 *   displayIconUrl?: string, subscribe?: boolean }} input
	 */
	async createComment({ id, issueId, body, parentId, createAsUser, displayIconUrl, subscribe = false }) {
		const d = await this.gql(
			'CommentCreate',
			`mutation CommentCreate($input: CommentCreateInput!) {
				commentCreate(input: $input) { success comment { id url } }
			}`,
			// Not subscribing by default: with an API key, comments are posted as the key's owner, who
			// shouldn't end up subscribed to every issue the bridge writes on.
			{
				input: {
					id, issueId, body, doNotSubscribeToIssue: !subscribe, ...(parentId && { parentId }),
					...(this.isApp && createAsUser && { createAsUser, ...(displayIconUrl && { displayIconUrl }) }),
				},
			}
		)
		return d.commentCreate.comment
	}

	/** Add a reaction to a comment, as this credential's person (needs the `write` scope). */
	async createReaction({ id, commentId, emoji }) {
		await this.gql(
			'ReactionCreate',
			`mutation ReactionCreate($input: ReactionCreateInput!) { reactionCreate(input: $input) { success } }`,
			{ input: { id, commentId, emoji } }
		)
	}

	/** Remove a reaction (the credential's person must be the one who added it). */
	async deleteReaction(id) {
		await this.gql('ReactionDelete', `mutation ReactionDelete($id: String!) { reactionDelete(id: $id) { success } }`, { id })
	}

	/** One comment, with the fields the bridge uses; null if it doesn't exist. */
	async comment(id) {
		const d = await this.gql(
			'CommentById',
			`query CommentById($id: ID!) {
				comments(first: 1, filter: { id: { eq: $id } }) {
					nodes { id body createdAt parent { id } issue { id } user { id name email } }
				}
			}`,
			{ id }
		)
		return d.comments.nodes[0] ?? null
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
				.filter((a) => !OWN_CARD_SUBTITLES.has(a.subtitle))
				.map((a) => ({ source: `attachment:${a.id}`, text: a.url, at: a.createdAt, by: a.creator?.email ?? null, issue: a.issue })),
			...issues.map((i) => ({ source: `description:${i.id}`, text: i.description ?? '', at: null, by: null, issue: i })),
			...comments
				.filter((c) => c.issue)
				.map((c) => ({ source: `comment:${c.id}`, commentId: c.id, text: c.body, at: c.createdAt, by: c.user?.email ?? null, issue: c.issue })),
		]
	}

	/**
	 * Show the board as a link card on the issue. Linear updates the existing card when the issue
	 * and URL are the same, so this also renames a card, or marks it deleted.
	 */
	async addBoardCard({ issueId, url, title, deleted = false }) {
		await this.gql(
			'AttachmentCreate',
			`mutation AttachmentCreate($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }`,
			{ input: { issueId, url, title, subtitle: deleted ? 'tldraw board · deleted' : CARD_SUBTITLE } }
		)
	}
}
