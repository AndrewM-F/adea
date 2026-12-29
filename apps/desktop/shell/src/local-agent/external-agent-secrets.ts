// The keys of the links to agents that live with a provider: each link's reply key, the connection key
// its agent signs in with and, for a Grok Bot, its routine's webhook. They are text of any length, so they never go through the vault's key
// store, which holds 32-byte keys only and refuses everything else.
import { createPlatformKeychainPort, type DesktopAuthKeychainPort } from '../desktop-auth-store'
import type { KeyringProblem } from '../dev-runtime/vault'
import type { ExternalAgentRelayOptions } from './external-agents'
import { createMessagingTokenStore } from './messaging/token-store'

/** The account every link's own keys are stored under where the keyring is read at boot. */
export const EXTERNAL_AGENT_KEYS_ACCOUNT = 'external-agent-keys'

/** Connection keys have an item of their own, so they never take the room a link needs to work. */
const CONNECTION_KEYS_ACCOUNT = 'external-agent-connection-keys'

/** Every account the keyring has to be read for at boot. */
export const EXTERNAL_AGENT_ACCOUNTS = [EXTERNAL_AGENT_KEYS_ACCOUNT, CONNECTION_KEYS_ACCOUNT]

/** Windows' Credential Manager holds at most 2,560 bytes in one item. */
const WINDOWS_ITEM_MAX_BYTES = 2_560

export type ExternalAgentSecretStore = ExternalAgentRelayOptions['secrets']

/** Two keyring items holding every link's keys; a write that would not fit is refused whole. */
export function externalAgentKeysInItems(
  port: DesktopAuthKeychainPort,
  maxBytes: number = Number.POSITIVE_INFINITY
): ExternalAgentSecretStore {
  const bounded: DesktopAuthKeychainPort = {
    get: (account) => port.get(account),
    delete: (account) => port.delete(account),
    set(account, value) {
      if (Buffer.byteLength(value, 'utf8') > maxBytes)
        throw new Error('the credential store has no room for another linked agent')
      port.set(account, value)
    },
    flushed: async () => port.flushed?.(),
  }
  const linkKeys = createMessagingTokenStore(bounded, EXTERNAL_AGENT_KEYS_ACCOUNT)
  const connectionKeys = createMessagingTokenStore(bounded, CONNECTION_KEYS_ACCOUNT)
  const holding = (account: string) => (account.endsWith(':connector') ? connectionKeys : linkKeys)
  return {
    get: (account) => holding(account).get(account),
    set: (account, value) => holding(account).set(account, value),
    delete: (account) => holding(account).delete(account),
    // Each forgets what was not written, so both are asked at once, before either throws.
    flushed: async () => void (await Promise.all([linkKeys.flushed(), connectionKeys.flushed()])),
  }
}

/**
 * This machine's store: one Keychain item per key on macOS, two keyring items for all of them on
 * Linux and Windows (Bun.secrets reads only accounts declared at boot). With no keyring to answer,
 * every write is refused and nothing is linked.
 */
export async function createExternalAgentSecrets(
  service: string,
  log: (line: string) => void,
  keyringProblem?: KeyringProblem | null
): Promise<ExternalAgentSecretStore> {
  const port = await createPlatformKeychainPort({
    service,
    keyringProblem,
    accounts: EXTERNAL_AGENT_ACCOUNTS,
    onWriteFailure: (problem) =>
      log(`external agents: the OS keyring refused a key write (${problem})`),
  })
  if (process.platform === 'darwin') return port
  if (port.problem !== null) {
    log(`external agents: the OS keyring is unavailable (${port.problem})`)
    return port
  }
  return externalAgentKeysInItems(
    port,
    process.platform === 'win32' ? WINDOWS_ITEM_MAX_BYTES : undefined
  )
}
