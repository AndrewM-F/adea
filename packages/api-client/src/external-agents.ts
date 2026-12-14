// External durable agents (#387): the contract between the person's device, Adea's relay and the
// provider's agent (a Grok Bot, an OpenAI dot). The agent answers by calling Adea's MCP tool
// `reply` with the claim it was handed; the relay seals the reply to the device at once, so a reply
// is never kept readable on the server. The chat, its transcript and the participant stay on the
// device; the relay keeps only the link, a claim hash per message and sealed replies until taken.
import { Aes128Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core'

export type ExternalAgentProvider = 'grok_bot' | 'openai_dot'
export type ExternalAgentConnectionState = 'pending' | 'ready' | 'revoked'
export type ExternalAgentDeliveryState = 'queued' | 'sent' | 'failed' | 'answered' | 'cancelled'
export type ExternalAgentDeliveryPurpose = 'message' | 'ping'

/**
 * What a provider can do, which the chat shows as it is (never better). Both providers keep one
 * native memory per agent across every chat it is in, so `sharedContext` is true for both.
 */
export type ExternalAgentCapabilities = Readonly<{
  sharedContext: boolean
  progress: boolean
  cancel: boolean
  multipleAgents: boolean
  replyNeedsApproval: boolean
  /** How the provider is reached for a new message. */
  inbound: 'device_webhook' | 'mcp_events'
}>

export const EXTERNAL_AGENT_CAPABILITIES: Readonly<
  Record<ExternalAgentProvider, ExternalAgentCapabilities>
> = Object.freeze({
  grok_bot: Object.freeze({
    sharedContext: true,
    progress: false,
    cancel: false,
    multipleAgents: true,
    replyNeedsApproval: true,
    inbound: 'device_webhook',
  }),
  openai_dot: Object.freeze({
    sharedContext: true,
    progress: false,
    cancel: false,
    multipleAgents: true,
    replyNeedsApproval: true,
    inbound: 'mcp_events',
  }),
})

export type ApiExternalAgentConnection = Readonly<{
  id: string
  provider: ExternalAgentProvider
  state: ExternalAgentConnectionState
  label: string
  createdAt: string
  readyAt: string | null
  revokedAt: string | null
}>

export type ApiExternalAgentConnectionCreateInput = Readonly<{
  provider: ExternalAgentProvider
  label: string
  /** The device's X25519 public key, base64url (32 bytes); every reply is sealed to it. */
  recipientKey: string
}>

/** The token is shown once, for the person to paste into the provider; only its hash is kept. */
export type ApiExternalAgentConnectionCreated = Readonly<{
  connection: ApiExternalAgentConnection
  token: string
  mcpUrl: string
}>

export type ApiExternalAgentDeliveryInput = Readonly<{
  deliveryKey: string
  purpose: ExternalAgentDeliveryPurpose
  conversationRef: string
  /** SHA-256 (hex) of the claim the device hands the agent; the claim itself stays on the device. */
  claimDigest: string
  /** After this many seconds a reply is late (it still lands). At most a day. */
  answerWithinSeconds: number
}>

export type ApiExternalAgentDelivery = Readonly<{
  deliveryKey: string
  purpose: ExternalAgentDeliveryPurpose
  conversationRef: string
  state: ExternalAgentDeliveryState
  failureCode: string | null
  answerDueAt: string
  claimExpiresAt: string
}>

export type ExternalAgentSeal = Readonly<{ enc: string; ciphertext: string }>

export type ApiExternalAgentReply = Readonly<{
  id: string
  deliveryKey: string
  purpose: ExternalAgentDeliveryPurpose
  conversationRef: string
  replyId: string
  sealed: ExternalAgentSeal
  late: boolean
  createdAt: string
}>

/** The plaintext inside a sealed reply. */
export type ExternalAgentReplyPlaintext = Readonly<{
  schemaVersion: 'external-agent-reply/v1'
  text: string
  replyId: string
  receivedAt: string
}>

export const EXTERNAL_AGENT_LABEL_MAX_CHARS = 80
export const EXTERNAL_AGENT_REPLY_MAX_CHARS = 32_000
/** A claim is good for this long after it is handed out; a reply after its due time reads late. */
export const EXTERNAL_AGENT_CLAIM_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
export const EXTERNAL_AGENT_ANSWER_WITHIN_MAX_SECONDS = 24 * 60 * 60

export const EXTERNAL_AGENT_DELIVERY_KEY = /^[A-Za-z0-9._:-]{1,128}$/
export const EXTERNAL_AGENT_REPLY_ID = /^[A-Za-z0-9._:-]{1,128}$/
export const EXTERNAL_AGENT_CONVERSATION_REF = /^conv_[a-f0-9]{64}$/
export const EXTERNAL_AGENT_CLAIM = /^xac_[A-Za-z0-9_-]{43}$/
export const EXTERNAL_AGENT_TOKEN = /^xat_[A-Za-z0-9_-]{43}$/
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/
const HEX_64 = /^[0-9a-f]{64}$/

export function isExternalAgentProvider(value: unknown): value is ExternalAgentProvider {
  return value === 'grok_bot' || value === 'openai_dot'
}
export function isExternalAgentRecipientKey(value: unknown): value is string {
  return typeof value === 'string' && BASE64URL_32.test(value)
}
export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX_64.test(value)
}

