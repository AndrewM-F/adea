import type { SealedMessageBody } from '@adea-ai/types'
import {
  openContent,
  sealContent,
  type ContentKey,
  type ContentSeal,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type { createRelaySession } from './relay-session.js'

/** Opened bodies remembered per session: several conversations' loaded history. */
const OPENED_BODY_LIMIT = 2000

function sameSeal(left: SealedMessageBody, right: SealedMessageBody) {
  return (
    left.workspaceId === right.workspaceId &&
    left.messageId === right.messageId &&
    left.field === right.field &&
    left.ckv === right.ckv &&
    left.nonce === right.nonce &&
    left.ciphertext === right.ciphertext
  )
}

/**
 * This session's end of conversation content: it seals every message body it writes and opens
 * the bodies Adea stores sealed. Keys are the content key versions the primary device
 * wrapped to this session; they never leave it, and Adea never holds one.
 */
export function createRelayContent(options: {
  session: Pick<ReturnType<typeof createRelaySession>, 'contentKeys'>
  /** The Control Plane workspace, which every seal is bound to. */
  workspaceId: string
}) {
  let keys: Promise<readonly ContentKey[]> | undefined
  const load = (refresh = false) => {
    if (!keys || refresh)
      keys = options.session.contentKeys().catch((error: unknown) => {
        keys = undefined
        throw error
      })
    return keys
  }
  async function key(ckv?: number) {
    const find = (list: readonly ContentKey[]) =>
      ckv === undefined ? list[0] : list.find((candidate) => candidate.ckv === ckv)
    // A version newer than the ones held arrives with the next read of this session's wraps.
    const found = find(await load()) ?? find(await load(true))
    if (!found) throw new Error('RELAY_CONTENT_KEY_UNAVAILABLE')
    return found
  }
  // Bodies already opened, by seal. A seal always opens to the same text, and a
  // message page lists the same messages on every refresh, so each is decrypted
  // once. A hit must match the whole seal (binding, nonce, ciphertext): anything
  // else, such as a ciphertext presented for another message, is opened afresh and
  // refused by its authentication. Bounded; the least recently read goes first.
  const opened = new Map<string, Readonly<{ body: SealedMessageBody; text: Promise<string> }>>()
  async function sealField(
    messageId: string,
    field: string,
    plaintext: string
  ): Promise<ContentSeal> {
    const current = await key()
    return sealContent(current, { workspaceId: options.workspaceId, messageId, field }, plaintext)
  }
  return {
    /**
     * Seals a message body for the message id the session chose for it: an Octy prompt as
     * `prompt`, any other message as `body`.
     */
    async seal(
      messageId: string,
      field: 'body' | 'prompt',
      text: string
    ): Promise<SealedMessageBody> {
      const binding = { workspaceId: options.workspaceId, messageId, field }
      return { ...binding, ...(await sealField(messageId, field, text)) }
    },
    /**
     * Seals one field of a message for the machine under the newest content key, such as the
     * answers to a lead turn's question (`answers:<requestId>`); the binding is this workspace's.
     */
    sealField,
    /**
     * Seals a text Adea stores for this workspace outside a message, such as a fact an Agent keeps
     * (`agent-memory`), bound to the id the session chose for it.
     */
    async sealRecord<F extends string>(
      recordId: string,
      field: F,
      text: string
    ): Promise<
      Readonly<{
        workspaceId: string
        messageId: string
        field: F
        ckv: number
        nonce: string
        ciphertext: string
      }>
    > {
      return {
        workspaceId: options.workspaceId,
        messageId: recordId,
        field,
        ...(await sealField(recordId, field, text)),
      }
    },
    /** Opens a body Adea stores sealed; it must be bound to this workspace. */
    async open(body: SealedMessageBody): Promise<string> {
      if (body.workspaceId !== options.workspaceId) throw new Error('RELAY_CONTENT_FOREIGN')
      const cacheKey = `${body.ckv}:${body.nonce}`
      const hit = opened.get(cacheKey)
      if (hit && sameSeal(hit.body, body)) {
        opened.delete(cacheKey)
        opened.set(cacheKey, hit)
        return hit.text
      }
      const { ckv, nonce, ciphertext, ...binding } = body
      const text = (async () => openContent(await key(ckv), binding, { ckv, nonce, ciphertext }))()
      const entry = { body: { ...body }, text }
      opened.delete(cacheKey)
      opened.set(cacheKey, entry)
      while (opened.size > OPENED_BODY_LIMIT) opened.delete(opened.keys().next().value!)
      // A seal that does not open is not remembered.
      text.catch(() => {
        if (opened.get(cacheKey) === entry) opened.delete(cacheKey)
      })
      return text
    },
    /**
     * Opens a seal the machine made for one field of a message that Adea never stores, such as a
     * page of a lead turn's events (`events:<firstSeq>`); the binding is this workspace's.
     */
    async openField(messageId: string, field: string, seal: ContentSeal): Promise<string> {
      const { ckv, nonce, ciphertext } = seal
      return openContent(
        await key(ckv),
        { workspaceId: options.workspaceId, messageId, field },
        { ckv, nonce, ciphertext }
      )
    },
  }
}
