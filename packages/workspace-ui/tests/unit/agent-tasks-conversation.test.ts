import { expect, test } from 'bun:test'

import { tasksConversationId } from '../../src/agent-tasks-layout'

test('Threads follows the selected conversation while it is shown', () => {
  expect(
    tasksConversationId({
      surface: 'conversation',
      newConversation: false,
      selectedChannelId: 'channel-open',
    })
  ).toBe('channel-open')
})

test('a new conversation has no threads, whatever stays selected underneath', () => {
  expect(
    tasksConversationId({
      surface: 'conversation',
      newConversation: true,
      selectedChannelId: 'channel-previous',
    })
  ).toBeNull()
})

test('a new conversation flag left over on another surface does not hide the selection', () => {
  expect(
    tasksConversationId({
      surface: 'agents',
      newConversation: true,
      selectedChannelId: 'channel-previous',
    })
  ).toBe('channel-previous')
})
