import { randomUUID } from 'node:crypto'

import type { SealedMessageBody } from '@adea-ai/types'

/**
 * A chat body as a session sends it: sealed for a message id it chose. Adea stores it unopened, so
 * the fixture's ciphertext is the text's bytes and a test can read back what was sent.
 */
export function sealedBody(
  text: string,
  field: 'body' | 'prompt' = 'body'
): { messageId: string; bodySealed: SealedMessageBody } {
  const messageId = randomUUID()
  return {
    messageId,
    bodySealed: {
      workspaceId: 'cp-workspace',
      messageId,
      field,
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: Buffer.from(text).toString('base64url'),
    },
  }
}

/** The text a fixture-sealed body carries, or a stored plain text. */
export function textOf(
  message: Readonly<{
    bodyText?: string | null
    bodySealed?: Readonly<{ ciphertext: string }> | null
  }>
): string {
  return message.bodySealed
    ? Buffer.from(message.bodySealed.ciphertext, 'base64url').toString()
    : (message.bodyText ?? '')
}
