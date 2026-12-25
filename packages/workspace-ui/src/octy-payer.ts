// Who pays for Octy's turns by default, set in Settings › Machines › Octy (it used to be a pill in
// the Agent view's composer on every message). Kept per workspace in this app's storage: a
// default this window sends with each lead turn as its requested payer, which Adea enforces at
// prepare. Losing it only falls back to "any payer", the same as before a pick.
import type { ApiModelFundingSource } from '@adea-ai/api-client/model-connections'
import { createSignal } from 'solid-js'

import { onAccountStorageCleared } from './account-storage'

const STORAGE_PREFIX = 'adea.octy-payer.'
const SOURCES: ReadonlySet<string> = new Set(['byo_api', 'external_subscription', 'hq_managed'])

const [picked, setPicked] = createSignal<Readonly<Record<string, ApiModelFundingSource | null>>>({})
onAccountStorageCleared(() => setPicked({}))

// Changed in another window: what was picked here before it no longer counts.
globalThis.window?.addEventListener?.('storage', ({ key }) => {
  if (key === null) setPicked({})
  else if (key.startsWith(STORAGE_PREFIX))
    setPicked(({ [key.slice(STORAGE_PREFIX.length)]: _replaced, ...others }) => others)
})

function stored(workspaceId: string): ApiModelFundingSource | undefined {
  try {
    const value = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${workspaceId}`)
    return value && SOURCES.has(value) ? (value as ApiModelFundingSource) : undefined
  } catch {
    return undefined
  }
}

/** The payer Octy's turns ask for in the workspace, or undefined for any payer. */
export function octyDefaultPayer(workspaceId: string): ApiModelFundingSource | undefined {
  const current = picked()
  return workspaceId in current ? (current[workspaceId] ?? undefined) : stored(workspaceId)
}

/** Sets the default payer; undefined goes back to any payer. */
export function setOctyDefaultPayer(
  workspaceId: string,
  payer: ApiModelFundingSource | undefined
): void {
  try {
    if (payer) globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${workspaceId}`, payer)
    else globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}${workspaceId}`)
  } catch {
    // Storage is unavailable; the choice still holds for this window.
  }
  setPicked((current) => ({ ...current, [workspaceId]: payer ?? null }))
}
