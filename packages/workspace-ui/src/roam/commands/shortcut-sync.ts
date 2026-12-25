// Keeps one person's shortcut changes the same on all their computers. The registry in
// @adea-ai/dev-view/shortcuts stays the only list of commands, and what a computer has saved keeps
// working offline; Roam holds a copy of the changes under this app's own ids.
//
// Changes are kept per platform (⌘ on a Mac means nothing on Linux). The last copy both sides
// agreed on is remembered, so a change made while disconnected is sent later and a change made on
// another computer is not undone.
import {
  replaceShortcutBindings,
  shortcutBindings,
  SHORTCUT_SYNC_KEY,
  shortcutPlatform,
  shortcutsSaved,
  subscribeShortcuts,
  unreadShortcutIds,
  type ShortcutBindings,
} from '@adea-ai/dev-view/shortcuts'
import { createEffect, createSignal, type Accessor } from 'solid-js'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamCommandOps, RoamKeyChange } from '@adea-ai/types/roam/commands'

/** Answers that never match what was sent are not chased. */
const MAX_ROUNDS = 3

type Agreed = Readonly<{ person: string; platform: string; bindings: ShortcutBindings }>
type Store = Pick<Storage, 'getItem' | 'setItem'>

const isBindings = (value: unknown): value is ShortcutBindings =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every((text) => text === null || typeof text === 'string')

function readAgreed(store: Store | undefined): Agreed | undefined {
  try {
    const saved = JSON.parse(store?.getItem(SHORTCUT_SYNC_KEY) ?? 'null') as Partial<Agreed> | null
    return saved &&
      typeof saved.person === 'string' &&
      typeof saved.platform === 'string' &&
      isBindings(saved.bindings)
      ? (saved as Agreed)
      : undefined
  } catch {
    return undefined
  }
}

const prefix = (platform: string) => `adea.${platform}.`

/** A moved shortcut adds its new keys; one turned off adds none. */
const toRoam = (keys: string | null): RoamKeyChange => ({ add: keys === null ? [] : [keys] })

/** This platform's changes among a person's Roam key changes. */
export function bindingsFromRoam(
  mine: Readonly<Record<string, unknown>>,
  platform: string
): ShortcutBindings {
  const own = prefix(platform)
  const found: Record<string, string | null> = {}
  for (const [id, change] of Object.entries(mine)) {
    if (!id.startsWith(own) || change === null || typeof change !== 'object') continue
    const { add } = change as RoamKeyChange
    if (!Array.isArray(add)) continue
    if (add.length === 0) found[id.slice(own.length)] = null
    else if (typeof add[0] === 'string') found[id.slice(own.length)] = add[0]
  }
  return found
}

/**
 * Joins this computer's changes with the person's. Without an agreed copy this computer is new to
 * them: their keys win and only changes they lack are added. With one, whatever this computer
 * changed since then wins and the rest follows Roam.
 */
export function mergeBindings(
  local: ShortcutBindings,
  remote: ShortcutBindings,
  agreed: ShortcutBindings | undefined
): ShortcutBindings {
  if (!agreed) return { ...local, ...remote }
  const merged: Record<string, string | null> = { ...remote }
  for (const id of new Set([...Object.keys(local), ...Object.keys(agreed)])) {
    if (local[id] === agreed[id]) continue
    if (local[id] === undefined) delete merged[id]
    else merged[id] = local[id]
  }
  return merged
}

function difference(from: ShortcutBindings, to: ShortcutBindings, platform: string) {
  const changes: Record<string, RoamKeyChange | null> = {}
  for (const id of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (from[id] === to[id]) continue
    changes[prefix(platform) + id] = to[id] === undefined ? null : toRoam(to[id])
  }
  return changes
}

/**
 * What both sides hold now. A shortcut this version cannot use is left out: it is missing here
 * because it is unknown, and must not read as one the person put back.
 */
const understood = (remote: ShortcutBindings, wanted: ShortcutBindings, local: ShortcutBindings) =>
  Object.fromEntries(
    Object.entries(remote).filter(([id]) => wanted[id] === undefined || local[id] !== undefined)
  )

