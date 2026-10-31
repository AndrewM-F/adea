import type { AgentHqApiClient } from '../../src/index'

/** A seal whose ciphertext is the text's bytes, so a test can read what was sealed. */
export const sealed = (messageId: string, text: string, field: 'body' | 'prompt' = 'prompt') => ({
  workspaceId: 'wsp',
  messageId,
  field,
  ckv: 1,
  nonce: 'n'.repeat(16),
  ciphertext: Buffer.from(text).toString('base64url'),
})

/** A workspace content key that seals and opens with the fixture's seal. */
export const machineContent = {
  seal: async (messageId: string, field: 'body' | 'prompt', text: string) =>
    sealed(messageId, text, field),
  open: async (body: { ciphertext: string }) =>
    Buffer.from(body.ciphertext, 'base64url').toString(),
} as unknown as Parameters<AgentHqApiClient['useMachineContent']>[1]
