// Which key sends a message from the composer. The shared composers send on Enter and break the
// line on Shift+Enter; some people want Enter to type a new line and ⌘/Ctrl+Enter to send. The
// choice is a device preference kept in `localStorage`. The composers themselves live in the
// shared UI package, so the preference is applied where their key press first arrives: one
// capture listener on the document that, in ⌘/Ctrl+Enter mode, keeps a bare Enter from reaching
// the composer's own handler. The browser still inserts the line break, and ⌘/Ctrl+Enter reaches
// the composer unchanged, so sending, the busy-run choices and the IME rules stay the composer's.

export type ComposerSendKey = 'enter' | 'mod-enter'

const STORAGE_KEY = 'adea:composer-send-key:v1'

// One shared copy, because the preference reaches the page from more than one bundle.
type SendKeyState = { value: ComposerSendKey | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.workspace-ui.composer-send-key')
const state: SendKeyState = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  value: undefined,
  listeners: new Set<() => void>(),
}) as SendKeyState

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** The key that sends: Enter unless the person chose ⌘/Ctrl+Enter. */
export function composerSendKey(): ComposerSendKey {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(STORAGE_KEY) ?? null
    } catch {
      // Unreadable storage means the default.
    }
    state.value = saved === 'mod-enter' ? 'mod-enter' : 'enter'
  }
  return state.value
}

export function setComposerSendKey(value: ComposerSendKey): void {
  state.value = value
  try {
    if (value === 'enter') storage()?.removeItem(STORAGE_KEY)
    else storage()?.setItem(STORAGE_KEY, value)
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Calls `listener` after the choice changes; returns the way to stop. */
export function subscribeComposerSendKey(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}

/** The line under a composer that says how to send. */
export function composerSendHint(value: ComposerSendKey, modLabel: string): string {
  return value === 'mod-enter'
    ? `${modLabel}+Enter to send · Enter newline`
    : 'Enter to send · Shift+Enter newline'
}

type KeyLike = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'isComposing'> &
  Partial<Pick<KeyboardEvent, 'keyCode'>>

const COMPOSERS = '[data-slot="message-composer"], [data-slot="chat-composer"]'

/** Whether a key press in a composer should be a plain line break rather than a send. */
export function keepsLineBreak(
  event: KeyLike & { target: EventTarget | null },
  value: ComposerSendKey
): boolean {
  if (value !== 'mod-enter' || event.key !== 'Enter') return false
  if (event.metaKey || event.ctrlKey || event.shiftKey) return false
  // A candidate commit in an input method is the method's, not ours.
  if (event.isComposing || event.keyCode === 229) return false
  const element = event.target as Element | null
  if (typeof element?.closest !== 'function') return false
  const typing = element.matches?.('textarea, [contenteditable]') ?? false
  return typing && element.closest(COMPOSERS) !== null
}

const holdLineBreak = (event: KeyboardEvent) => {
  if (keepsLineBreak(event, composerSendKey())) event.stopPropagation()
}

/** Starts applying the preference on `target`; returns the way to stop. */
export function installComposerSendKey(target: Document = document): () => void {
  target.addEventListener('keydown', holdLineBreak, { capture: true })
  return () => target.removeEventListener('keydown', holdLineBreak, { capture: true })
}
