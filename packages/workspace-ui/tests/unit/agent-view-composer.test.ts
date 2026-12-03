import { expect, test } from 'bun:test'

import { channelReadsUnread } from '../../src/conversation-read-state'
import { leadEffortLevel } from '../../src/lead-model-state'
import { nextOctyWelcome, OCTY_WELCOME_MESSAGES } from '../../src/new-conversation-model'

test('the lead reasoning level is always a real one: the pick, the workspace default, else Pi’s', () => {
  const levels = ['off', 'low', 'medium', 'high'] as const
  expect(leadEffortLevel(levels, 'high', 'low')).toBe('high')
  expect(leadEffortLevel(levels, undefined, 'low')).toBe('low')
  expect(leadEffortLevel(levels, undefined, undefined)).toBe('medium')
  // A level the model cannot run at is never shown.
  expect(leadEffortLevel(['low', 'high'], 'medium', 'xhigh')).toBe('low')
  expect(leadEffortLevel([], 'high', undefined)).toBeUndefined()
  expect(leadEffortLevel(undefined, 'high', undefined)).toBeUndefined()
})

test('Octy greets each new conversation in turn, without em-dashes', () => {
  expect(OCTY_WELCOME_MESSAGES.length).toBeGreaterThanOrEqual(8)
  for (const message of OCTY_WELCOME_MESSAGES) expect(message).not.toContain('—')
  const first = nextOctyWelcome(() => 0)
  const second = nextOctyWelcome(() => 0)
  expect(OCTY_WELCOME_MESSAGES).toContain(first)
  expect(second).not.toBe(first)
})

test('a conversation reads unread when marked so or with unread activity', () => {
  expect(channelReadsUnread(undefined)).toBe(false)
  expect(channelReadsUnread({ manuallyUnread: false, unread: false })).toBe(false)
  expect(channelReadsUnread({ manuallyUnread: true, unread: false })).toBe(true)
  expect(channelReadsUnread({ manuallyUnread: false, unread: true })).toBe(true)
})
