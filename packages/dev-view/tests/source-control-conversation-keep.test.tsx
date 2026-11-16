// A re-read timeline that changed nothing keeps the conversation's cards, so a
// thread reply being typed survives it. Every re-read (after each merge dock
// action) is all-new objects, and each card was rebuilt with them. The DOM is
// registered before the components load because Solid's browser build decides
// what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { Conversation } = await import('../src/source-control-app/components/conversation')

afterAll(() => GlobalRegistrator.unregister())

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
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
  await flush()
  const reply = host.querySelector<HTMLInputElement>(
    'input[aria-label="Reply to the thread on src/a.ts"]'
  )
  expect(reply).not.toBeNull()
  reply!.value = 'Because'
  reply!.dispatchEvent(new Event('input', { bubbles: true }))
  const commitLine = host.querySelector('.dev-scm-commit-line')

  setItems(timeline())
  await flush()

  const after = host.querySelector<HTMLInputElement>(
    'input[aria-label="Reply to the thread on src/a.ts"]'
  )
  expect(after).toBe(reply)
  expect(after!.value).toBe('Because')
  expect(host.querySelector('.dev-scm-commit-line')).toBe(commitLine)

  dispose()
  host.remove()
})
