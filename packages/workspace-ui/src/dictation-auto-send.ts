// Whether a dictated message sends itself. By default a transcript lands in the draft, editable,
// and is never sent automatically. Someone who talks to the agent a lot can choose to have it
// sent the moment the transcript is in, as long as the composer could send it: a draft that is
// empty, a composer that is disabled or already sending, or a transcript that came back empty
// all stay as they are. A device preference kept in `localStorage`.

const STORAGE_KEY = 'adea:dictation-auto-send:v1'

type State = { value: boolean | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.workspace-ui.dictation-auto-send')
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

export function dictationAutoSend(): boolean {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(STORAGE_KEY) ?? null
    } catch {
      // Unreadable storage means the default.
    }
    state.value = saved === 'on'
  }
  return state.value
}

export function setDictationAutoSend(value: boolean): void {
  state.value = value
  try {
    if (value) storage()?.setItem(STORAGE_KEY, 'on')
    else storage()?.removeItem(STORAGE_KEY)
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Calls `listener` after the choice changes; returns the way to stop. */
export function subscribeDictationAutoSend(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}
