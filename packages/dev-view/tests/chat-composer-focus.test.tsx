// The composer's Stop, Steer and Queue buttons go when the work ends, whoever is on them.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { ChatComposer } = await import('../src/chat/chat-composer')

afterAll(() => GlobalRegistrator.unregister())

const conversation = {
  runtimeSessionId: 'session-a',
  scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'A conversation',
  status: 'active',
  archived: false,
  projection: 'chat',
  generation: 1,
  version: 1,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
}

test('the message box takes the focus of a Stop button that goes away', async () => {
  const [busy, setBusy] = createSignal(true)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatComposer
        conversation={conversation as never}
        busy={busy()}
        createPasteBlockId={() => 'block-1'}
        onSend={() => undefined}
        onStop={() => undefined}
      />
    ),
    host
  )
  try {
    flush()
    host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!.focus()
    setBusy(false)
    flush()
    expect(host.querySelector('button[aria-label="Stop"]')).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(document.activeElement === host.querySelector('textarea')).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})

const snapshot = (texts: readonly string[]) => ({
  status: 'ready',
  snapshot: {
    items: texts.map((text) => ({ id: text, text, state: 'queued' })),
    delivery: { state: 'idle' },
  },
})

test('the message box takes the focus of a queued message that is removed', async () => {
  const [view, setView] = createSignal(snapshot(['run the tests']))
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ChatComposer
        conversation={conversation as never}
        createPasteBlockId={() => 'block-1'}
        onSend={() => undefined}
        followUps={{ view, remove: async () => true } as never}
      />
    ),
    host
  )
  try {
    flush()
    const remove = host.querySelector<HTMLButtonElement>('[data-chat-follow-ups] li button')!
    remove.focus()
    expect(document.activeElement === remove).toBe(true)
    setView(snapshot([]))
    flush()
    expect(remove.isConnected).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(document.activeElement === host.querySelector('textarea')).toBe(true)
  } finally {
    dispose()
    host.remove()
  }
})
