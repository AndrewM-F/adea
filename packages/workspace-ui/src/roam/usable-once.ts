// Whether Pi Roam could run this computer's own chats at least once: it was on, it answered, and it
// had a key that works. Until then every chat stays where it is, also while Roam is downloaded, fails
// to start or has no key. After it, a missing key is for Roam to say, never a reason to go back.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'

import { followRoamOp } from './session-follow'
import { hasUsableRoamKey } from './usable-key'

/** This computer's workspaces it was true for. */
const KEPT = 'adea.roam.usable-once'

const read = (): readonly string[] => {
  try {
    const kept = JSON.parse(localStorage.getItem(KEPT) ?? '[]') as unknown
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
const [kept, setKept] = createSignal<readonly string[]>(read())

const write = (next: readonly string[]) => {
  setKept(next)
  try {
    if (next.length) localStorage.setItem(KEPT, JSON.stringify(next))
    else localStorage.removeItem(KEPT)
  } catch {
    // Storage blocked: it holds for this window, and Roam is asked again in the next one.
  }
}

/** Roam was turned off or its files are replaced, for the whole computer: it has to prove itself again. */
export const forgetRoamUsable = () => write([])

/** Another window learned it, or turned Roam off. */
const changed = (event: StorageEvent) => {
  if (event.key === KEPT || event.key === null) setKept(read())
}

/** Asks Roam until it had a usable key once. Undefined as the workspace: nothing is asked. */
export function createUsableOnce(
  input: Readonly<{
    workspaceId: Accessor<string | undefined>
    roam: Accessor<RoamConnection<RoamProviderOps & RoamSpendOps> | undefined>
  }>
): Accessor<boolean> {
  const usable = createMemo(() => {
    const workspaceId = input.workspaceId()
    return workspaceId !== undefined && kept().includes(workspaceId)
  })
  const roam = createMemo(() =>
    input.workspaceId() !== undefined && !usable() ? input.roam() : undefined
  )
  const providers = followRoamOp(roam, 'providers.watch', () => ({}))
  createEffect(
    () => [input.workspaceId(), roam(), providers.value()] as const,
    ([workspaceId, connection, now]) => {
      if (!workspaceId || !connection || !now) return
      const remember = () => write([...new Set([...read(), workspaceId])])
      if (hasUsableRoamKey(now.providers)) return remember()
      // At the spend cap Roam hides its providers. It spent, so it had a key.
      let current = true
      connection.call('spend.state', {}).then(
        ({ state }) => {
          if (current && state === 'reached') remember()
        },
        () => {}
      )
      return () => {
        current = false
      }
    }
  )
  window.addEventListener('storage', changed)
  onCleanup(() => window.removeEventListener('storage', changed))
  return usable
}
