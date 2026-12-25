// Dec 2 feedback: the top bar's notifications are Home's Needs you in the shared side sheet, with
// each item's context and its actions in place: an approval is answered without opening its
// conversation, and anything else opens where it waits.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamInboxOps } from '@adea-ai/types/roam/inbox'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { NotificationsSheet, notificationAge } = await import('../../src/notifications-sheet')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.getAttribute('aria-label') === name
  )

const NOW = Date.parse('2026-12-02T12:00:00Z')

test('ages read in one short unit', () => {
  expect(notificationAge(undefined, NOW)).toBeUndefined()
  expect(notificationAge('2026-12-02T11:59:40Z', NOW)).toBe('now')
  expect(notificationAge('2026-12-02T11:48:00Z', NOW)).toBe('12m')
  expect(notificationAge('2026-12-02T09:00:00Z', NOW)).toBe('3h')
  expect(notificationAge('2026-11-30T12:00:00Z', NOW)).toBe('2d')
})

test('an approval is answered in place; a waiting session opens', async () => {
  const answers: string[] = []
  const opened: string[] = []
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={[
          {
            id: 'lead:d1:a1',
            who: 'Lead',
            title: 'Run the migration',
            detail: 'Release prep',
            need: 'Approval',
            since: '2026-12-02T11:55:00Z',
            choices: [
              { id: 'approve', label: 'Approve', primary: true },
              { id: 'deny', label: 'Deny' },
            ],
          },
          {
            id: 'session:s1',
            who: 'Terminal',
            title: 'Usage store refactor',
            detail: 'Waiting for approval · adea · main',
            need: 'Approval',
            choices: [],
          },
        ]}
        onAnswer={(id, choice) => answers.push(`${id}=${choice}`)}
        onOpenItem={(id) => opened.push(id)}
      />
    ),
    document.body
  )
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Notifications')
  expect(text).toContain('2 need you')
  expect(text).toContain('Lead · Release prep')
  expect(text).toContain('5m')
  // The terminal program's request has no answer channel here: it only opens.
  expect(button('Approve: Usage store refactor')).toBeUndefined()
  button('Open Usage store refactor')!.click()
  expect(opened).toEqual(['session:s1'])
  button('Approve: Run the migration')!.click()
  await settle()
  expect(answers).toEqual(['lead:d1:a1=approve'])
  // Answered items leave the list at once.
  expect(button('Approve: Run the migration')).toBeUndefined()
  expect(document.body.textContent ?? '').toContain('1 needs you')
})

test('nothing waiting reads All clear', async () => {
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} items={[]} />,
    document.body
  )
  await settle()
  expect(document.body.textContent ?? '').toContain('All clear')
})

test('what could not be read is not All clear', async () => {
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} items={[]} unavailable />,
    document.body
  )
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Couldn’t load what needs you')
  expect(text).not.toContain('All clear')
  expect(text).not.toContain('Nothing needs you')
})

test('requests that could not be watched are not nothing', async () => {
  const { fakeRoam } = await import('./roam-fake')
  const { roam } = fakeRoam<RoamInboxOps>(
    {
      'inbox.list': () => {
        throw new Error('offline')
      },
    },
    ({ handlers }) => handlers.onEnd?.(undefined)
  )
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} items={[]} roam={roam} />,
    document.body
  )
  expect(document.body.textContent).toContain('Checking what needs you')
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Couldn’t load what needs you')
  expect(text).not.toContain('Nothing needs you')
})

test('a harness permission request answers in place, and leaves once the host drops it', async () => {
  const { createSignal } = await import('solid-js')
  const harness = {
    id: 'harness-approval:run-1:req-1',
    who: 'Claude Code',
    title: 'Run npm test',
    detail: 'Usage store refactor · adea · main',
    need: 'Approval',
    since: '2026-12-02T11:58:00Z',
    choices: [
      { id: 'approve', label: 'Approve', primary: true },
      { id: 'deny', label: 'Deny' },
    ],
  }
  const second = { ...harness, id: 'harness-approval:run-1:req-2', title: 'Edit src/app.ts' }
  const [items, setItems] = createSignal([harness, second])
  const answers: string[] = []
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={items()}
        onAnswer={(id, choice) => answers.push(`${id}=${choice}`)}
      />
    ),
    document.body
  )
  await settle()
  const text = document.body.textContent ?? ''
  expect(text).toContain('Claude Code · Usage store refactor · adea · main')
  expect(text).toContain('2m')
  expect(button('Approve: Run npm test')).toBeDefined()
  expect(button('Open Run npm test')).toBeDefined()
  button('Deny: Run npm test')!.click()
  await settle()
  expect(answers).toEqual(['harness-approval:run-1:req-1=deny'])
  expect(button('Deny: Run npm test')).toBeUndefined()
  // The other request expired on the host: the next read no longer lists it.
  setItems([])
  await settle()
  expect(button('Approve: Edit src/app.ts')).toBeUndefined()
  expect(document.body.textContent ?? '').toContain('All clear')
})

