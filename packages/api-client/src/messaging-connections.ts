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

export type MessagingConnection = Readonly<{
  id: string
  provider: 'telegram'
  username: string
  read: boolean
  post: boolean
  paired: boolean
  provedAt: number | null
  activity?: MessagingActivity
}>

export type MessagingConnections = Readonly<{
  bindings: readonly MessagingConnection[]
  unsupported: readonly ('slack' | 'discord')[]
  telegramAvailable: boolean
}>

export type MessagingConnectionsService = Readonly<{
  list: (agentId: string) => Promise<MessagingConnections>
  connect: (agentId: string, token: string) => Promise<Readonly<{ id: string; link: string }>>
  configure: (agentId: string, id: string, read: boolean, post: boolean) => Promise<void>
  revoke: (agentId: string, id: string) => Promise<void>
}>
