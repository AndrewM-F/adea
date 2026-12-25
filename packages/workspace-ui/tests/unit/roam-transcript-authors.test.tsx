import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamAuthor, RoamConversationOps, RoamEntry } from '@adea-ai/types/roam/conversation'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamTranscript } = await import('../../src/roam/conversation-transcript')
const { fakeRoam } = await import('../fixtures/roam-connection')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const me: RoamAuthor = { kind: 'person', id: 'p1', name: 'Sam' }
const entry = (id: number, author: RoamAuthor, text: string, type: 'input' | 'chat' = 'input') =>
  ({
    id,
    at: Date.parse('2026-12-24T10:00:00Z') + id,
    type,
    author,
    text,
    mentions: [],
    ...(type === 'input' ? { images: [] } : {}),
  }) as RoamEntry

const other = (author: string, text: string) => ({
  label: author,
  author,
  text,
  mine: false,
  colour: false,
})

async function drawn(entries: RoamEntry[]) {
  const root = document.createElement('div')
  document.body.append(root)
  const { connection } = fakeRoam<RoamConversationOps>({})
  dispose = render(
    () => (
      <RoamTranscript
        roam={connection}
        target={{ session: 's1', conversation: '1' }}
        state={{ status: 'live', entries, older: 'idle' }}
        self="p1"
        onLoadOlder={async () => {}}
      />
    ),
    root
  )
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  return [...root.querySelectorAll<HTMLElement>('[data-slot=message]:has([data-slot=bubble])')].map(
    (message) => ({
      label: message.getAttribute('aria-label'),
      author: message.querySelector('[data-chat-message-author]')?.textContent,
      text: message.querySelector('[data-slot=bubble]')?.textContent,
      mine: message.classList.contains('items-end'),
      colour: message.querySelector('[data-slot=bubble]')?.classList.contains('bg-primary-subtle'),
    })
  )
}

test('only the reader’s own messages stand as theirs; every other one names its writer', async () => {
  const messages = await drawn([
    entry(1, me, 'Check the build'),
    entry(2, { kind: 'subagent', conversation: '2', name: 'helper', outcome: 'answered' }, 'Green'),
    entry(3, { kind: 'agent', id: 's2', name: 'Release notes' }, 'Which version?'),
    entry(4, { kind: 'conversation', conversation: '3', name: 'Side', main: false }, 'Done'),
    entry(5, { kind: 'person', id: 'p2', name: 'Ann' }, 'Thanks', 'chat'),
  ])
  expect(messages).toEqual([
    { label: 'You', author: undefined, text: 'Check the build', mine: true, colour: true },
    other('helper (subagent)', 'Green'),
    other('Release notes', 'Which version?'),
    other('Side', 'Done'),
    other('Ann, to the people here', 'Thanks'),
  ])
})
