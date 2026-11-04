// The harness and model the person picked last in Dev chat's Customize, and the reasoning level
// they chose for each harness, kept on this device so the next launch starts from them. It is a
// convenience, not a default: the picker still shows the choice, and the host that resolves the
// launch only ever sees what the person left selected. Turning "Remember harness and model" off
// forgets all of it. A level belongs to one harness (Claude Code's "max" means nothing to Codex),
// so levels are kept per harness and a level the harness no longer takes is dropped on read.
import { isHarnessEffort } from '@adea-ai/types'

export type RememberedLaunchSelection = Readonly<{ harnessId?: string; modelId?: string }>
export type LaunchSelectionMemory = Readonly<{
  remember: boolean
  last: RememberedLaunchSelection
  /** The reasoning level last chosen for each harness. */
  efforts: Readonly<Record<string, string>>
}>

export const LAUNCH_SELECTION_KEY = 'adea:launch-selection:v1'

type State = { value: LaunchSelectionMemory | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.workspace-ui.launch-selection-memory')
const state: State = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  value: undefined,
  listeners: new Set<() => void>(),
}) as State

const DEFAULT: LaunchSelectionMemory = { remember: true, last: {}, efforts: {} }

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
      efforts?: unknown
    } | null
    if (parsed?.remember === false) return { remember: false, last: {}, efforts: {} }
    const harnessId = text(parsed?.last?.harnessId)
    const modelId = text(parsed?.last?.modelId)
    const efforts: Record<string, string> = {}
    const stored = parsed?.efforts
    if (stored && typeof stored === 'object' && !Array.isArray(stored))
      for (const [family, level] of Object.entries(stored))
        if (isHarnessEffort(family, level)) efforts[family] = level
    return {
      remember: true,
      last: {
        ...(harnessId ? { harnessId } : {}),
        ...(harnessId && modelId ? { modelId } : {}),
      },
      efforts,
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
    if (
      next.remember &&
      next.last.harnessId === undefined &&
      Object.keys(next.efforts).length === 0
    )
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
      ? {
          remember: true,
          last: launchSelectionMemory().last,
          efforts: launchSelectionMemory().efforts,
        }
      : { remember: false, last: {}, efforts: {} }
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
    efforts: current.efforts,
  })
}

/** Keeps the reasoning level chosen for one harness; no level clears it. A level it does not take is not kept. */
export function rememberLaunchEffort(family: string, effort: string | undefined): void {
  const current = launchSelectionMemory()
  if (!current.remember) return
  const { [family]: _previous, ...others } = current.efforts
  commit({
    ...current,
    efforts: isHarnessEffort(family, effort) ? { ...others, [family]: effort } : others,
  })
}

/** The level last chosen for this harness, when remembering is on and the harness still takes it. */
export function rememberedLaunchEffort(family: string | undefined): string | undefined {
  const current = launchSelectionMemory()
  const level = family === undefined ? undefined : current.efforts[family]
  return current.remember && isHarnessEffort(family, level) ? level : undefined
}

/** Calls `listener` after the memory changes; returns the way to stop. */
export function subscribeLaunchSelectionMemory(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}