function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function randomToken(prefix: string): string {
  return `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`
}

/** A connector token for one link: what the provider presents as its bearer. */
export function newExternalAgentToken(): string {
  return randomToken('xat_')
}

/** A claim for one delivery: handed to the agent with the message, and back with its reply. */
export function newExternalAgentClaim(): string {
  return randomToken('xac_')
}

/** SHA-256 hex of a token or claim, which is all the relay keeps of either. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  )
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * The provider-neutral reference of a chat, the same one the Pi host keys its session on (#386):
 * `conv_` and the SHA-256 of the workspace and channel.
 */
export async function externalAgentConversationRef(
  workspaceId: string,
  channelId: string
): Promise<string> {
  return `conv_${await sha256Hex(`adea-conversation:${workspaceId}:${channelId}`)}`
}

// RFC 9180 HPKE, base mode: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM.
const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
})
const SEAL_INFO = new TextEncoder().encode('adea external-agent-reply v1')

function sealAad(connectionId: string, deliveryKey: string, replyId: string) {
  return new TextEncoder().encode(
    `external-agent-reply/v1\n${connectionId}\n${deliveryKey}\n${replyId}`
  )
}

/** A device key pair for one link: the private half never leaves the device. */
export async function newExternalAgentRecipientKeyPair(): Promise<
  Readonly<{ publicKey: string; privateKey: string }>
> {
  const pair = await suite.kem.generateKeyPair()
  return {
    publicKey: base64url(new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey))),
    privateKey: base64url(new Uint8Array(await suite.kem.serializePrivateKey(pair.privateKey))),
  }
}

/** Seals one reply to the link's device key, bound to the link, the delivery and the reply id. */
export async function sealExternalAgentReply(
  input: Readonly<{
    recipientKey: string
    connectionId: string
    deliveryKey: string
    reply: ExternalAgentReplyPlaintext
  }>
): Promise<ExternalAgentSeal> {
  const recipientPublicKey = await suite.kem.deserializePublicKey(
    fromBase64url(input.recipientKey).buffer
  )
  const sender = await suite.createSenderContext({ recipientPublicKey, info: SEAL_INFO })
  const ciphertext = await sender.seal(
    new TextEncoder().encode(JSON.stringify(input.reply)).buffer as ArrayBuffer,
    sealAad(input.connectionId, input.deliveryKey, input.reply.replyId).buffer as ArrayBuffer
  )
  return {
    enc: base64url(new Uint8Array(sender.enc)),
    ciphertext: base64url(new Uint8Array(ciphertext)),
  }
}

/** Opens a reply on the device; anything that does not open, or is not a reply, is refused. */
export async function openExternalAgentReply(
  input: Readonly<{
    privateKey: string
    connectionId: string
    reply: Pick<ApiExternalAgentReply, 'deliveryKey' | 'replyId' | 'sealed'>
  }>
): Promise<ExternalAgentReplyPlaintext> {
  const recipientKey = await suite.kem.deserializePrivateKey(fromBase64url(input.privateKey).buffer)
  const recipient = await suite.createRecipientContext({
    recipientKey,
    enc: fromBase64url(input.reply.sealed.enc).buffer,
    info: SEAL_INFO,
  })
  const plaintext = await recipient.open(
    fromBase64url(input.reply.sealed.ciphertext).buffer,
    sealAad(input.connectionId, input.reply.deliveryKey, input.reply.replyId).buffer as ArrayBuffer
  )
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext))
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as Record<string, unknown>).schemaVersion !== 'external-agent-reply/v1' ||
    typeof (parsed as Record<string, unknown>).text !== 'string' ||
    (parsed as Record<string, unknown>).replyId !== input.reply.replyId ||
    typeof (parsed as Record<string, unknown>).receivedAt !== 'string'
  )
    throw new Error('EXTERNAL_AGENT_REPLY_INVALID')
  return parsed as ExternalAgentReplyPlaintext
}

/** The MCP tool the provider's agent calls to answer a message. */
export const EXTERNAL_AGENT_REPLY_TOOL = Object.freeze({
  name: 'reply',
  title: 'Reply in Adea',
  description:
    'Send your answer to the Adea chat that messaged you. Pass the claim exactly as it came with ' +
    'the message, your full answer as text, and a reply_id that is unique for this answer (repeat ' +
    'the same reply_id when you retry the same answer).',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      claim: Object.freeze({
        type: 'string',
        description: 'The claim that came with the message, starting with xac_.',
      }),
      text: Object.freeze({
        type: 'string',
        description: 'Your answer, in Markdown.',
        maxLength: EXTERNAL_AGENT_REPLY_MAX_CHARS,
      }),
      reply_id: Object.freeze({
        type: 'string',
        description:
          'A unique id for this answer: letters, digits, dot, dash, colon or underscore.',
      }),
    }),
    required: Object.freeze(['claim', 'text', 'reply_id']),
    additionalProperties: false,
  }),
  annotations: Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
})
