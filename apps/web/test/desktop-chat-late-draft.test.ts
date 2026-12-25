// A message is on its way when the person opens another chat. Its text must be cleared from the
// session it was sent from, or it is there on return, ready to be sent a second time. The chat now
// open must not be replaced by the one that was left.
import { expect, test } from 'bun:test'

import { chatDraftScopeKey } from '../../../packages/dev-view/src/chat/draft'
import { createUnavailableDevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import {
  createDesktopChatDraftChangeHandler,
  createDesktopChatLifecycleFence,
  createDesktopChatModelHost,
} from '../src/lib/desktop-chat-host'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const OTHER_SCOPE: Scope = { ...SCOPE, workspaceId: '00000000-0000-4000-8000-000000000012' }
const SESSION: RuntimeSession = {
  id: '00000000-0000-4000-8000-000000000010',
  scope: SCOPE,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
}
const observedAt = '2026-09-22T10:00:00.000Z'
const EMPTY = { text: '', blocks: [] }

/** The chat of a session whose message is still on its way. */
async function sending(text: string) {
  const host = createDesktopChatModelHost({
    ...createUnavailableDevRuntimeService(),
    execute: async (command: { operation: string }) =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: 'request-1',
        ok: true,
        value: {
          items:
            command.operation === 'dev.project.list'
              ? [
                  {
                    id: 'project-1',
                    scope: SCOPE,
                    repoIds: ['repo-1'],
                    lifecycle: 'ready',
                    version: 1,
                  },
                ]
              : command.operation === 'dev.session.list'
                ? [SESSION]
                : [],
          observedAt,
        },
        observedAt,
      }) as never,
  })
  await host.get(SCOPE).list()
  const lifecycle = createDesktopChatLifecycleFence()
  const drawn: string[] = []
  const announced: string[] = []
  host.subscribeDrafts((id) => void announced.push(id))
  const change = createDesktopChatDraftChangeHandler({
    scope: SCOPE,
    modelHost: host,
    lifecycle,
    request: lifecycle.begin(),
    onConversationChange: (next) => drawn.push(next.draft),
  })
  const identity = {
    runtimeSessionId: SESSION.id,
    generation: SESSION.generation,
    scopeKey: chatDraftScopeKey(SCOPE),
  }
  change(text, identity)
  const revision = host.draftRevision(SCOPE, SESSION.id)
  return {
    host,
    drawn,
    announced,
    openAnotherChat: () => void lifecycle.begin(),
    sent: () => change(EMPTY, identity, revision),
    draft: () => host.get(SCOPE).project().conversations[0]?.draft,
  }
}

test('a message sent from a chat that was left is cleared there, and the open chat stays', async () => {
  const chat = await sending('run the tests')
  chat.openAnotherChat()
  chat.sent()
  expect(chat.draft()).toBe('')
  expect(chat.drawn).toEqual(['run the tests'])
})

test('a session that was left and opened again is told its text went', async () => {
  const chat = await sending('run the tests')
  expect(chat.announced).toEqual([])
  chat.openAnotherChat()
  chat.openAnotherChat()
  chat.sent()
  expect(chat.announced).toEqual([SESSION.id])
})

test('text written since, in another visit to that session, is kept', async () => {
  const chat = await sending('run the tests')
  chat.openAnotherChat()
  chat.host.get(SCOPE).setDraft(SESSION.id, 'then lint')
  chat.sent()
  expect(chat.draft()).toBe('then lint')
})

test('after a move to another workspace the late clear changes nothing there', async () => {
  const chat = await sending('run the tests')
  chat.openAnotherChat()
  const other = chat.host.get(OTHER_SCOPE)
  chat.sent()
  expect(chat.host.get(OTHER_SCOPE)).toBe(other)
  expect(chat.announced).toEqual([])
  expect(chat.drawn).toEqual(['run the tests'])
})
