// Convert comment text between tldraw's rich text (TipTap JSON) and Linear's markdown.

const mdEscape = (s) => s.replace(/([\\`*_[\]])/g, '\\$1')

/** Inline code: a backtick fence longer than any run of backticks inside (CommonMark). */
const codeSpan = (text) => {
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length))
	const fence = '`'.repeat(longest + 1)
	const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
	return `${fence}${pad}${text}${pad}${fence}`
}

/**
 * TipTap doc -> markdown. `mention(attrs)` returns the markdown for a mention node.
 * With `plain`, no markdown: text as written, list markers kept, formatting dropped.
 */
export function toMarkdown(doc, { mention = (a) => `@${a.label ?? a.id}`, plain = false } = {}) {
	const inline = (nodes = []) =>
		nodes
			.map((n) => {
				if (n.type === 'text') {
					if (plain) return n.text ?? ''
					const marks = n.marks ?? []
					// Code first: nothing inside a code span is formatting.
					let t = marks.some((m) => m.type === 'code') ? codeSpan(n.text ?? '') : mdEscape(n.text ?? '')
					for (const m of marks) {
						if (m.type === 'bold') t = `**${t}**`
						else if (m.type === 'italic') t = `_${t}_`
						else if (m.type === 'strike') t = `~~${t}~~`
						else if (m.type === 'link' && m.attrs?.href) t = `[${t}](${m.attrs.href})`
					}
					return t
				}
				if (n.type === 'mention') return mention(n.attrs ?? {})
				if (n.type === 'hardBreak') return '\n'
				return inline(n.content)
			})
			.join('')
	const block = (n, prefix = '') => {
		switch (n.type) {
			case 'paragraph':
			case 'heading':
				return prefix + inline(n.content)
			case 'bulletList':
				return (n.content ?? []).map((li) => block(li, '- ')).join('\n')
			case 'orderedList':
				// A list can start at any number (tldraw stores "2. …" as a one-item list starting at 2).
				return (n.content ?? []).map((li, i) => block(li, `${(Number(n.attrs?.start) || 1) + i}. `)).join('\n')
			case 'listItem':
				return (n.content ?? []).map((c, i) => block(c, i === 0 ? prefix : '  ')).join('\n')
			case 'codeBlock': {
				const code = (n.content ?? []).map((t) => t.text ?? '').join('')
				return plain ? code : '```\n' + code + '\n```'
			}
			case 'blockquote':
				return (n.content ?? []).map((c) => block(c, plain ? '' : '> ')).join('\n')
			default:
				return n.content ? n.content.map((c) => block(c, prefix)).join('\n\n') : ''
		}
	}
	// The editor leaves a double space after a mention; tidy runs of spaces between words.
	return (doc?.content ?? []).map((n) => block(n)).join('\n\n').replace(/(\S) {2,}(?=\S)/g, '$1 ').trim()
}

/** Plain text of a TipTap doc, exactly as written: for agents, logs and the settings page. */
export const toPlainText = (doc) => toMarkdown(doc, { mention: (a) => `@${a.label ?? ''}`, plain: true })

/**
 * Linear markdown -> TipTap doc. `resolveMention(token)` gets a profile URL or "@handle" and
 * returns `{ id, label }` for a tldraw mention, `{ text }` for plain text, or null to leave it.
 */
/**
 * @param {string} md
 * @param {{ resolveMention?: (token: string) => ({ id: string, label: string } | { text: string } | null) }} [options]
 */
export function fromMarkdown(md, { resolveMention = () => null } = {}) {
	const MENTION = /\[([^\]]*)\]\((https:\/\/linear\.app\/[^/\s)]+\/profiles\/[^\s)]+)\)|(https:\/\/linear\.app\/[^/\s)]+\/profiles\/[^\s)]+)|(?<![\w@])@([\w.-]+)/g
	const inline = (line) => {
		const out = []
		let last = 0
		for (const m of line.matchAll(MENTION)) {
			const token = m[2] ?? m[3] ?? `@${m[4]}`
			const resolved = resolveMention(token)
			if (!resolved) continue
			if (m.index > last) out.push(...plain(line.slice(last, m.index)))
			if ('id' in resolved) out.push({ type: 'mention', attrs: { id: resolved.id, label: resolved.label, mentionSuggestionChar: '@' } })
			else out.push(...plain(resolved.text))
			last = m.index + m[0].length
		}
		if (last < line.length) out.push(...plain(line.slice(last)))
		return out
	}
	// Keep link targets readable as text; drop the markdown punctuation people won't want to see.
	const plain = (s) => {
		const text = s
			.replace(/!\[[^\]]*\]\(([^)]+)\)/g, '$1')
			.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, u) => (t === u ? u : `${t} (${u})`))
			.replace(/\*\*([^*]+)\*\*/g, '$1')
			.replace(/\\([\\`*_[\]])/g, '$1')
		return text ? [{ type: 'text', text }] : []
	}
	const paragraphs = md.replace(/\r\n/g, '\n').trim().split(/\n{2,}/)
	return {
		type: 'doc',
		content: paragraphs.map((p) => {
			const content = []
			p.split('\n').forEach((line, i) => {
				if (i > 0) content.push({ type: 'hardBreak' })
				content.push(...inline(line))
			})
			return { type: 'paragraph', ...(content.length && { content }) }
		}),
	}
}
