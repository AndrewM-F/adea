import { createHash, randomUUID } from 'node:crypto'

import type { SealedMessageBody } from '@adea-ai/types'

/**
 * A chat body as a session sends it: sealed for the message id it chose. Adea stores it unopened,
 * so the fixture's ciphertext is the text's bytes and a test can read back what was sent.
 */
export function sealedBody(
  text: string,
  field: SealedMessageBody['field'] = 'body',
  id: string = randomUUID()
): { id: string; bodySealed: SealedMessageBody } {
  return {
    id,
    bodySealed: {
      workspaceId: 'cp-workspace',
      messageId: id,
      field,
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: Buffer.from(text).toString('base64url'),
    },
  }
}

/** A lead prompt as a session sends it: sealed for the message's prompt field. */
export const sealedPrompt = (text: string, id?: string) => sealedBody(text, 'prompt', id)

/** The text a fixture-sealed body carries; undefined for a message with no sealed body. */
export function textOf(
  message: Readonly<{ bodySealed?: Readonly<{ ciphertext: string }> | null }>
): string | undefined {
  return message.bodySealed
    ? Buffer.from(message.bodySealed.ciphertext, 'base64url').toString()
    : undefined
}

/** The ciphertext the fixture seals a text as, for matching a stored or listed seal. */
export const ciphertextOf = (text: string) => Buffer.from(text).toString('base64url')

/**
 * A message id fixed by its parts, for a sender that retries: a retry resends the same seal for the
 * same message id, as a session's client does.
 */
export function retryId(...parts: string[]): string {
  const hex = createHash('sha256').update(parts.join(':')).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
