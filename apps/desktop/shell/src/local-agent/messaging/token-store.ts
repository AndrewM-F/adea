// Chat-app tokens, kept in the OS credential store under one fixed account.
//
// The macOS Keychain holds one item per binding, named by the binding id. The Secret Service
// (through Bun.secrets) is read at boot for a declared list of accounts, and a binding's id is only
// made when it is paired, so it cannot be declared up front. Here every token lives in a single
// item: a JSON map from binding id to that binding's stored credential. The map is read once at
// boot and kept in memory; each change writes the whole map back, in order. Nothing here ever
// reaches SQLite or a log.
import type { DesktopAuthKeychainPort } from '../../desktop-auth-store.ts'

/** The one account every chat-app token is stored under. */
export const MESSAGING_TOKENS_ACCOUNT = 'messaging-tokens'

export type MessagingTokenStore = Readonly<{
  get: (id: string) => string | undefined
  set: (id: string, token: string) => void
  delete: (id: string) => void
  /** Resolves once the credential store holds every change; rejects, and forgets them, if not. */
  flushed: () => Promise<void>
}>

/** The stored map, empty when the item is missing; undefined when what is there is damaged. */
function parseItem(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The messaging connector's token store over one credential-store account. `port` must already
 * hold the account (read at boot): it is read once here, never again, so a write still pending in
 * the port never blocks a read. Reads answer from memory; `flushed` tells whether the store took the
 * writes. A damaged item reads as no tokens and is never written
 * over, and an entry that is not a token is kept: either may hold what the other links still need.
 */
export function createMessagingTokenStore(
  port: DesktopAuthKeychainPort,
  account: string = MESSAGING_TOKENS_ACCOUNT
): MessagingTokenStore {
  const item = parseItem(port.get(account))
  let tokens = new Map<string, string>()
  const kept: Record<string, unknown> = {}
  for (const [id, token] of Object.entries(item ?? {}))
    if (typeof token === 'string' && token.length > 0) tokens.set(id, token)
    else kept[id] = token
  /** What the credential store is known to hold. */
  let held = new Map(tokens)
  /** Changes made, and how many of them `held` includes: waits may end out of order. */
  let changes = 0
  let heldChanges = 0
  // The port takes the whole map first; memory follows only once the port has accepted it.
  const save = (change: (entries: Map<string, unknown>) => void) => {
    if (!item) throw new Error('the credential store item is damaged')
    const next = new Map<string, unknown>([...Object.entries(kept), ...tokens])
    change(next)
    if (next.size === 0) port.delete(account)
    else port.set(account, JSON.stringify(Object.fromEntries(next)))
    changes += 1
  }
  return {
    get: (id) => tokens.get(id),
    set(id, token) {
      if (token.length === 0) throw new Error('a messaging token cannot be empty')
      save((entries) => entries.set(id, token))
      tokens.set(id, token)
    },
    delete(id) {
      if (!tokens.has(id)) return
      save((entries) => entries.delete(id))
      tokens.delete(id)
    },
    async flushed() {
      const written = new Map(tokens)
      const upTo = changes
      try {
        await port.flushed?.()
        if (upTo < heldChanges) return
        held = written
        heldChanges = upTo
      } catch (error) {
        tokens = new Map(held)
        throw error
      }
    },
  }
}
