// How a conversation gets its name. Dev conversations are named from the first message the person
// sends. Three styles, chosen in Settings > Agents and kept on this device:
//   typed    the first message as written, cut at 80 characters (what Adea always did)
//   tidy     a short title made from it: markdown and links trimmed, greetings and "can you"
//            dropped, the first sentence only, 48 characters at a word boundary
//   default  no naming: the conversation stays "New conversation" (or its own display name)
// Nothing here calls a model, so a title is made on the device and never leaves it.

export type ThreadTitleStyle = 'typed' | 'tidy' | 'default'

export const THREAD_TITLE_KEY = 'adea:thread-title:v1'
export const TYPED_TITLE_LIMIT = 80
export const TIDY_TITLE_LIMIT = 48

type State = { value: ThreadTitleStyle | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.dev-view.thread-title-style')
const state: State = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  value: undefined,
  listeners: new Set<() => void>(),
}) as State

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

const asStyle = (value: unknown): ThreadTitleStyle =>
  value === 'tidy' || value === 'default' ? value : 'typed'

export function threadTitleStyle(): ThreadTitleStyle {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(THREAD_TITLE_KEY) ?? null
    } catch {
      // Unreadable storage means the default.
    }
    state.value = asStyle(saved)
  }
  return state.value
}

export function setThreadTitleStyle(style: ThreadTitleStyle): void {
  state.value = style
  try {
    if (style === 'typed') storage()?.removeItem(THREAD_TITLE_KEY)
    else storage()?.setItem(THREAD_TITLE_KEY, style)
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Calls `listener` after the choice changes; returns the way to stop. */
export function subscribeThreadTitleStyle(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}

/** The first message as written, cut at the limit. */
export function typedThreadTitle(text: string): string {
  // Only the first code points are read: a prompt can be tens of thousands of characters long,
  // and every projection of the conversation names it again.
  let title = ''
  let count = 0
  for (const character of text) {
    if (count === TYPED_TITLE_LIMIT) break
    title += character
    count += 1
  }
  return title.trim()
}

const OPENERS =
  /^(?:(?:hey|hi|hello|yo|ok(?:ay)?|so|well|um|thanks|thank you|please|pls|could you|can you|would you|will you|i want you to|i need you to|i'd like you to|i would like you to|i want to|i need to|i'd like to|let's|lets)\b[\s,:;.!-]*)+/i
const TRAILING = /[\s,:;.!?-]*(?:please|pls|thanks|thank you)?[\s,:;.!?-]*$/i

/** A short title from a first message, or undefined when nothing readable is left. */
export function tidyThreadTitle(text: string): string | undefined {
  const line = text
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0 && !candidate.startsWith('```'))
  if (!line) return undefined
  let title = line
    // A link reads as its host.
    .replaceAll(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/gi, '$1')
    // Markdown marks, quotes and list or heading starters.
    .replace(/^(?:[#>*+-]+\s+|\d+[.)]\s+)/, '')
    .replaceAll(/[`*_~]+/g, '')
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replaceAll(/\s+/g, ' ')
    .trim()
  title = title.replace(OPENERS, '')
  // The first sentence only.
  const sentence = /^(.*?[a-z0-9)\]"'][.!?])(?:\s|$)/i.exec(title)
  if (sentence?.[1]) title = sentence[1]
  title = title.replace(TRAILING, '').trim()
  if (title.length === 0) return undefined
  title = title.charAt(0).toUpperCase() + title.slice(1)
  if (Array.from(title).length <= TIDY_TITLE_LIMIT) return title
  const cut = Array.from(title).slice(0, TIDY_TITLE_LIMIT).join('')
  const atWord = cut.lastIndexOf(' ')
  return `${(atWord > TIDY_TITLE_LIMIT / 2 ? cut.slice(0, atWord) : cut).replace(/[\s,:;.!?-]+$/, '')}…`
}

/**
 * The title for a conversation whose first message is `firstText` (when it has one), under
 * `style`. `fallback` is the conversation's own name, used when there is nothing to name it from.
 */
export function conversationTitle(
  firstText: string | undefined,
  fallback: string,
  style: ThreadTitleStyle = threadTitleStyle()
): string {
  if (style === 'default' || !firstText) return fallback
  if (style === 'tidy')
    return tidyThreadTitle(firstText) ?? (typedThreadTitle(firstText) || fallback)
  return typedThreadTitle(firstText) || fallback
}
