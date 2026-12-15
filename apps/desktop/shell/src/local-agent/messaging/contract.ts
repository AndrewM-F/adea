export type { MessagingActivity } from '@adea-ai/api-client'

export type MessagingBinding = Readonly<{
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

export type MessagingReceipt = Readonly<{
  bindingId: string
  messageId: number
  state: 'received' | 'sending'
}>
