import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RoamInboxOps, RoamRequest } from '@adea-ai/types/roam/inbox'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { RoamError } = await import('@adea-ai/types/roam/core')
const { Toaster } = await import('@adea-ai/ui/components/ui/toast')
const { RoamRequestInbox } = await import('../../src/roam/request-inbox')
const { forgetRoamLeft } = await import('../../src/roam/left')
const { RoamTranscriptRequest } = await import('../../src/roam/request-card')
const { NotificationsSheet } = await import('../../src/notifications-sheet')
const { fakeRoam } = await import('../fixtures/roam-connection')

let dispose: (() => void) | undefined
afterEach(() => {
  forgetRoamLeft()
  localStorage.clear()
  dispose?.()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const NOW = Date.parse('2026-12-24T12:00:00Z')
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const text = () => document.body.textContent ?? ''
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent?.trim() === name
  )
const type = (selector: string, value: string) => {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

const pick = (name: string) =>
  [...document.querySelectorAll('label')]
    .find((label) => label.textContent?.trim() === name)
    ?.parentElement?.parentElement?.querySelector<HTMLElement>('[role=radio]')
    ?.click()
const OPEN_QUESTION = { kind: 'question', question: 'Which database?', choices: [] } as const

const request = (over: Partial<RoamRequest> = {}): RoamRequest => ({
  request: 'r1',
  type: 'question',
  detail: { kind: 'question', question: 'Which database?', choices: ['Postgres', 'SQLite'] },
  workspace: 'w1',
  place: 'Payments',
  asker: 'Planner',
  description: '',
  why: 'The migration depends on it',
  raisedAt: NOW - 60_000,
  expiresAt: NOW + 3 * 3_600_000,
  canAnswer: true,
  canWithdraw: false,
  answered: false,
  declined: false,
  outcome: null,
  from: { session: 's1', conversation: 'main' },
  ...over,
})
const answered = (by: string, said: string) =>
  request({ answered: true, outcome: { kind: 'resolved', at: NOW, by, said } })

const show = (view: () => unknown) => {
  dispose = render(
    () => (
      <>
        {view() as never}
        <Toaster />
      </>
    ),
    document.body
  )
}

test('a waiting question is answered once and leaves the list', async () => {
  let rows = [request({ detail: OPEN_QUESTION })]
  const opened: string[] = []
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows }),
    'inbox.answer': () => {
      rows = []
      return { accepted: true, request: answered('Ada', 'MySQL') }
    },
  })
  show(() => (
    <RoamRequestInbox
      roam={roam.connection}
      now={NOW}
      onOpen={(from) => opened.push(from.session)}
    />
  ))
  expect(text()).not.toContain('No request waits')
  roam.emit({ waiting: 1, more: false })
  await settle()
  expect(text()).toContain('Planner has a question')
  expect(text()).toContain('Which database?')
  button('Open conversation')!.click()
  expect(opened).toEqual(['s1'])

  // Nothing is sent until there is an answer.
  button('Send answer')!.click()
  await settle()
  expect(roam.calls.some((call) => call.op === 'inbox.answer')).toBe(false)
  expect(text()).toContain('Write an answer first.')

  type('textarea', 'x'.repeat(4001))
  await settle()
  button('Send answer')!.click()
  await settle()
  expect(roam.calls.some((call) => call.op === 'inbox.answer')).toBe(false)
  expect(text()).toContain('This answer is too long.')

  type('textarea', ' MySQL ')
  await settle()
  button('Send answer')!.click()
  await settle()
  expect(roam.calls.filter((call) => call.op === 'inbox.answer')).toEqual([
    { op: 'inbox.answer', input: { request: 'r1', reply: { kind: 'question', text: 'MySQL' } } },
  ])
  expect(text()).toContain('No request waits for you')
})

test('a question with choices takes one of them and no other text', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.read': () => request(),
    'inbox.answer': () => ({ accepted: true, request: answered('Ada', 'SQLite') }),
  })
  show(() => <RoamTranscriptRequest roam={roam.connection} request="r1" now={NOW} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  // Roam refuses text that is not one of the choices, so there is no field for it.
  expect(document.querySelector('textarea')).toBeNull()
  button('Send answer')!.click()
  await settle()
  expect(text()).toContain('Pick an answer first.')
  expect(roam.calls.some((call) => call.op === 'inbox.answer')).toBe(false)

  pick('SQLite')
  await settle()
  button('Send answer')!.click()
  await settle()
  expect(roam.calls.filter((call) => call.op === 'inbox.answer')).toEqual([
    { op: 'inbox.answer', input: { request: 'r1', reply: { kind: 'question', text: 'SQLite' } } },
  ])
})

