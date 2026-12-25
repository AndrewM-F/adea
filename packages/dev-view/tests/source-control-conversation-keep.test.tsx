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
const { pause, promisesSettled, until } = await import('./until')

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

const focused = () => document.activeElement?.getAttribute('aria-label')
const answer = async (value: unknown) => {
  await pause(5)
  return value
}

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
        storage={{ loadComment: () => '', saveComment: () => {} }}
        now={Date.parse(NOW)}
        actions={{} as never}
        onItem={() => {}}
      />
    ),
    host
  )
  const replyField = () =>
    host.querySelector<HTMLInputElement>(
      'input[aria-label="Reply to the thread on src/a.ts line 3"]'
    )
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

// Resolving or replying draws the thread as a new card, and the fields and buttons were disabled
// while the provider answered: both dropped focus on the page.
test('the keyboard keeps its place through a comment, a reply and a resolve', async () => {
  const [items, setItems] = createSignal(timeline())
  const thread = () => items().find((item) => item.kind === 'thread')!
  const changed = (change: object) => ({ ...thread(), ...change })
  const client = {
    threadReply: () => answer(changed({ outdated: true })),
    threadResolve: () => answer(changed({ resolved: true })),
    comment: () => answer({ kind: 'comment', id: 'c-9', body: 'Hi', createdAt: NOW }),
  }
  const onItem = (item: { id: string }) =>
    setItems((current) => [...current.filter((entry) => entry.id !== item.id), item as never])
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
        client={client as never}
        storage={{ loadComment: () => '', saveComment: () => {} }}
        now={Date.parse(NOW)}
        actions={{} as never}
        onItem={onItem as never}
      />
    ),
    host
  )
  const button = (text: string) =>
    [...host.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text)
  const type = async (label: string, text: string) => {
    const field = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
    field.value = text
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await promisesSettled()
  }
  const replyLabel = 'Reply to the thread on src/a.ts line 3'
  await until(() => button('Resolve conversation') !== undefined, 'the thread')

  await type(replyLabel, 'Because')
  button('Reply')!.focus()
  button('Reply')!.click()
  await until(() => host.textContent!.includes('Outdated'), 'the changed thread')
  await until(() => focused() === replyLabel, 'focus on the reply field')

  button('Resolve conversation')!.focus()
  button('Resolve conversation')!.click()
  await until(() => button('Unresolve conversation') !== undefined, 'the resolved thread')
  await until(
    () => document.activeElement === button('Unresolve conversation'),
    'focus on the same button'
  )

  await type('Comment', 'Hi')
  button('Comment')!.focus()
  button('Comment')!.click()
  await until(() => button('Comment')!.disabled, 'the comment to post')
  await until(() => focused() === 'Comment', 'focus on the comment field')
  dispose()
  host.remove()
})

test('Enter that ends an input method composition does not send a thread reply', async () => {
  // Regression: picking a Japanese or Chinese candidate with Enter posted the unfinished reply.
  const sent: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Conversation
        pr={
          { id: 'gh:acme/widgets#8', state: 'open', createdAt: NOW, authorIsAgent: false } as never
        }
        items={timeline() as never}
        loading={false}
        client={
          {
            threadReply: async (_pr: string, _thread: string, body: string) => {
              sent.push(body)
              return timeline()[1]
            },
          } as never
        }
        storage={{ loadComment: () => '', saveComment: () => {} }}
        now={Date.parse(NOW)}
        actions={{ notify: () => {} } as never}
        onItem={() => {}}
      />
    ),
    host
  )
  const field = () =>
    host.querySelector<HTMLInputElement>(
      'input[aria-label="Reply to the thread on src/a.ts line 3"]'
    )
  await until(() => field() !== null, 'the thread reply field')
  field()!.value = 'なぜ'
  field()!.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => host.textContent!.includes('Reply'), 'the Reply button')
  const enter = (isComposing: boolean) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(event, 'isComposing', { value: isComposing })
    field()!.dispatchEvent(event)
  }
  enter(true)
  await promisesSettled()
  expect(sent).toEqual([])
  enter(false)
  await until(() => sent.length === 1, 'the reply')
  expect(sent).toEqual(['なぜ'])

  dispose()
  host.remove()
})
