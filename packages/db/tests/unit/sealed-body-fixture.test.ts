import { describe, expect, test } from 'bun:test'

import { isSealedMessageBody } from '@adea-ai/types'

import { ciphertextOf, retryId, sealedBody, sealedPrompt, textOf } from '../fixtures/sealed-body'

// The integration suites seed every chat body through these helpers, so they must produce what
// Adea's write path accepts and read back exactly what they sealed.
describe('sealed body fixtures', () => {
  test('a body is sealed for the message id it names, in the shape Adea accepts', () => {
    const { id, bodySealed } = sealedBody('Hello')
    expect(isSealedMessageBody(bodySealed)).toBe(true)
    expect(bodySealed).toMatchObject({ messageId: id, field: 'body', ckv: 1 })
    const fixed = sealedBody('Hello', 'body', '00000000-0000-4000-8000-000000000001')
    expect(fixed.id).toBe('00000000-0000-4000-8000-000000000001')
    expect(fixed.bodySealed.messageId).toBe(fixed.id)
  })

  test('a prompt is sealed for the prompt field', () => {
    const prompt = sealedPrompt('Plan the launch', '00000000-0000-4000-8000-000000000002')
    expect(isSealedMessageBody(prompt.bodySealed)).toBe(true)
    expect(prompt.bodySealed).toMatchObject({
      field: 'prompt',
      messageId: '00000000-0000-4000-8000-000000000002',
    })
  })

  test('the sealed text reads back, and a message without a seal reads as none', () => {
    const { bodySealed } = sealedBody('Round trip ✓')
    expect(textOf({ bodySealed })).toBe('Round trip ✓')
    expect(bodySealed.ciphertext).toBe(ciphertextOf('Round trip ✓'))
    expect(textOf({ bodySealed: null })).toBeUndefined()
    expect(textOf({})).toBeUndefined()
  })

  test('a retry id is a stable v4-shaped uuid for the same parts, and differs for others', () => {
    const first = retryId('workspace', 'turn-1')
    expect(first).toBe(retryId('workspace', 'turn-1'))
    expect(first).not.toBe(retryId('workspace', 'turn-2'))
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})