test('losing the race says who answered, and the transcript shows that answer', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.read': () => request(),
    'inbox.answer': () => ({ accepted: false, request: answered('Grace', 'SQLite') }),
  })
  show(() => <RoamTranscriptRequest roam={roam.connection} request="r1" now={NOW} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  pick('Postgres')
  await settle()
  button('Send answer')!.click()
  await settle()
  expect(text()).toContain('This request was already settled')
  expect(text()).toContain('Answered by Grace')
  expect(text()).toContain('SQLite')
  expect(button('Send answer')).toBeUndefined()
  // A settled request no longer changes, so nothing keeps watching it.
  expect(roam.watching.size).toBe(0)
})

test('an answer being written is there after a reload, until the request is settled', async () => {
  let row = request({
    detail: { kind: 'question', question: 'Which database?', choices: [] },
  })
  const roam = fakeRoam<RoamInboxOps>({ 'inbox.read': () => row })
  const reload = async () => {
    dispose?.()
    document.body.innerHTML = ''
    forgetRoamLeft()
    show(() => <RoamTranscriptRequest roam={roam.connection} request="r1" now={NOW} />)
    roam.emit({ waiting: 1, more: false })
    await settle()
    return document.querySelector('textarea')?.value
  }
  expect(await reload()).toBe('')
  type('textarea', 'Postgres, because')
  await settle()
  expect(await reload()).toBe('Postgres, because')
  row = answered('Grace', 'SQLite')
  expect(await reload()).toBeUndefined()
  expect(localStorage.length).toBe(0)
})

test('an answer given on another device reaches the transcript', async () => {
  let row = request()
  const roam = fakeRoam<RoamInboxOps>({ 'inbox.read': () => row })
  show(() => <RoamTranscriptRequest roam={roam.connection} request="r1" now={NOW} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  expect(button('Send answer')).toBeDefined()
  row = answered('Ada', 'Postgres')
  roam.emit({ waiting: 0, more: false })
  await settle()
  expect(button('Send answer')).toBeUndefined()
  expect(text()).toContain('Answered by Ada')
})

test('a dropped connection never claims the answer failed, and resends nothing', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.read': () => request(),
    'inbox.decline': () => {
      throw new RoamError('unavailable')
    },
  })
  show(() => <RoamTranscriptRequest roam={roam.connection} request="r1" now={NOW} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  button('Decline')!.click()
  await settle()
  expect(text()).toContain('Check whether it went through')
  expect(roam.calls.filter((call) => call.op === 'inbox.decline')).toHaveLength(1)
})

test('access is allowed for the time shown, and a make shows what it will use', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({
      rows: [
        request({ request: 'a1', detail: { kind: 'access', renews: false } }),
        request({
          request: 'm1',
          detail: {
            kind: 'make',
            make: 'pi.boxes.sandbox',
            exact: true,
            name: 'Build box',
            suggested: { image: 'node:26' },
          },
        }),
      ],
    }),
    'inbox.answer': (input: { request: string }) => ({
      accepted: true,
      request: request({ request: input.request, outcome: { kind: 'resolved', at: NOW } }),
    }),
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 2, more: false })
  await settle()
  expect(text()).toContain('Planner asks for access')
  expect(text()).toContain('Admin access to ')
  expect(text()).toContain('Build box (sandbox) in ')
  expect(text()).toContain('node:26')
  button('Allow')!.click()
  await settle()
  button('Approve')!.click()
  await settle()
  expect(roam.calls.filter((call) => call.op === 'inbox.answer').map((call) => call.input)).toEqual(
    [
      { request: 'a1', reply: { kind: 'access', hours: 1 } },
      { request: 'm1', reply: { kind: 'make', name: 'Build box' } },
    ]
  )
})

test('a person who may not answer cannot send one', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows: [request({ canAnswer: false })] }),
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 0, more: false })
  await settle()
  expect(text()).toContain('Someone else has to answer this request.')
  button('Send answer')!.click()
  button('Decline')!.click()
  await settle()
  expect(roam.calls.map((call) => call.op)).toEqual(['inbox.list'])
})

