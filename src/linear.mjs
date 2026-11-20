// Small Linear GraphQL client: only the calls the bridge needs.
const DEFAULT_URL = 'https://api.linear.app/graphql'

export class LinearError extends Error {
	constructor(message, { status, code } = {}) {
		super(message)
		this.status = status
		this.code = code
	}
}

export class Linear {
	constructor(apiKey, { url = process.env.LINEAR_API_URL ?? DEFAULT_URL } = {}) {
		this.apiKey = apiKey
		this.url = url
	}

	async gql(operationName, query, variables = {}) {
		let res
		try {
			res = await fetch(this.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: this.apiKey },
				body: JSON.stringify({ operationName, query, variables }),
			})
		} catch (e) {
			throw new LinearError(`Can't reach Linear (${e.message})`, { code: 'network' })
		}
		const json = await res.json().catch(() => ({}))
		if (json.errors?.length) {
			const e = json.errors[0]
			throw new LinearError(e.message, { status: res.status, code: e.extensions?.code ?? e.extensions?.type })
		}
		if (!res.ok) throw new LinearError(`Linear answered ${res.status}`, { status: res.status })
		return json.data
	}

	async viewer() {
		const d = await this.gql(
			'Viewer',
			`query Viewer { viewer { id name email } organization { name urlKey } }`
		)
		return { ...d.viewer, organization: d.organization }
	}

	async teams() {
		const d = await this.gql('Teams', `query Teams { teams(first: 250) { nodes { id key name } } }`)
		return d.teams.nodes
	}

	async users() {
		const d = await this.gql(
			'Users',
			`query Users { users(first: 250) { nodes { id name displayName email url active } } }`
		)
		return d.users.nodes
	}

	/** Look up an issue by identifier like "ENG-123". Returns null if it doesn't exist. */
	async issue(identifier) {
		try {
			const d = await this.gql(
				'Issue',
				`query Issue($id: String!) { issue(id: $id) { id identifier title url } }`,
				{ id: identifier }
			)
			return d.issue
		} catch (e) {
			if (/not found|could not find|Entity not found/i.test(e.message)) return null
			throw e
		}
	}

	/** Comments on the given issues created after `since` (ISO), oldest first. */
	async commentsSince(issueIds, since) {
		if (!issueIds.length) return []
		const out = []
		let after = null
		for (;;) {
			const d = await this.gql(
				'Comments',
				`query Comments($ids: [ID!], $since: DateTimeOrDuration!, $after: String) {
					comments(first: 100, after: $after, orderBy: createdAt,
						filter: { createdAt: { gt: $since }, issue: { id: { in: $ids } } }) {
						nodes { id body createdAt parent { id } issue { id } user { id name email } }
						pageInfo { hasNextPage endCursor }
					}
				}`,
				{ ids: issueIds, since, after }
			)
			out.push(...d.comments.nodes)
			if (!d.comments.pageInfo.hasNextPage) break
			after = d.comments.pageInfo.endCursor
		}
		return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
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
}

/** Subtitle on the link cards the bridge adds, so it can tell its own cards from people's links. */
export const CARD_SUBTITLE = 'tldraw board · comments sync both ways'

Object.assign(Linear.prototype, {
	/**
	 * Places on tickets where someone pasted a link starting with `prefix` (a board URL prefix):
	 * link attachments, descriptions and comments. Returns [{ text, at, issue, commentId? }].
	 */
	async linksTo(prefix, since) {
		const issueFields = 'id identifier title url'
		const d = await this.gql(
			'BoardLinks',
			`query BoardLinks($prefix: String!, $since: DateTimeOrDuration!) {
				attachments(first: 100, filter: { url: { startsWith: $prefix }, createdAt: { gt: $since } }) {
					nodes { url subtitle createdAt issue { ${issueFields} } }
				}
				issues(first: 100, filter: { description: { contains: $prefix }, updatedAt: { gt: $since } }) {
					nodes { ${issueFields} description updatedAt }
				}
				comments(first: 100, filter: { body: { contains: $prefix }, createdAt: { gt: $since } }) {
					nodes { id body createdAt issue { ${issueFields} } }
				}
			}`,
			{ prefix, since }
		)
		return [
			...d.attachments.nodes.filter((a) => a.subtitle !== CARD_SUBTITLE).map((a) => ({ text: a.url, at: a.createdAt, issue: a.issue })),
			...d.issues.nodes.map((i) => ({ text: i.description ?? '', at: i.updatedAt, issue: i })),
			...d.comments.nodes.filter((c) => c.issue).map((c) => ({ text: c.body, at: c.createdAt, issue: c.issue, commentId: c.id })),
		]
	},

	/** Show the board as a link card on the ticket. Safe to repeat: same URL updates the card. */
	async addBoardCard({ issueId, url, title }) {
		await this.gql(
			'AttachmentCreate',
			`mutation AttachmentCreate($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }`,
			{ input: { issueId, url, title, subtitle: CARD_SUBTITLE } }
		)
	},
})

/** True if Linear rejected a create because the id is already taken (i.e. an earlier try worked). */
export const isDuplicateId = (e) => /already exists|duplicate|unique constraint/i.test(e?.message ?? '')
