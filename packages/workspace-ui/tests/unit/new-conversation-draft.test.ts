import { describe, expect, test } from 'bun:test'

import { newConversationDraftAfterStart } from '../../src/new-conversation-model'

describe('new-conversation draft after a start', () => {
  test('clears only the sent text in the workspace the start began in', () => {
    expect(newConversationDraftAfterStart(true, 'Plan the launch ', 'Plan the launch')).toBe('')
  })

  test('a start that lost its workspace leaves the draft now shown untouched', () => {
    // Started in A, switched to B and typed there before A's request finished.
    expect(newConversationDraftAfterStart(false, 'Draft typed in B', 'Plan the launch')).toBe(
      undefined
    )
    expect(newConversationDraftAfterStart(false, 'Plan the launch', 'Plan the launch')).toBe(
      undefined
    )
  })

  test('text typed since the send stays', () => {
    expect(newConversationDraftAfterStart(true, 'Something else', 'Plan the launch')).toBe(
      undefined
    )
  })
})
