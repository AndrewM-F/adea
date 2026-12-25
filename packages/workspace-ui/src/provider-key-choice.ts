import { createSignal } from 'solid-js'

import { onOtherWindowSave } from './other-window-storage'

/**
 * Which saved key of a provider a workspace uses, when the machine holds more than one. The model
 * connection on this machine says which key it was made from only through its own opaque refs, so
 * the pick is kept beside it, per workspace and provider, in this device's storage: the keys and
 * their connections live on this machine too. Without a pick, the newest key is the one in use,
 * which is what adding a key does (its setup moves the provider's defaults onto it).
 */

const STORAGE_PREFIX = 'adea.provider-key.'

const [picks, setPicks] = createSignal<Readonly<Record<string, string | null>>>({})

const storageKey = (workspaceId: string, provider: string) =>
  `${STORAGE_PREFIX}${workspaceId}.${provider}`

function stored(key: string): string | null {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw && /^crd_[0-9A-Z]{26}$/.test(raw) ? raw : null
  } catch {
    return null
  }
}

// A pick made in another window: this one reads it again, so both name the key in use.
onOtherWindowSave(STORAGE_PREFIX, (key) =>
  setPicks((current) => (key === null ? {} : { ...current, [key]: stored(key) }))
)

/** The credential id picked for the provider in the workspace, or null when none was. */
export function pickedProviderKey(workspaceId: string, provider: string): string | null {
  const key = storageKey(workspaceId, provider)
  const current = picks()
  return key in current ? (current[key] ?? null) : stored(key)
}

/** Records the key the workspace now uses for the provider. */
export function pickProviderKey(workspaceId: string, provider: string, credentialId: string): void {
  const key = storageKey(workspaceId, provider)
  try {
    globalThis.localStorage?.setItem(key, credentialId)
  } catch {
    // Storage is unavailable; the pick still holds for this page.
  }
  setPicks((current) => ({ ...current, [key]: credentialId }))
}
