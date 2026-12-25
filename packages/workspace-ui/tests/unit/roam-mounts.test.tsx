import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamAgentMessagesOps } from '@adea-ai/types/roam/agent-messages'
import type { RoamInboxOps, RoamRequest } from '@adea-ai/types/roam/inbox'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamAgentMessagesView } = await import('../../src/roam/agent-messages-view')
const { RoamSessionRequests } = await import('../../src/roam/session-requests')
const { fakeRoam, settle } = await import('./roam-fake')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const text = () => document.body.textContent ?? ''

const question = (request: string, session: string, over: Partial<RoamRequest> = {}) =>
  ({
    request,
    type: 'question',
    detail: { kind: 'question', question: `Question ${request}`, choices: [] },
    workspace: 'w1',
    place: 'Payments',
    asker: 'Planner',
    description: '',
    why: '',
    raisedAt: 1,
    expiresAt: Date.now() + 3_600_000,
    canAnswer: true,
    canWithdraw: false,
    answered: false,
    declined: false,
    outcome: null,
    from: { session, conversation: '1' },
    ...over,
  }) satisfies RoamRequest

test('a conversation shows its own requests, then how the last one ended', async () => {
  let rows = [question('mine', 's1'), question('other', 's2')]
  const { roam, live } = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows }),
    'inbox.read': ({ request }) =>
      rows.find((row) => row.request === request) ??
      question(request, 's1', { outcome: { kind: 'resolved', at: 1, by: 'Ada', said: 'Yes' } }),
  })
  const changed = () => {
    for (const watch of live('inbox.watch')) watch.handlers.onEvent({ waiting: 1, more: false })
  }
  dispose = render(() => <RoamSessionRequests roam={roam} session="s1" />, document.body)
  await settle()
  expect(document.querySelector('section')).toBeNull()
  changed()
  await settle()
  changed()
  await settle()
  expect(text()).toContain('Question mine')
  expect(text()).not.toContain('Question other')

  rows = rows.slice(1)
  changed()
  await settle()
  expect(text()).toContain('Answered by Ada')
  dispose()
  dispose = undefined
  expect(live('inbox.watch')).toHaveLength(0)
})

test('the messages beside a conversation are read again when something happens in it', async () => {
  let messages = [{ entry: 1, from: { session: 's2', name: 'Planner' }, text: 'First' }]
  const { roam, made, live } = fakeRoam<RoamAgentMessagesOps & RoamSessionOps>({
    'agentMessages.inbox': () => ({ inbox: 'open', set: false, private: false }),
    'agentMessages.received': () => ({ messages }),
  })
  const touch = (touchedAt: number) => {
    for (const watch of live('sessions.list'))
      watch.handlers.onEvent({ sessions: [{ id: 's1', touchedAt }] })
  }
  dispose = render(
    () => <RoamAgentMessagesView roam={roam} session="s1" conversation="1" />,
    document.body
  )
  touch(1)
  await settle()
  expect(text()).toContain('First')
  messages = [{ entry: 2, from: { session: 's3', name: 'Tester' }, text: 'Second' }, ...messages]
  touch(2)
  await settle()
  expect(text()).toContain('Second')
  const reads = made.length
  touch(2)
  await settle()
  expect(made.length).toBe(reads)
})