const asker = (id: string, who: string, extra: object = {}) => ({
  id,
  who,
  title: `${who} asks`,
  choices: [],
  ...extra,
})
const entry = (id: string) => document.querySelector(`[data-notification="${id}"]`)

test('each item shows who asks: its harness logo, Octy for the lead, else an initial', async () => {
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={[
          asker('session:s1', 'Pi', { harnessId: 'pi' }),
          asker('harness-approval:r1:q1', 'Claude Code', { harnessId: 'claude-code' }),
          asker('lead:d1:a1', 'Lead', { lead: true }),
          asker('relay:r1', 'Sam'),
        ]}
      />
    ),
    document.body
  )
  await settle()
  expect(
    entry('session:s1')?.querySelector('[data-harness-tile]')?.getAttribute('data-harness-tile')
  ).toBe('pi')
  expect(
    entry('harness-approval:r1:q1')
      ?.querySelector('[data-harness-tile]')
      ?.getAttribute('data-harness-tile')
  ).toBe('claude-code')
  expect(entry('lead:d1:a1')?.querySelector('[data-notification-octy]')).not.toBeNull()
  expect(entry('lead:d1:a1')?.querySelector('[data-harness-tile]')).toBeNull()
  const relay = entry('relay:r1')
  expect(relay?.querySelector('[data-harness-tile], [data-notification-octy]')).toBeNull()
  expect(relay?.querySelector('[aria-hidden="true"]')?.textContent).toBe('S')
})

test('an answer that failed brings its item back', async () => {
  const { createSignal } = await import('solid-js')
  const item = {
    id: 'lead:d1:a1',
    who: 'Lead',
    title: 'Run the migration',
    detail: 'Release prep',
    need: 'Approval' as const,
    choices: [
      { id: 'approve', label: 'Approve', primary: true },
      { id: 'deny', label: 'Deny' },
    ],
  }
  const [items, setItems] = createSignal([item])
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        items={items()}
        onAnswer={() => setItems([])}
      />
    ),
    document.body
  )
  await settle()
  button('Approve: Run the migration')!.click()
  await settle()
  expect(button('Approve: Run the migration')).toBeUndefined()
  setItems([item])
  await settle()
  expect(button('Approve: Run the migration')).toBeDefined()
})

const approval = (id: string, title: string) => ({
  id,
  who: 'Lead',
  title,
  need: 'Approval',
  since: '2026-12-02T11:55:00Z',
  choices: [
    { id: 'approve', label: 'Approve', primary: true },
    { id: 'deny', label: 'Deny' },
  ],
})

test('a refresh of the list keeps the keyboard where it was', async () => {
  const { createSignal } = await import('solid-js')
  const list = () => [approval('lead:d1:a1', 'Run the migration'), approval('lead:d2:a1', 'Tag it')]
  const [items, setItems] = createSignal<ReturnType<typeof list>>(list())
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} now={NOW} items={items()} />,
    document.body
  )
  await settle()
  const focused = button('Deny: Tag it')!
  focused.focus()
  expect(document.activeElement).toBe(focused)
  // The host reads its sources every 30 s and hands over new objects each time.
  setItems([approval('lead:d3:a1', 'Publish'), ...list()])
  await settle()
  expect(button('Approve: Publish')).toBeDefined()
  expect(focused.isConnected).toBe(true)
  expect(document.activeElement).toBe(focused)
  // What changed is still drawn.
  setItems(list().map((item) => ({ ...item, title: `${item.title} now` })))
  await settle()
  expect(button('Deny: Tag it now')).toBe(focused)
})

