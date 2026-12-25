import type { SealedMessageBody } from '@adea-ai/types'
import type { ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'

/** Opened bodies remembered per session: several conversations' loaded history. */
const OPENED_BODY_LIMIT = 2000

type Sealed = ContentSeal & Readonly<{ workspaceId: string; messageId: string; field: string }>

function sameSeal(left: Sealed, right: Sealed) {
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
 * Remembers bodies already opened, by seal. A seal always opens to the same text, and a
 * message page lists the same messages on every refresh, so each is opened
 * once. A hit must match the whole seal (binding, nonce, ciphertext): anything
 * else, such as a ciphertext presented for another message, is opened afresh and
 * refused by its authentication. Bounded; the least recently read goes first.
 */
export function rememberOpened(open: (body: SealedMessageBody) => Promise<string>) {
  return remember(open)
}

/** The same for a text sealed for a record, such as a conversation's title. */
export function rememberRecords(
  open: (recordId: string, field: string, seal: ContentSeal) => Promise<string>
) {
  const read = remember((sealed: Sealed) => open(sealed.messageId, sealed.field, sealed))
  return (recordId: string, field: string, { ckv, nonce, ciphertext }: ContentSeal) =>
    read({ workspaceId: '', messageId: recordId, field, ckv, nonce, ciphertext })
}

function remember<S extends Sealed>(open: (body: S) => Promise<string>) {
  const opened = new Map<string, Readonly<{ body: S; text: Promise<string> }>>()
  return (body: S): Promise<string> => {
    const cacheKey = `${body.ckv}:${body.nonce}`
    const hit = opened.get(cacheKey)
    if (hit && sameSeal(hit.body, body)) {
      opened.delete(cacheKey)
      opened.set(cacheKey, hit)
      return hit.text
    }
    const text = open(body)
    const entry = { body: { ...body }, text }
    opened.delete(cacheKey)
    opened.set(cacheKey, entry)
    while (opened.size > OPENED_BODY_LIMIT) opened.delete(opened.keys().next().value!)
    // A seal that does not open is not remembered.
    text.catch(() => {
      if (opened.get(cacheKey) === entry) opened.delete(cacheKey)
    })
    return text
  }
}
