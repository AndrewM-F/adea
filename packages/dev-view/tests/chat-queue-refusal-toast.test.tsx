// A message the queue refuses is said once. The composer and the queue both toasted the reason, so
// one press showed the same sentence twice. The DOM is registered before the components load.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { ChatComposer } = await import('../src/chat/chat-composer')
const { createFollowUpsBinding } = await import('../src/chat/chat-follow-ups')
const { ChatRuntimeError } = await import('../src/chat/model')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const REASON = 'The queue is closed for this session.'
const identity = { runtimeSessionId: 'session-a', generation: 1 }
const conversation = {
  ...identity,
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'active',
  archived: false,
  projection: 'chat',
  version: 1,
  draft: 'Also run the tests',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
}

test('a refused Queue shows its reason once per press and keeps the draft', async () => {
  const errors = spyOn(toast, 'error')
  let asked = 0
  const port = {
    read: async () => ({
      schemaVersion: 1,
      ...identity,
      version: 1,
      delivery: 'busy',
      items: [],
    }),
    enqueue: async () => {
      asked += 1
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: REASON,
      } as never)
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => {
    const followUps = createFollowUpsBinding({ port: port as never, identity })
    return (
      <ChatComposer
        conversation={conversation as never}
        authority="chat"
        connected
        busy
        awaitingApproval={false}
        followUps={followUps}
        onSend={async () => {}}
        createPasteBlockId={() => 'paste-1'}
      />
    )
  }, host)
  const queue = () => host.querySelector<HTMLButtonElement>('button[aria-label="Queue"]')
  const shown = () => errors.mock.calls.filter(([title]) => title === REASON).length
  try {
    for (const press of [1, 2]) {
      await until(() => queue() !== null && !queue()!.disabled, 'Queue')
      queue()!.click()
      await until(() => asked === press && shown() >= press, 'the reason')
      await new Promise((resolve) => setTimeout(resolve, 0))
      flush()
      expect(shown()).toBe(press)
      expect(host.querySelector('textarea')!.value).toBe('Also run the tests')
    }
  } finally {
    dispose()
    host.remove()
    errors.mockRestore()
  }
})