/** What was agreed, without the shortcuts this version cannot use: they are not missing here. */
const usable = (agreed: ShortcutBindings) => {
  const unread = unreadShortcutIds()
  return Object.fromEntries(Object.entries(agreed).filter(([id]) => !unread.includes(id)))
}

/** Starts keeping the shortcuts in step; returns the way to stop. */
export function syncShortcuts(options: {
  roam: RoamConnection<RoamCommandOps>
  person: string
  storage?: Store | undefined
  /** Whether the shortcuts are kept with the person now, or on this computer only. */
  onState?: (state: 'synced' | 'device') => void
  onError?: (error: unknown) => void
}): () => void {
  const { roam, person, storage, onState, onError } = options
  const platform = shortcutPlatform()
  let remote: ShortcutBindings | undefined
  let applying = false
  let sending = false
  let stopped = false

  const agree = (bindings: ShortcutBindings) => {
    // What could not be saved here is gone at the next start, and was not put back by the person.
    if (!shortcutsSaved()) return
    try {
      storage?.setItem(
        SHORTCUT_SYNC_KEY,
        JSON.stringify({ person, platform, bindings } satisfies Agreed)
      )
    } catch {
      // Without the copy the next start joins both sides again.
    }
  }
  const apply = (bindings: ShortcutBindings) => {
    applying = true
    try {
      replaceShortcutBindings(bindings)
    } finally {
      applying = false
    }
  }

  const settle = async (round = 0): Promise<void> => {
    if (!remote || sending || stopped) return
    // Read first: choices that turn out to be lost here take the agreed copy with them.
    const local = shortcutBindings()
    const saved = readAgreed(storage)
    // The keys here were another person's: theirs are not sent as this person's.
    const foreign = saved !== undefined && saved.person !== person
    const agreed =
      saved && !foreign && saved.platform === platform ? usable(saved.bindings) : undefined
    const wanted = foreign ? remote : mergeBindings(local, remote, agreed)
    apply(wanted)
    agree(understood(remote, wanted, shortcutBindings()))
    const changes = difference(remote, wanted, platform)
    if (Object.keys(changes).length === 0) {
      onState?.('synced')
      return
    }
    if (round === MAX_ROUNDS) return
    sending = true
    try {
      remote = bindingsFromRoam(await roam.call('commands.setKeys', { changes }), platform)
    } catch (error) {
      // Kept here, and sent with the next change or connection.
      if (!stopped) {
        onState?.('device')
        onError?.(error)
      }
      return
    } finally {
      sending = false
    }
    // The answer is the new copy, and something may have changed while it was on its way.
    await settle(round + 1)
  }

  const stopLocal = subscribeShortcuts(() => {
    if (!applying) void settle()
  })
  const stopRemote = roam.watch(
    'commands.keys',
    {},
    {
      onEvent: ({ mine }) => {
        remote = bindingsFromRoam(mine, platform)
        void settle()
      },
      onEnd: () => {
        remote = undefined
        onState?.('device')
      },
    }
  )
  return () => {
    stopped = true
    stopLocal()
    stopRemote()
  }
}

const [synced, setSynced] = createSignal(false)
/** Whether changes to the shortcuts follow the person to their other computers now. */
export const shortcutsSynced: Accessor<boolean> = synced

/** Keeps the shortcuts in step for as long as the owner lives and Roam is in use. */
export function createShortcutSync(
  source: Accessor<
    Readonly<{ connection: RoamConnection<RoamCommandOps>; person: string }> | undefined
  >
): void {
  createEffect(source, (current) => {
    if (!current) return
    let storage: Store | undefined
    try {
      storage = globalThis.localStorage
    } catch {
      // Without storage every start joins both sides again.
    }
    const stop = syncShortcuts({
      roam: current.connection,
      person: current.person,
      storage,
      onState: (state) => setSynced(state === 'synced'),
    })
    return () => {
      stop()
      setSynced(false)
    }
  })
}
