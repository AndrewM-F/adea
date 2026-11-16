// How a Dev conversation reads, as device preferences kept in `localStorage`. Today: whether each
// message of yours shows the time you sent it. The chat reads the choice when it draws and follows a
// change live, so flipping the switch in Settings takes effect in an open conversation.
//
// The choice reaches the page from more than one bundle (the chat and the Settings panel), so the
// state is one shared copy under a global symbol.

export type ChatPreferences = Readonly<{ showTimes: boolean }>

export const CHAT_PREFERENCES_KEY = 'adea:chat-view:v1'

export const DEFAULT_CHAT_PREFERENCES: ChatPreferences = { showTimes: false }

type State = { value: ChatPreferences | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.dev-view.chat-preferences')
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

/** Reads a saved value, keeping what is valid and defaulting the rest. */
export function parseChatPreferences(raw: string | null | undefined): ChatPreferences {
  if (!raw) return DEFAULT_CHAT_PREFERENCES
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof ChatPreferences, unknown>> | null
    return { showTimes: parsed?.showTimes === true }
  } catch {
    return DEFAULT_CHAT_PREFERENCES
  }
}

export function chatPreferences(): ChatPreferences {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(CHAT_PREFERENCES_KEY) ?? null
    } catch {
      // Unreadable storage means the defaults.
    }
    state.value = parseChatPreferences(saved)
  }
  return state.value
}

export function setChatPreferences(patch: Partial<ChatPreferences>): void {
  const next = { ...chatPreferences(), ...patch }
  state.value = next
  try {
    // The default is the absence of a choice, so a person who goes back to it keeps nothing.
    if (next.showTimes === DEFAULT_CHAT_PREFERENCES.showTimes)
      storage()?.removeItem(CHAT_PREFERENCES_KEY)
    else storage()?.setItem(CHAT_PREFERENCES_KEY, JSON.stringify(next))
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Calls `listener` after a preference changes; returns the way to stop. */
export function subscribeChatPreferences(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}

// One formatter each, made on first use: `toLocaleTimeString` with options builds a new one
// for every call, and every drawn message of yours asks for two labels.
let timeFormat: Intl.DateTimeFormat | undefined
let dateTimeFormat: Intl.DateTimeFormat | undefined

/** The time of a message in the viewer's own zone, as `HH:MM`; empty for a missing or bad stamp. */
export function messageTimeLabel(occurredAt: string | undefined): string {
  if (!occurredAt) return ''
  const at = new Date(occurredAt)
  if (Number.isNaN(at.getTime())) return ''
  timeFormat ??= new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' })
  return timeFormat.format(at)
}

/** The full date and time, for a message's tooltip; empty for a missing or bad stamp. */
export function messageDateTimeLabel(occurredAt: string | undefined): string {
  if (!occurredAt) return ''
  const at = new Date(occurredAt)
  if (Number.isNaN(at.getTime())) return ''
  dateTimeFormat ??= new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'medium' })
  return dateTimeFormat.format(at)
}
