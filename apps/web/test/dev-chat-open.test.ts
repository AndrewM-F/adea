// A switch, fork or comparison opens the conversation it made in the Dev view (adea#399).
import { expect, test } from 'bun:test'
import type { ChatConversation } from '@adea-ai/dev-view/chat'

import { showChatConversation } from '../src/lib/dev-chat-open'

const conversation = (runtimeSessionId: string) =>
  ({ runtimeSessionId, projectId: 'project-a' }) as unknown as ChatConversation

test('another session is opened through the Dev view; the chat’s own is only selected', () => {
  const opened: string[] = []
  const selected: string[] = []
  const target = {
    runtimeSessionId: 'session-a',
    openSession: (next: ChatConversation) => opened.push(next.runtimeSessionId),
  }
  const select = (next: ChatConversation) => selected.push(next.runtimeSessionId)
  showChatConversation(target, conversation('session-new'), select)
  showChatConversation(target, conversation('session-a'), select)
  expect(opened).toEqual(['session-new'])
  expect(selected).toEqual(['session-a'])
  // A host without the Dev view's opener still selects it.
  showChatConversation({ runtimeSessionId: 'session-a' }, conversation('session-b'), select)
  expect(selected).toEqual(['session-a', 'session-b'])
})