test('ages move on while the sheet stays open', async () => {
  const realNow = Date.now
  const realInterval = globalThis.setInterval
  const ticks: Array<() => void> = []
  let now = NOW
  Date.now = () => now
  globalThis.setInterval = ((tick: () => void) => {
    ticks.push(tick)
    return 0
  }) as never
  try {
    dispose = render(
      () => (
        <NotificationsSheet
          open
          onOpenChange={() => undefined}
          items={[approval('lead:d1:a1', 'Run the migration')]}
        />
      ),
      document.body
    )
    await settle()
    expect(entry('lead:d1:a1')?.textContent).toContain('5m')
    now += 60 * 60_000
    for (const tick of ticks) tick()
    await settle()
    expect(entry('lead:d1:a1')?.textContent).toContain('1h')
  } finally {
    Date.now = realNow
    globalThis.setInterval = realInterval
  }
})

const press = (name: string, detail: number) =>
  button(name)!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))

test('a double click on Approve answers one item, not the next that moves under it', async () => {
  const answers: string[] = []
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={[approval('lead:d1:a1', 'Run the migration'), approval('lead:d2:a1', 'Tag it')]}
        onAnswer={(id, choice) => answers.push(`${id}=${choice}`)}
      />
    ),
    document.body
  )
  await settle()
  press('Approve: Run the migration', 1)
  await settle()
  // The next row has moved up under the pointer by the second click.
  press('Approve: Tag it', 2)
  await settle()
  expect(answers).toEqual(['lead:d1:a1=approve'])
  // The keyboard's press carries no click count.
  press('Approve: Tag it', 0)
  await settle()
  expect(answers).toEqual(['lead:d1:a1=approve', 'lead:d2:a1=approve'])
})

const titleOf = (id: string) =>
  document.querySelector<HTMLElement>(`[data-notification="${id}"] [data-slot="item-title"]`)!

test('a request answered in place shows its whole text; other items keep one line', async () => {
  const title = `Run ${'a-long-argument '.repeat(60)}last-word`
  dispose = render(
    () => (
      <NotificationsSheet
        open
        onOpenChange={() => undefined}
        now={NOW}
        items={[
          {
            id: 'a1',
            who: 'Pi',
            title,
            need: 'Approval',
            choices: [{ id: 'approve', label: 'Approve', primary: true }],
          },
          { id: 's1', who: 'Terminal', title: 'Usage store refactor', choices: [] },
        ]}
      />
    ),
    document.body
  )
  await settle()
  expect(titleOf('a1').textContent).toBe(title)
  expect([...titleOf('a1').classList]).toEqual(
    expect.arrayContaining(['whitespace-normal', 'wrap-anywhere', 'overflow-y-auto'])
  )
  expect(titleOf('a1').tabIndex).toBe(0)
  expect([...titleOf('s1').classList]).not.toContain('whitespace-normal')
})

// Every read of the waiting sessions makes the whole list again.
const read = (detail: string) => [
  {
    id: 'lead:d1:a1',
    who: 'Lead',
    title: 'Run the migration',
    detail,
    choices: [
      { id: 'approve', label: 'Approve', primary: true },
      { id: 'deny', label: 'Deny' },
    ],
  },
]

test('focus stays on an answer while the list is read again', async () => {
  const { createSignal } = await import('solid-js')
  const [items, setItems] = createSignal(read('Release prep'))
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} now={NOW} items={items()} />,
    document.body
  )
  await settle()
  const deny = button('Deny: Run the migration')!
  deny.focus()
  setItems(read('Release prep, step 2'))
  await settle()
  expect(document.body.textContent).toContain('Lead · Release prep, step 2')
  expect(button('Deny: Run the migration')).toBe(deny)
  expect(document.activeElement).toBe(deny)
})

/** The id of the item whose row holds the focus. */
const focused = () =>
  document.activeElement?.closest('[data-notification]')?.getAttribute('data-notification')

test('answering from the keyboard keeps its place in the list', async () => {
  const items = ['one', 'two', 'three'].map((name) => ({
    id: name,
    who: 'Lead',
    title: name,
    need: 'Approval',
    choices: [{ id: 'approve', label: 'Approve', primary: true }],
  }))
  dispose = render(
    () => <NotificationsSheet open onOpenChange={() => undefined} now={NOW} items={items} />,
    document.body
  )
  await settle()
  const answer = async (name: string) => {
    button(`Approve: ${name}`)!.focus()
    button(`Approve: ${name}`)!.click()
    await settle()
  }
  await answer('two')
  expect(focused()).toBe('three')
  // On the row, not on its button: Enter held down must not answer the next request too.
  expect(document.activeElement?.tagName).not.toBe('BUTTON')
  // The last one has nothing after it.
  await answer('three')
  expect(focused()).toBe('one')
})
