// A re-read timeline that changed nothing keeps the conversation's cards, so a
// thread reply being typed survives it. Every re-read (after each merge dock
// action) is all-new objects, and each card was rebuilt with them. The DOM is
// registered before the components load because Solid's browser build decides
// what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { Conversation } = await import('../src/source-control-app/components/conversation')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const NOW = '2026-11-13T00:00:00.000Z'

const timeline = () => [
  {
    kind: 'commit',
    id: 'commit-1',
    sha: 'a'.repeat(40),
    headline: 'Add widgets',
    authorLogin: 'dana',
    checks: 'success',
    createdAt: NOW,
  },
  {
    kind: 'thread',
    id: 'thread-1',
    path: 'src/a.ts',
    line: 3,
    side: 'right',
    resolved: false,
    outdated: false,
    comments: [{ id: 'c-1', author: { login: 'sam', kind: 'user' }, body: 'Why?', createdAt: NOW }],
    createdAt: NOW,
  },
]

test('a re-read timeline keeps a reply being typed', async () => {
  const [items, setItems] = createSignal(timeline())
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Conversation
        pr={
          { id: 'gh:acme/widgets#7', state: 'open', createdAt: NOW, authorIsAgent: false } as never
        }
        items={items() as never}
        loading={false}
        client={{} as never}
        now={Date.parse(NOW)}
        actions={{} as never}
        onItem={() => {}}
      />
    ),
    host
  )
  const replyField = () =>
    host.querySelector<HTMLInputElement>('input[aria-label="Reply to the thread on src/a.ts"]')
  await until(() => replyField() !== null, 'the thread reply field')
  const reply = replyField()
  reply!.value = 'Because'
  reply!.dispatchEvent(new Event('input', { bubbles: true }))
  const commitLine = host.querySelector('.dev-scm-commit-line')

  setItems(timeline())
  // A rebuilt card would replace the field in the same update or in work it queued.
  await promisesSettled()

  const after = replyField()
  expect(after).toBe(reply)
  expect(after!.value).toBe('Because')
  expect(host.querySelector('.dev-scm-commit-line')).toBe(commitLine)

  dispose()
  host.remove()
})
