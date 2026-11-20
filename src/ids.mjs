// Ids derived from the comment they mirror, so the same comment always gets the same id on the
// other side. If the bridge ever loses its records (restored from an old backup, deleted), it
// re-sends with the same ids: Linear refuses the duplicate and tldraw overwrites the same record.
import { createHash } from 'node:crypto'

const digest = (seed) => createHash('sha256').update(seed).digest()

/** A UUID (v4 layout, which Linear accepts for client-chosen ids) derived from `seed`. */
export function stableUuid(seed) {
	const b = digest(`uuid:${seed}`)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	const h = b.subarray(0, 16).toString('hex')
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** A tldraw-style record id suffix (21 url-safe characters) derived from `seed`. */
export const stableId = (seed) => digest(`id:${seed}`).toString('base64url').slice(0, 21)

/** The Linear comment id the bridge uses for a board comment. */
export const linearIdFor = (tldrawCommentId) => stableUuid(`board-comment:${tldrawCommentId}`)
/** The board comment id the bridge uses for a Linear comment. */
export const boardCommentIdFor = (linearCommentId) => `comment:${stableId(`linear-comment:${linearCommentId}`)}`
/** The board thread id the bridge uses for a thread started in Linear. */
export const boardThreadIdFor = (linearCommentId) => `comment-thread:${stableId(`linear-thread:${linearCommentId}`)}`
