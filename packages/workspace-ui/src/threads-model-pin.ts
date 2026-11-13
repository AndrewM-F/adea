import type { ApiModelChoice } from '@adea-ai/api-client/model-connections'
import { createSignal } from 'solid-js'

/**
 * Whether the workspace's Threads model was picked on purpose (pinned) rather than following the
 * lead. The saved model defaults have no room for this: control-plane's
 * `WorkspaceModelDefaultsSchema` and `ModelChoiceSchema` are strict objects holding only
 * `{connectionRef, providerModel}` per role. So the pin is kept beside them, per workspace, in this
 * device's storage: the model defaults live on this machine too.
 *
 * The pin is the Threads model that was picked. It holds only while the saved Threads default is
 * still that model (matched by model name, so a key replacement that moves it to a new connection
 * keeps it); a Threads default changed anywhere else no longer matches, and Threads go back to
 * being read from the saved defaults alone.
 */

const STORAGE_PREFIX = 'adea.threads-model-pin.'

const [pins, setPins] = createSignal<Readonly<Record<string, ApiModelChoice | null>>>({})

function stored(workspaceId: string): ApiModelChoice | null {
  try {
    const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${workspaceId}`)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<ApiModelChoice> | null
    return value &&
      typeof value.connectionRef === 'string' &&
      typeof value.providerModel === 'string'
      ? { connectionRef: value.connectionRef, providerModel: value.providerModel }
      : null
  } catch {
    return null
  }
}

/** The Threads model picked on purpose for the workspace, or null while Threads follow the lead. */
export function pinnedThreadsModel(workspaceId: string): ApiModelChoice | null {
  const current = pins()
  return workspaceId in current ? (current[workspaceId] ?? null) : stored(workspaceId)
}

/** Records a picked Threads model; null records that Threads follow the lead. */
export function pinThreadsModel(workspaceId: string, choice: ApiModelChoice | null): void {
  try {
    if (choice === null) globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}${workspaceId}`)
    else globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${workspaceId}`, JSON.stringify(choice))
  } catch {
    // Storage is unavailable; the pin still holds for this page.
  }
  setPins((current) => ({ ...current, [workspaceId]: choice }))
}
