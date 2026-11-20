// Typing and submitting can land in one tick (a fast typist, an IME commit followed by Enter, a
// script that fills the box and clicks). Solid 2 applies a write on the next flush, so a submit
// that read the committed draft sent what was there before the last keystroke. The submit paths
// must send what the person typed. The DOM is registered before the components load.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { ChatComposer } = await import('../src/chat/chat-composer')
const { dispatchInsertText } = await import('../src/insert-text')

afterAll(() => GlobalRegistrator.unregister())

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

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
  draft: 'hello',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1_000, complete: true },
}

function mount(handlers: { onSend?: (text: string) => void; onSteer?: (text: string) => void }) {
  const host = document.createElement('div')
  document.body.append(host)
  let blockId = 0
  disposers.push(
    render(
      () => (
        <ChatComposer
          conversation={conversation as never}
          busy={handlers.onSteer !== undefined}
          createPasteBlockId={() => `block-${(blockId += 1)}`}
          onSend={handlers.onSend}
          onSteer={handlers.onSteer}
        />
      ),
      host
    )
  )
  flush()
  const textarea = host.querySelector('textarea')
  if (!textarea) throw new Error('no composer input')
  return { host, textarea }
}

function type(textarea: HTMLTextAreaElement, value: string) {
  textarea.value = value
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

test('Steer right after a keystroke, in the same tick, sends the text as typed', async () => {
  const steered: string[] = []
  const { host, textarea } = mount({ onSteer: (text) => void steered.push(text) })
  type(textarea, 'hello world')
  const steer = host.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')
  if (!steer) throw new Error('no Steer button')
  steer.click()
  await Promise.resolve()
  flush()
  expect(steered).toEqual(['hello world'])
})

test('Enter right after a keystroke, in the same tick, sends the text as typed', async () => {
  const sent: string[] = []
  const { textarea } = mount({ onSend: (text) => void sent.push(text) })
  type(textarea, 'hello world')
  textarea.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  )
  await Promise.resolve()
  flush()
  expect(sent).toEqual(['hello world'])
})

test('two "Add to agent" inserts in the same tick both land in the draft', () => {
  const { host, textarea } = mount({ onSend: () => undefined })
  const receiver = host.querySelector('[data-insert-text]')!
  expect(dispatchInsertText(receiver, '@src/a.ts ')).toBe(true)
  expect(dispatchInsertText(receiver, '@src/b.ts ')).toBe(true)
  flush()
  expect(textarea.value).toBe('hello @src/a.ts @src/b.ts ')
})

test('Steer right after an "Add to agent" insert, in the same tick, sends the inserted text', async () => {
  const steered: string[] = []
  const { host } = mount({ onSteer: (text) => void steered.push(text) })
  dispatchInsertText(host.querySelector('[data-insert-text]')!, '@src/a.ts ')
  host.querySelector<HTMLButtonElement>('button[aria-label="Steer"]')!.click()
  await Promise.resolve()
  flush()
  expect(steered).toEqual(['hello @src/a.ts'])
})
