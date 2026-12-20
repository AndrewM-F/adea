import { createSignal } from 'solid-js'

/**
 * Saved keys whose model setup did not finish, per workspace, in this device's storage. Providers
 * reads "needs setup" from the machine's model list whenever it can; this is only what it falls
 * back on while that list cannot be read (the Pi host is not serving), so a key whose setup
 * failed keeps offering Set up models after Settings is reopened or the app restarts.
 */

const STORAGE_PREFIX = 'adea.provider-setup-pending.'
const CREDENTIAL_ID = /^crd_[0-9A-Za-z_-]{1,64}$/
/** More than any workspace holds keys; a list past it is not ours. */
const MAX_PENDING = 64

/** Bumped on every change, so a row reading the marks updates; storage holds the marks. */
const [changes, setChanges] = createSignal(0)
/** The marks for a page with no usable storage. */
const unstored = new Map<string, readonly string[]>()

const storageKey = (workspaceId: string) => `${STORAGE_PREFIX}${workspaceId}`

function stored(key: string): readonly string[] | undefined {
  try {
    const storage = globalThis.localStorage
    if (!storage) return undefined
    const raw = storage.getItem(key)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((id): id is string => typeof id === 'string' && CREDENTIAL_ID.test(id))
      .slice(0, MAX_PENDING)
  } catch {
    return undefined
  }
}

function pending(workspaceId: string): readonly string[] {
  changes()
  const key = storageKey(workspaceId)
  return stored(key) ?? unstored.get(key) ?? []
}

/** Whether the key's model setup failed in the workspace and has not finished since. */
export function providerSetupPending(workspaceId: string, credentialId: string): boolean {
  return pending(workspaceId).includes(credentialId)
}

/** Records that the key's setup failed (true), or that it finished or the key is gone (false). */
export function markProviderSetupPending(
  workspaceId: string,
  credentialId: string,
  value: boolean
): void {
  const key = storageKey(workspaceId)
  const before = pending(workspaceId).filter((id) => id !== credentialId)
  const next = value ? [...before, credentialId].slice(-MAX_PENDING) : before
  try {
    if (next.length > 0) globalThis.localStorage?.setItem(key, JSON.stringify(next))
    else globalThis.localStorage?.removeItem(key)
  } catch {
    // Storage is unavailable; the mark still holds for this page.
  }
  if (next.length > 0) unstored.set(key, next)
  else unstored.delete(key)
  setChanges((count) => count + 1)
}