test('history shows how each request ended', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': ({ section, after }: { section: string; after?: string }) =>
      section === 'waiting'
        ? { rows: [] }
        : after
          ? { rows: [request({ request: 'h3', outcome: { kind: 'expired', at: NOW } })] }
          : {
              rows: [
                request({ request: 'h1', outcome: { kind: 'declined', at: NOW, by: 'Ada' } }),
                request({ request: 'h2', outcome: { kind: 'closed', at: NOW, why: 'withdrawn' } }),
              ],
              next: 'h2',
            },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 0, more: false })
  await settle()
  button('History')!.click()
  await settle()
  roam.emit({ waiting: 0, more: false })
  await settle()
  expect(text()).toContain('Declined by Ada')
  expect(text()).toContain('Withdrawn')
  button('Show more')!.click()
  await settle()
  expect(text()).toContain('Expired without an answer')
  expect(button('Show more')).toBeUndefined()
})

test('the notifications sheet lists the requests and counts them', async () => {
  const opened: string[] = []
  const roam = fakeRoam<RoamInboxOps>({ 'inbox.list': () => ({ rows: [request()] }) })
  show(() => (
    <NotificationsSheet
      open
      onOpenChange={() => undefined}
      items={[]}
      now={NOW}
      roam={roam.connection}
      onOpenRequest={(from) => opened.push(from.session)}
    />
  ))
  await settle()
  roam.emit({ waiting: 1, more: false })
  await settle()
  expect(text()).toContain('1 needs you')
  expect(text()).not.toContain('All clear')
  expect(text()).toContain('Planner has a question')
  button('Open conversation')!.click()
  expect(opened).toEqual(['s1'])
})

test('an answer being written past the first page stays when another request arrives', async () => {
  let rows = Array.from({ length: 45 }, (_, index) =>
    request({ request: `r${index}`, detail: OPEN_QUESTION })
  )
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': ({ limit, after }: { limit: number; after?: string }) => {
      const from = after ? rows.findIndex((row) => row.request === after) + 1 : 0
      const page = rows.slice(from, from + limit)
      return from + limit < rows.length
        ? { rows: page, next: page.at(-1)!.request }
        : { rows: page }
    },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 45, more: false })
  await settle()
  button('Show more')!.click()
  await settle()
  type('[data-roam-request="r40"] textarea', 'MySQL')
  rows = [request({ request: 'new' }), ...rows]
  roam.emit({ waiting: 46, more: false })
  await settle()
  expect(document.querySelector('[data-roam-request="new"]')).not.toBeNull()
  expect(
    document.querySelector<HTMLTextAreaElement>('[data-roam-request="r40"] textarea')?.value
  ).toBe('MySQL')
})

test('the keyboard stays with the requests when the answered one leaves', async () => {
  const second = request({ request: 'r2', detail: OPEN_QUESTION })
  let rows = [request({ detail: OPEN_QUESTION }), second]
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows }),
    'inbox.answer': () => {
      rows = [second]
      return { accepted: true, request: answered('Ada', 'MySQL') }
    },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} onOpen={() => {}} />)
  roam.emit({ waiting: 2, more: false })
  await settle()
  type('textarea', 'MySQL')
  await settle()
  button('Send answer')!.focus()
  button('Send answer')!.click()
  await settle()
  expect(document.querySelectorAll('textarea')).toHaveLength(1)
  expect(document.activeElement).not.toBe(document.body)
  expect(
    document.querySelector('[aria-label="Requests from agents"]')!.contains(document.activeElement)
  ).toBe(true)
})

test('a request that ran out while the list stayed open says it expired', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows: [request({ expiresAt: NOW + 5 * 60_000 })] }),
  })
  const [now, setNow] = createSignal(NOW)
  show(() => <RoamRequestInbox roam={roam.connection} now={now()} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  expect(text()).toContain('Expires in 5 minutes')
  setNow(NOW + 7 * 60_000)
  await settle()
  expect(text()).toContain('Expired 2 minutes ago')
  expect(text()).not.toContain('Expires')
})

test('trying again after a failed read says when it fails again', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => {
      throw new RoamError('unavailable')
    },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  expect(recordedTitles()).toEqual(['Couldn’t load requests. Try again.'])
  button('Try again')!.click()
  await settle()
  expect(roam.calls).toHaveLength(2)
  expect(recordedTitles()).toHaveLength(2)
})

