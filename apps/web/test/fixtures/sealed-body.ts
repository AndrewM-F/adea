import { randomUUID } from 'node:crypto'

import type { SealedMessageBody } from '@adea-ai/types'

/**
 * A message's sealed body as the database writers take it: the id the sender chose and the body
 * sealed for it. Adea stores it unopened, so the fixture's ciphertext is the text's bytes and a test
 * can read back what was sent.
 */
export function sealedMessage(
  text: string,
  field: 'body' | 'prompt' = 'body',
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

/** A chat body as a session posts it to a route: sealed for a message id it chose. */
export function sealedBody(
  text: string,
  field: 'body' | 'prompt' = 'body'
): { messageId: string; bodySealed: SealedMessageBody } {
  const { id, bodySealed } = sealedMessage(text, field)
  return { messageId: id, bodySealed }
}

/** The text a fixture-sealed body carries; empty for a message with no sealed body. */
export function textOf(
  message: Readonly<{ bodySealed?: Readonly<{ ciphertext: string }> | null }>
): string {
  return message.bodySealed
    ? Buffer.from(message.bodySealed.ciphertext, 'base64url').toString()
    : ''
}

/** The ciphertext the fixture seals a text as, for looking for it in stored or exported rows. */
export const ciphertextOf = (text: string) => Buffer.from(text).toString('base64url')
