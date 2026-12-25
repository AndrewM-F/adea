export type MessagingActivity =
  | 'waiting_for_pairing'
  | 'waiting_for_reply'
  | 'ready'
  | 'paused'
  | 'offline'
  | 'expired'
  | 'policy_blocked'
  | 'attachment_unsupported'
  | 'delivery_uncertain'
  | 'token_rejected'
  | 'polling_conflict'
  | 'rate_limited'
  | 'provider_refused'
  /** Slack or Discord: the bot lacks a scope or intent the gateway needs. */
  | 'missing_scopes'
  /** Discord: Public Bot is on, so anyone could add the bot. */
  | 'public_bot'
  /** The agent has no model to answer with. */
  | 'model_needed'
  /** This computer can no longer read the connection's record; it can only be disconnected. */
  | 'damaged'

/** The chat apps one shared gateway carries; each pairs, pauses and revokes on its own. */
export type MessagingProvider = 'telegram' | 'slack' | 'discord'

export type MessagingConnection = Readonly<{
  id: string
  provider: MessagingProvider
  /** The bot's name at the provider; empty while its record is `damaged`. */
  username: string
  /** Slack: the workspace the bot belongs to. */
  team?: string
  read: boolean
  post: boolean
  paired: boolean
  provedAt: number | null
  activity?: MessagingActivity
}>

export type MessagingConnections = Readonly<{
  bindings: readonly MessagingConnection[]
  /**
   * Providers this computer cannot run at all (no OS store for their tokens here), as opposed to
   * ones waiting on Octy's Pi host. Older hosts list only Slack and Discord, and only when they
   * predate them.
   */
  unsupported: readonly MessagingProvider[]
  telegramAvailable: boolean
  /** Whether each provider can be connected for this agent now; older hosts leave it out. */
  available?: Readonly<Record<MessagingProvider, boolean>>
}>

/** Slack needs its app-level token too, for Socket Mode; Discord and Telegram need the bot token. */
export type MessagingCredentials =
  | Readonly<{ provider: 'telegram'; token: string }>
  | Readonly<{ provider: 'slack'; token: string; appToken: string }>
  | Readonly<{ provider: 'discord'; token: string }>

/**
 * A pairing in progress. Telegram gives a start link; Slack and Discord give a code the person
 * sends to the bot in a direct message (Discord also links the bot's profile, and where to add the
 * bot to a server first; older hosts leave `invite` out).
 */
export type MessagingPairing = Readonly<{
  id: string
  link: string | null
  code?: string
  invite?: string | null
}>

export type MessagingConnectionsService = Readonly<{
  list: (agentId: string) => Promise<MessagingConnections>
  connect: (agentId: string, token: string) => Promise<Readonly<{ id: string; link: string }>>
  /** Any provider; `connect` stays the Telegram shorthand. */
  pair?: (agentId: string, credentials: MessagingCredentials) => Promise<MessagingPairing>
  /** A new link or code for a bot that isn't paired yet; older hosts refuse it. */
  renew?: (agentId: string, id: string) => Promise<MessagingPairing>
  configure: (agentId: string, id: string, read: boolean, post: boolean) => Promise<void>
  revoke: (agentId: string, id: string) => Promise<void>
}>
