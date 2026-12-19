export type { MessagingActivity } from '@adea-ai/api-client'

/** The chat apps one shared gateway carries. Each is enabled, paused and revoked on its own. */
type MessagingProvider = 'telegram' | 'slack' | 'discord'
export type ChannelProvider = Exclude<MessagingProvider, 'telegram'>

/**
 * A Telegram bot paired to one private chat. This is the shape saved before Slack and Discord
 * existed; stored rows keep it unchanged, so a valid pairing never needs to be made again.
 */
export type TelegramBinding = Readonly<{
  id: string
  provider: 'telegram'
  workspaceId: string
  agentId: string
  botId: number
  username: string
  chatId: number | null
  senderId: number | null
  read: boolean
  post: boolean
  pairingDigest: string | null
  createdAt: number
  acceptAfter?: number
  lastMessageId: number
  provedAt: number | null
}>

/**
 * A Slack or Discord bot paired to one direct-message conversation with one person. Provider IDs
 * are strings (Slack `ts`, Discord snowflakes); none of them is treated as a universal order.
 */
export type ChannelBinding = Readonly<{
  id: string
  provider: ChannelProvider
  workspaceId: string
  agentId: string
  /** The bot's own identity at the provider, checked again each time the gateway starts. */
  account: Readonly<{ id: string; name: string }>
  /** Slack: the workspace (team) the bot belongs to. Events from any other team fail closed. */
  teamId: string | null
  teamName: string | null
  /** The one authorized conversation and the one person in it, set by pairing. */
  conversationId: string | null
  senderId: string | null
  read: boolean
  post: boolean
  pairingDigest: string | null
  createdAt: number
  acceptAfter?: number
  /** Bumped whenever the authorized destination changes; a reply is sent only at its admitted revision. */
  revision: number
  /** Where catch-up after a restart starts: the last message this gateway settled. */
  cursor: string | null
  provedAt: number | null
}>

export type MessagingBinding = TelegramBinding | ChannelBinding

export type MessagingReceipt = Readonly<{
  bindingId: string
  messageId: number
  state: 'received' | 'sending'
}>

/**
 * One inbound text event, normalized. Delivery (`eventId`, retried by the provider) is kept apart
 * from message identity (`messageId`, the dedupe key) and from routing (conversation, sender,
 * thread). Text never decides who may talk to the agent.
 */
export type ChannelEvent = Readonly<{
  provider: ChannelProvider
  /** Slack `event_id`; absent for Discord and for messages read back after a restart. */
  eventId: string | null
  messageId: string
  /** Slack: the team the event came from. */
  teamId: string | null
  conversationId: string
  senderId: string
  /** Slack thread root when the person wrote in a thread; replies go back to it. */
  threadId: string | null
  sentAt: number
  /** Plain text only; absent when the message carried an attachment or nothing readable. */
  text?: string
}>

/** The persisted gateway record of one admitted event, and of the one reply it may produce. */
export type ChannelDelivery = Readonly<{
  bindingId: string
  messageId: string
  eventId: string | null
  conversationId: string
  senderId: string
  replyTarget: string | null
  bindingRevision: number
  state: 'received' | 'sending' | 'sent' | 'settled'
  admittedAt: number
}>
