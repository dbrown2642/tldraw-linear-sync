// Build a tldraw office link to the spot a comment thread is anchored to.
// Format copied from the deep-link spec (s<shapeIds> | p<pageId> | v<x>.<y>.<w>.<h>[.<pageId>]).
const enc = (s) => encodeURIComponent(s).replace(/\./g, '%2E')
const bare = (id, prefix) => (id.startsWith(prefix) ? id.slice(prefix.length) : id)
// Minimum area to show, so the app lands at or below 100% zoom on a typical window.
const MIN_VIEW = { w: 1600, h: 1000 }
const PAD = 0.25 // padding around a region
const view = (cx, cy, w, h, page) => {
	w = Math.max(w, MIN_VIEW.w)
	h = Math.max(h, MIN_VIEW.h)
	return `v${Math.round(cx - w / 2)}.${Math.round(cy - h / 2)}.${Math.round(w)}.${Math.round(h)}.${page}`
}

export function deepLinkFor(thread) {
	const page = enc(bare(thread.pageId, 'page:'))
	const a = thread.anchor
	switch (a.type) {
		case 'shape':
			return `s${enc(bare(a.shapeId, 'shape:'))}`
		case 'point':
			return view(a.x, a.y, 0, 0, page)
		case 'region':
			return view(a.x + a.w / 2, a.y + a.h / 2, a.w * (1 + 2 * PAD), a.h * (1 + 2 * PAD), page)
		case 'page':
		default:
			return `p${page}`
	}
}
export const boardLink = (origin, boardId, thread) =>
	`${origin}/f/${boardId}${thread ? `?d=${deepLinkFor(thread)}` : ''}`
