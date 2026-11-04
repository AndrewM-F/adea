// The harness and model the person picked last in Dev chat's Customize, kept on this device so the
// next launch starts from them. It is a convenience, not a default: the picker still shows the
// choice, and the host that resolves the launch only ever sees what the person left selected.
// Turning "Remember harness and model" off forgets the pick.

export type RememberedLaunchSelection = Readonly<{ harnessId?: string; modelId?: string }>
export type LaunchSelectionMemory = Readonly<{
  remember: boolean
  last: RememberedLaunchSelection
}>

export const LAUNCH_SELECTION_KEY = 'adea:launch-selection:v1'

type State = { value: LaunchSelectionMemory | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.workspace-ui.launch-selection-memory')
const state: State = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  value: undefined,
  listeners: new Set<() => void>(),
}) as State

const DEFAULT: LaunchSelectionMemory = { remember: true, last: {} }

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : undefined

/** What a stored value says: what is valid is kept, anything else is the default. */
export function parseLaunchSelectionMemory(raw: string | null | undefined): LaunchSelectionMemory {
  if (!raw) return DEFAULT
  try {
    const parsed = JSON.parse(raw) as {
      remember?: unknown
      last?: { harnessId?: unknown; modelId?: unknown }
    } | null
    if (parsed?.remember === false) return { remember: false, last: {} }
    const harnessId = text(parsed?.last?.harnessId)
    const modelId = text(parsed?.last?.modelId)
    return {
      remember: true,
      last: {
        ...(harnessId ? { harnessId } : {}),
        ...(harnessId && modelId ? { modelId } : {}),
      },
    }
  } catch {
    return DEFAULT
  }
}

export function launchSelectionMemory(): LaunchSelectionMemory {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(LAUNCH_SELECTION_KEY) ?? null
    } catch {
      // Unreadable storage means the default.
    }
    state.value = parseLaunchSelectionMemory(saved)
  }
  return state.value
}

function commit(next: LaunchSelectionMemory): void {
  state.value = next
  try {
    if (next.remember && next.last.harnessId === undefined)
      storage()?.removeItem(LAUNCH_SELECTION_KEY)
    else storage()?.setItem(LAUNCH_SELECTION_KEY, JSON.stringify(next))
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Turns remembering on or off. Off forgets the last pick. */
export function setRememberLaunchSelection(remember: boolean): void {
  commit(
    remember
      ? { remember: true, last: launchSelectionMemory().last }
      : { remember: false, last: {} }
  )
}

/** Keeps the pick the person just made, when remembering is on. A model needs its harness. */
export function rememberLaunchSelection(selection: RememberedLaunchSelection): void {
  const current = launchSelectionMemory()
  if (!current.remember) return
  commit({
    remember: true,
    last: {
      ...(selection.harnessId ? { harnessId: selection.harnessId } : {}),
      ...(selection.harnessId && selection.modelId ? { modelId: selection.modelId } : {}),
    },
  })
}

/** Calls `listener` after the memory changes; returns the way to stop. */
export function subscribeLaunchSelectionMemory(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}