test('Show more that fails twice says so twice', async () => {
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': ({ after }: { after?: string }) => {
      if (after) throw new RoamError('unavailable')
      return { rows: [request()], next: 'r1' }
    },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 1, more: false })
  await settle()
  for (const times of [1, 2]) {
    button('Show more')!.click()
    await settle()
    expect(recordedTitles()).toHaveLength(times)
  }
})

const pressDecline = (detail: number) =>
  button('Decline')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))

test('a double click on Decline declines one request, not the next that moves under it', async () => {
  let rows = [request({ request: 'r1' }), request({ request: 'r2' })]
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows }),
    'inbox.decline': (input: { request: string }) => {
      rows = rows.filter((row) => row.request !== input.request)
      return {
        accepted: true,
        request: request({ request: input.request, outcome: { kind: 'declined', at: NOW } }),
      }
    },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 2, more: false })
  await settle()
  const declined = () =>
    roam.calls.filter((call) => call.op === 'inbox.decline').map((call) => call.input)
  pressDecline(1)
  await settle()
  expect(document.querySelector('[data-roam-request="r1"]')).toBeNull()
  pressDecline(2)
  await settle()
  expect(declined()).toEqual([{ request: 'r1' }])
  pressDecline(0)
  await settle()
  expect(declined()).toEqual([{ request: 'r1' }, { request: 'r2' }])
})

test('the time left on a request in its conversation moves on', async () => {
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
    const roam = fakeRoam<RoamInboxOps>({
      'inbox.read': () => request({ expiresAt: NOW + 30 * 60_000 }),
    })
    show(() => <RoamTranscriptRequest roam={roam.connection} request="r1" />)
    roam.emit({ waiting: 1, more: false })
    await settle()
    expect(text()).toContain('Expires in 30 minutes')
    now += 20 * 60_000
    for (const tick of ticks) tick()
    await settle()
    expect(text()).toContain('Expires in 10 minutes')
  } finally {
    Date.now = realNow
    globalThis.setInterval = realInterval
  }
})

const card = (id: string) => document.querySelector(`[data-roam-request="${id}"]`)

test('declining from the keyboard keeps its place in the list', async () => {
  let rows = ['r1', 'r2', 'r3'].map((id) => request({ request: id, detail: OPEN_QUESTION }))
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows }),
    'inbox.decline': ({ request: id }) => {
      rows = rows.filter((row) => row.request !== id)
      return { accepted: true, request: request({ request: id, declined: true }) }
    },
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 3, more: false })
  await settle()
  const decline = async (id: string) => {
    const press = [...card(id)!.querySelectorAll('button')].find(
      (one) => one.textContent?.trim() === 'Decline'
    )!
    press.focus()
    press.click()
    await settle()
    expect(card(id)).toBeNull()
  }
  await decline('r2')
  // The next request, not its button: a key held down must not decline that one too.
  expect(document.activeElement?.tagName).toBe('LI')
  expect(document.activeElement?.contains(card('r3'))).toBe(true)
  await decline('r3')
  expect(document.activeElement?.contains(card('r1'))).toBe(true)
  expect(document.activeElement?.tagName).toBe('LI')
})

test('an answer that lands leaves the keyboard in the next one being written', async () => {
  let rows = ['r1', 'r2', 'r3'].map((id) => request({ request: id, detail: OPEN_QUESTION }))
  const landed = new Map<string, () => void>()
  const roam = fakeRoam<RoamInboxOps>({
    'inbox.list': () => ({ rows }),
    'inbox.decline': ({ request: id }) =>
      new Promise((resolve) => {
        landed.set(id, () => {
          rows = rows.filter((row) => row.request !== id)
          resolve({ accepted: true, request: request({ request: id, declined: true }) })
        })
      }),
  })
  show(() => <RoamRequestInbox roam={roam.connection} now={NOW} />)
  roam.emit({ waiting: 3, more: false })
  await settle()
  const decline = [...card('r1')!.querySelectorAll('button')].find(
    (one) => one.textContent?.trim() === 'Decline'
  )!
  decline.focus()
  decline.click()
  // On to the next one while the first is on its way.
  const field = card('r2')!.querySelector('textarea')!
  field.focus()
  field.click()
  landed.get('r1')!()
  await settle()
  expect(card('r1')).toBeNull()
  expect(document.activeElement).toBe(field)
})
