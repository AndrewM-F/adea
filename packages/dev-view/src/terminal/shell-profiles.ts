// Read the host's shell profiles: the shells it can start with Adea's shell
// integration. A failed read yields an empty list, never a guessed one, so the
// toolbar offers only shells the host confirmed.
import type { DevCommand, DevReply, Scope, ShellProfile } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_terminal_shellProfiles } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'

export async function listShellProfiles(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  signal?: AbortSignal
}): Promise<readonly ShellProfile[]> {
  if (options.signal?.aborted) return []
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_terminal_shellProfiles, {
        scope: options.scope,
        body: { limit: 100 },
      })
    )
    if (options.signal?.aborted || !reply.ok) return []
    const page = reply.value as { items?: readonly ShellProfile[] }
    return Array.isArray(page.items) ? page.items : []
  } catch {
    return []
  }
}

/** How long a confirmed shell list is reused: the shells a host offers change rarely. */
const SHELL_PROFILES_TTL_MS = 5 * 60_000

type CachedProfiles = { at: number; profiles: Promise<readonly ShellProfile[]> }
const profileCaches = new WeakMap<object, Map<string, CachedProfiles>>()

/**
 * The host's shell profiles, read once per runtime and scope and shared by every
 * terminal pane (each pane used to read them on every mount). An empty answer
 * (a failed or refused read) is not kept, so the next pane asks again.
 */
export function cachedShellProfiles(options: {
  runtime: object
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  now?: () => number
}): Promise<readonly ShellProfile[]> {
  const now = options.now ?? Date.now
  let cache = profileCaches.get(options.runtime)
  if (!cache) {
    cache = new Map()
    profileCaches.set(options.runtime, cache)
  }
  const { scope } = options
  const key = `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}`
  const known = cache.get(key)
  if (known && now() - known.at < SHELL_PROFILES_TTL_MS) return known.profiles
  const entry: CachedProfiles = {
    at: now(),
    profiles: listShellProfiles({ execute: options.execute, scope }),
  }
  cache.set(key, entry)
  const owner = cache
  void entry.profiles.then((profiles) => {
    if (profiles.length === 0 && owner.get(key) === entry) owner.delete(key)
  })
  return entry.profiles
}
