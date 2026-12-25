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

/** The stored map, or an empty one when the item is missing or not a map of strings. */
function parseTokens(raw: string | undefined): Map<string, string> {
  const tokens = new Map<string, string>()
  if (!raw) return tokens
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return tokens
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return tokens
  for (const [id, token] of Object.entries(parsed))
    if (typeof token === 'string' && token.length > 0) tokens.set(id, token)
  return tokens
}

/**
 * The messaging connector's token store over one credential-store account. `port` must already
 * hold the account (read at boot): it is read once here, never again, so a write still pending in
 * the port never blocks a read. Reads answer from memory; `flushed` tells whether the store took the
 * writes.
 */
export function createMessagingTokenStore(
  port: DesktopAuthKeychainPort,
  account: string = MESSAGING_TOKENS_ACCOUNT
): MessagingTokenStore {
  let tokens = parseTokens(port.get(account))
  /** What the credential store is known to hold. */
  let kept = tokens
  // The port takes the whole map first; memory follows only once the port has accepted it.
  const save = (next: Map<string, string>) => {
    if (next.size === 0) port.delete(account)
    else port.set(account, JSON.stringify(Object.fromEntries(next)))
    tokens = next
  }
  return {
    get: (id) => tokens.get(id),
    set(id, token) {
      if (token.length === 0) throw new Error('a messaging token cannot be empty')
      save(new Map(tokens).set(id, token))
    },
    delete(id) {
      if (!tokens.has(id)) return
      const next = new Map(tokens)
      next.delete(id)
      save(next)
    },
    async flushed() {
      const written = tokens
      try {
        await port.flushed?.()
        kept = written
      } catch (error) {
        tokens = kept
        throw error
      }
    },
  }
}
