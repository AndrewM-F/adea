import type { SealedMessageBody } from '@adea-ai/types'

/**
 * A lead answer as a machine seals it. Adea stores the ciphertext without opening it, so the
 * fixture only needs a well-formed seal; the text is carried as the ciphertext's bytes.
 */
export function sealedAnswer(text: string): Readonly<{ bodySealed: SealedMessageBody }> {
  return {
    bodySealed: {
      workspaceId: 'ws_fixture',
      messageId: 'msg_fixture',
      field: 'answer',
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: Buffer.from(text).toString('base64url'),
    },
  }
}
