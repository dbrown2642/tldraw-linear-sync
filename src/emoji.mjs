// @ts-check
// Linear stores reactions by emoji name (e.g. "+1"); tldraw office stores the emoji itself. These
// are the names Linear uses for the reactions tldraw office offers, and other common ones.
// Reactions with any other name (including custom workspace emoji) are not copied to the board.
// Board reactions go to Linear by name where one is known, otherwise as the emoji itself.
const BY_NAME = {
	'+1': '👍', thumbsup: '👍', '-1': '👎', thumbsdown: '👎', heart: '❤️', tada: '🎉', smile: '😄',
	open_mouth: '😮', cry: '😢', pray: '🙏', eyes: '👀', fire: '🔥',
	smiley: '😃', grinning: '😀', laughing: '😆', joy: '😂', sob: '😭', heart_eyes: '😍', thinking_face: '🤔',
	clap: '👏', raised_hands: '🙌', ok_hand: '👌', muscle: '💪', wave: '👋', rocket: '🚀', sparkles: '✨',
	star: '⭐', '100': '💯', white_check_mark: '✅', heavy_check_mark: '✔️', x: '❌', warning: '⚠️',
	confused: '😕', slightly_smiling_face: '🙂', upside_down_face: '🙃', sweat_smile: '😅', ship: '🚢', bug: '🐛',
}

/** The emoji for a Linear reaction name, or null if it has no standard emoji here. */
export function emojiForLinear(name) {
	if (typeof name !== 'string') return null
	const n = name.replace(/^:|:$/g, '')
	if (Object.hasOwn(BY_NAME, n)) return BY_NAME[n]
	// Already an emoji (no letters, digits or punctuation from a name).
	return /^[^\x00-\x7f]{1,16}$/.test(n) ? n : null
}

/** First name listed for each emoji ("+1" before "thumbsup"). */
const NAME_FOR = new Map()
for (const [name, emoji] of Object.entries(BY_NAME)) if (!NAME_FOR.has(emoji)) NAME_FOR.set(emoji, name)

/** The Linear reaction name for a tldraw office emoji; the emoji itself if it has no known name. */
export const linearNameFor = (emoji) => NAME_FOR.get(emoji) ?? emoji
