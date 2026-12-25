import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AppHostProvider, createStaticAppHost } = await import('@adea-ai/app-sdk/host')
const { widgetContributions } = await import('@adea-ai/app-sdk/registry')
const { HomeCustomizeSheet } = await import('@adea-ai/workspace-ui/home-customize')
const { HOME_SETTINGS_STORAGE_KEY, defaultHomeSettings, homeReminderDueLabel, readHomeSettings } =
  await import('@adea-ai/workspace-ui/home-settings')
const { ACCOUNT_STORAGE_OWNER_KEY, adoptAccountStorage } =
  await import('@adea-ai/workspace-ui/account-storage')
const { registerBuiltInApps } = await import('../../src/registry')
const { HomeAppView } = await import('../../src/home/home-app-view')
// The widget bodies load with Home; have them ready so a test's first settle draws them.
await Promise.all([
  import('../../src/home/widgets'),
  import('../../src/source-control/widget'),
  import('../../src/usage/widget'),
])
type HomeSettingsV1 = import('@adea-ai/workspace-ui/home-settings').HomeSettingsV1
type HomeData = import('@adea-ai/workspace-ui/home-view').HomeData
type HomeDestination = import('@adea-ai/workspace-ui/home-view').HomeDestination
type HomeService = import('../../src/services').HomeService

registerBuiltInApps()

/** Settings with the default scene picked. */
const sceneSettings: HomeSettingsV1 = {
  ...defaultHomeSettings,
  background: 'catalog',
  backgroundChosen: true,
}

/** Home as the shell mounts it: the Home app, its widgets, and the home service. */
function Home(props: {
  data?: HomeData
  pending?: readonly string[]
  /** Nothing is read yet: every widget but Reminders waits. */
  loading?: boolean
  userName?: string
  storageScope?: string
  onAnswer?: (approvalId: string, choiceId: string) => void
  onOpenRow?: (widget: string, rowId: string) => void
  onOpenApp?: (destination: HomeDestination) => void
}) {
  const home: HomeService = {
    get data() {
      return props.data
    },
    get pending() {
      return props.loading
        ? ['needs-you', 'running', 'pull-requests', 'usage', 'recent', 'tasks']
        : (props.pending ?? [])
    },
    get userName() {
      return props.userName
    },
    get storageScope() {
      return props.storageScope
    },
    answer: (approvalId, choiceId) => props.onAnswer?.(approvalId, choiceId),
    openApproval: () => {},
    openRow: (widget, rowId) => props.onOpenRow?.(widget, rowId),
    open: (destination) => props.onOpenApp?.(destination),
    hostFor: () => host,
  }
  const host = createStaticAppHost({ app: { id: 'home', name: 'Home' }, services: { home } })
  return (
    <AppHostProvider host={host}>
      <HomeAppView />
    </AppHostProvider>
  )
}

let dispose: (() => void) | undefined
beforeEach(() => {
  localStorage.clear()
  document.documentElement.classList.add('dark')
})
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const homeRow = (id: string, title: string) => ({
  id,
  title,
  detail: 'adea',
  tone: 'accent' as const,
})
const rowOf = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-home-row]')].find((element) =>
    element.textContent?.includes(title)
  )

const card = (id: string) => document.querySelector<HTMLElement>(`[data-home-widget="${id}"]`)
const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const text = () => document.body.textContent ?? ''
/** What shows: a waiting card keeps its body mounted (it still sets the header) but out of sight. */
const shownText = () => {
  const copy = document.body.cloneNode(true) as HTMLElement
  for (const hidden of copy.querySelectorAll('.hidden')) hidden.remove()
  return copy.textContent ?? ''
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )

test('every built-in widget comes from its app: Home’s own, Pull requests and Usage left', () => {
  expect(widgetContributions().map((widget) => [widget.key, widget.app.id])).toEqual([
    ['pull-requests', 'source-control'],
    ['usage', 'usage'],
    ['needs-you', 'home'],
    ['running', 'home'],
    ['reminders', 'home'],
    ['recent', 'home'],
    ['tasks', 'home'],
  ])
})

test('Home starts on the theme’s color, with the greeting and empty widget states', async () => {
  dispose = render(() => <Home userName="Andrew" />, document.body)
  await settle()
  expect(document.querySelector('img')).toBeNull()
  expect(document.querySelector('[data-home-ground]')?.getAttribute('data-home-ground')).toBe(
    'theme'
  )
  expect(text()).toContain(', Andrew')
  expect(text()).toContain('All clear')
  expect(text()).toContain('Nothing running')
  expect(text()).toContain('No accounts connected')
  expect(text()).not.toContain('Recent sessions')
})

test('each widget draws its card and title at once; only a pending one waits for its rows', async () => {
  dispose = render(
    () => (
      <Home
        data={{ running: [homeRow('r1', 'Fix the header')] }}
        pending={['pull-requests', 'usage']}
      />
    ),
    document.body
  )
  await settle()
  // Running landed: its rows show while the forges and the usage read are still out.
  expect(rowOf('Fix the header')).toBeDefined()
  expect(card('running')?.getAttribute('aria-busy')).toBeNull()
  for (const id of ['pull-requests', 'usage']) {
    expect(card(id)?.getAttribute('aria-busy')).toBe('true')
    expect(card(id)?.querySelector('h2')?.textContent).toBeTruthy()
  }
  expect(shownText()).not.toContain('No open pull requests')
  expect(shownText()).not.toContain('No accounts connected')
})

test('loading draws every card with its title; reminders never wait', async () => {
  dispose = render(() => <Home loading />, document.body)
  await settle()
  expect(document.querySelectorAll('[data-home-widget][aria-busy="true"]').length).toBeGreaterThan(
    0
  )
  expect(text()).toContain('Running now')
  expect(shownText()).not.toContain('Nothing running')
})

test('Needs you answers inline and Focus hides the widgets', async () => {
  const answers: string[] = []
  dispose = render(
    () => (
      <Home
        data={{
          approvals: [
            {
              id: 'a1',
              who: 'Octy',
              title: 'Merge the theme fix?',
              choices: [
                { id: 'yes', label: 'Merge', primary: true },
                { id: 'no', label: 'Not yet' },
              ],
            },
          ],
        }}
        onAnswer={(id, choice) => answers.push(`${id}:${choice}`)}
      />
    ),
    document.body
  )
  await settle()
  expect(text()).toContain('Merge the theme fix?')
  button('Merge: Merge the theme fix?')!.click()
  await settle()
  expect(answers).toEqual(['a1:yes'])
  expect(text()).toContain('All clear')
  expect(text()).not.toContain('need you')
  expect(text()).not.toContain('Approvals still notify you.')
  button('Focus')!.click()
  await settle()
  expect(text()).not.toContain('All clear')
  expect(text()).toContain('Approvals still notify you.')
})

test('widgets sit in two columns: Running, PRs and Usage, then Needs you and Reminders', async () => {
  dispose = render(() => <Home />, document.body)
  await settle()
  const columns = [...document.querySelectorAll('section[aria-label]')].reduce<string[][]>(
    (all, section) => {
      const column = section.parentElement!
      const index = [...column.parentElement!.children].indexOf(column)
      ;(all[index] ??= []).push(section.getAttribute('aria-label')!)
      return all
    },
    []
  )
  expect(columns).toEqual([
    ['Running now', 'Pull requests', 'Usage left'],
    ['Needs you', 'Reminders'],
  ])
})

test('Alt+Arrow on a card moves it and Home keeps the layout', async () => {
  dispose = render(() => <Home />, document.body)
  await settle()
  const grip = button('Move Needs you')!
  grip.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true })
  )
  await settle()
  expect(readHomeSettings(() => localStorage).layout[0]).toEqual([
    'needs-you',
    'running',
    'pull-requests',
    'usage',
    'tasks',
  ])
  button('Move Needs you')!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })
  )
  await settle()
  expect(readHomeSettings(() => localStorage).layout[0].slice(0, 2)).toEqual([
    'running',
    'needs-you',
  ])
})

test('a change to Home keeps what another window changed, and a copy of settings that do not read', async () => {
  const moveNeedsYou = async (key: string) => {
    button('Move Needs you')!.dispatchEvent(
      new KeyboardEvent('keydown', { key, altKey: true, bubbles: true })
    )
    await settle()
  }
  dispose = render(() => <Home />, document.body)
  await settle()
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...sceneSettings, color: '#112233' })
  )
  await moveNeedsYou('ArrowLeft')
  const saved = readHomeSettings(() => localStorage)
  expect(saved.color).toBe('#112233')
  expect(saved.layout[0]).toContain('needs-you')

  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, '{"color":"#1122')
  await moveNeedsYou('ArrowDown')
  expect(localStorage.getItem(`${HOME_SETTINGS_STORAGE_KEY}:quarantine:v1`)).toBe('{"color":"#1122')
})

test('Customize draws each widget row with the icon its card header draws', async () => {
  const contributed = widgetContributions()
  const widgets = Object.fromEntries(contributed.map(({ key }) => [key, true]))
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify({ ...sceneSettings, widgets }))
  dispose = render(
    () => (
      <>
        <Home />
        <HomeCustomizeSheet
          open
          onOpenChange={() => {}}
          settings={defaultHomeSettings}
          widgets={contributed.map((widget) => ({ ...widget, id: widget.key, body: () => null }))}
          theme="dark"
          onChange={() => {}}
          hasUpload={false}
          onUploaded={() => {}}
        />
      </>
    ),
    document.body
  )
  await settle()
  for (const { key, title } of contributed) {
    const row = document.querySelector(`[data-home-widget-row="${key}"]`)!
    expect(row.textContent).toContain(title)
    const rowIcon = row.querySelector('svg')!.getAttribute('class')
    const cardIcon = document
      .querySelector(`[data-home-widget="${key}"] svg`)!
      .getAttribute('class')
    expect(rowIcon).toBeTruthy()
    expect(rowIcon).toBe(cardIcon)
  }
})

test('Usage left draws one centered semicircle per subscription, switches to bars and remembers it', async () => {
  const opened: string[] = []
  const usage = ['Claude 5-hour', 'Claude week', 'OpenCode month'].map((label, index) => ({
    id: String(index),
    label,
    percentLeft: 60 - index * 25,
    resets: 'resets soon',
  }))
  dispose = render(
    () => <Home data={{ usage }} onOpenApp={(app) => opened.push(app)} />,
    document.body
  )
  await settle()
  const meters = [...document.querySelectorAll('[role="meter"]')]
  expect(meters.map((meter) => meter.getAttribute('aria-valuenow'))).toEqual(['60', '35', '10'])
  expect(meters[0]!.getAttribute('title')).toBe('Claude 5-hour · resets soon')
  // The tooltip only shows on hover, so the meter says when it resets too.
  expect(meters[0]!.getAttribute('aria-valuetext')).toBe('60% left, resets soon')
  expect(meters[0]!.closest('.grid')!.className).toContain('grid-cols-3')
  expect(meters.map((meter) => meter.getAttribute('data-shape'))).toEqual([
    'semicircle',
    'semicircle',
    'semicircle',
  ])
  expect(meters[0]!.textContent).toContain('60%')
  expect(meters[0]!.querySelectorAll('svg circle')).toHaveLength(0)
  // The arc warns as a quota runs low: accent, then warning under a quarter.
  expect(
    meters.map((meter) => meter.querySelectorAll('svg path')[1]!.getAttribute('class'))
  ).toEqual(['stroke-primary', 'stroke-primary', 'stroke-warning'])
  meters[0]!.closest('button')!.click()
  expect(opened).toEqual(['providers'])
  // One toggle, like a theme switch: it names the view a click turns to.
  expect(button('Show as rings')).toBeUndefined()
  button('Show as bars')!.focus()
  button('Show as bars')!.click()
  await settle()
  expect(document.activeElement).toBe(button('Show as rings')!)
  expect(rowOf('Claude 5-hour')!.textContent).toContain('resets soon')
  expect(document.querySelectorAll('[role="meter"]')).toHaveLength(0)
  expect(readHomeSettings(() => localStorage).usageView).toBe('bars')
  button('Show as rings')!.click()
  await settle()
  expect(document.querySelectorAll('[role="meter"]')).toHaveLength(3)
  expect(readHomeSettings(() => localStorage).usageView).toBe('gauges')
})

test('Usage left with subscriptions and API credits is one list, and counts only what it hides', async () => {
  const usage = [
    { id: 'claude', label: 'Claude · Week', kind: 'subscription' as const, percentLeft: 40 },
    ...['DeepSeek', 'OpenRouter', 'Moonshot AI', 'Kilo'].map((label) => ({
      id: label,
      label,
      kind: 'api_credits' as const,
      balanceLabel: '$5.00',
    })),
  ]
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...defaultHomeSettings, usageView: 'bars' })
  )
  dispose = render(() => <Home data={{ usage }} />, document.body)
  await settle()
  const widget = card('usage')!
  // Home measures and fits the rows of one list per card: a second one would never be measured.
  expect(widget.querySelectorAll('[data-home-list]')).toHaveLength(1)
  const rows = [...widget.querySelectorAll('[data-home-row]')]
  expect(rows).toHaveLength(5)
  const out = rows.filter((row) => row.getAttribute('aria-hidden') === 'true').length
  expect(out).toBe(2)
  expect(widget.textContent).toContain(`+${out}`)
})

const creditAccounts = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `credits-${index}`,
    label: 'OpenRouter',
    kind: 'api_credits' as const,
    balanceLabel: '$12,345.67',
  }))

const creditGrid = async (count: number) => {
  dispose?.()
  dispose = render(() => <Home data={{ usage: creditAccounts(count) }} />, document.body)
  await settle()
  return card('usage')!.querySelector('.grid')!
}

test('three gauges a row or more wrap to two where the card is too narrow for a balance', async () => {
  for (const count of [3, 4]) {
    const row = await creditGrid(count)
    expect(row.parentElement!.classList.contains('@container')).toBe(true)
    expect(row.classList.contains('grid-cols-2')).toBe(true)
    expect(row.className).toMatch(new RegExp(`@min-\\[[\\d.]+em\\]:grid-cols-${count}\\b`))
  }
})

test('rows draw a state dot, a reference and a figure, and the header opens the widget’s view', async () => {
  const opened: string[] = []
  dispose = render(
    () => (
      <Home
        data={{
          running: [
            {
              id: 's1',
              title: 'Usage store',
              detail: 'adea · feat/usage',
              tone: 'accent',
              live: true,
              meta: '12m',
            },
          ],
          pullRequests: [
            {
              id: 'p1',
              title: 'Tokens',
              reference: '!12',
              tone: 'danger',
              status: 'Checks failing',
            },
            {
              id: 'p2',
              title: 'Home',
              reference: '!228',
              tone: 'success',
              status: 'Checks passed',
              review: true,
            },
          ],
        }}
        onOpenApp={(app) => opened.push(app)}
        onOpenRow={(widget, row) => opened.push(`${widget}:${row}`)}
      />
    ),
    document.body
  )
  await settle()
  const running = document.querySelector('[data-home-widget="running"]')!
  expect(running.querySelector('.animate-ping')?.className).toContain('bg-primary')
  expect(running.textContent).toContain('12m')
  const prs = document.querySelector('[data-home-widget="pull-requests"]')!
  const bar = prs.querySelector('[role="img"]')!
  expect(bar.getAttribute('aria-label')).toBe('1 Checks failing, 1 Checks passed')
  // Segments run good to bad, whatever the row order.
  expect([...bar.children].map((segment) => segment.className.match(/bg-\w+/)?.[0])).toEqual([
    'bg-success',
    'bg-destructive',
  ])
  expect(prs.querySelector('[aria-label="Review requested"]')).not.toBeNull()
  ;[...prs.querySelectorAll('button')].find((b) => b.textContent?.includes('Tokens'))!.click()
  ;[...prs.querySelectorAll('button')]
    .find((b) => b.textContent?.trim() === 'Pull requests')!
    .click()
  expect(opened).toEqual(['pull-requests:p1', 'source-control'])
})

test('a long pull request title gives way to the repository beside it', async () => {
  const pull = { title: 'Fix the login page '.repeat(9), reference: '#12', status: 'Open' }
  dispose = render(
    () => <Home data={{ pullRequests: [{ ...pull, id: 'p1', detail: 'web' }] }} />,
    document.body
  )
  await settle()
  const name = [...card('pull-requests')!.querySelectorAll('span')].find(
    (span) => span.textContent === 'web'
  )!
  expect(name.className).toContain('shrink-0')
  expect(name.className).not.toContain('basis-0')
})

test('Pull requests offers Connect when no forge is connected', async () => {
  const opened: string[] = []
  dispose = render(
    () => <Home data={{ pullRequestsDisconnected: true }} onOpenApp={(app) => opened.push(app)} />,
    document.body
  )
  await settle()
  expect(text()).toContain('Not connected')
  button('Connect')!.click()
  expect(opened).toEqual(['source-control'])
})

test('Tasks says when they could not be read, not that none are open', async () => {
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...defaultHomeSettings, widgets: { tasks: true } })
  )
  dispose = render(() => <Home data={{ tasksUnavailable: true }} />, document.body)
  await settle()
  expect(card('tasks')!.textContent).toContain('Couldn’t load tasks')
  expect(card('tasks')!.textContent).not.toContain('No open tasks')
})

test('Pull requests says when they could not be read, not that none are open', async () => {
  dispose = render(() => <Home data={{ pullRequestsUnavailable: true }} />, document.body)
  await settle()
  expect(card('pull-requests')!.textContent).toContain('Couldn’t load pull requests')
  expect(card('pull-requests')!.textContent).not.toContain('No open pull requests')
})

test('Usage left says when it could not be read, not that no account is connected', async () => {
  dispose = render(() => <Home data={{ usageUnavailable: true }} />, document.body)
  await settle()
  expect(card('usage')!.textContent).toContain('Couldn’t load usage')
  expect(card('usage')!.textContent).not.toContain('No accounts connected')
})

test('Needs you and Running now say when they could not be read, not that nothing waits or runs', async () => {
  dispose = render(
    () => <Home data={{ approvals: [], needsYouUnavailable: true, sessionsUnavailable: true }} />,
    document.body
  )
  await settle()
  expect(card('needs-you')!.textContent).toContain('Couldn’t load what needs you')
  expect(card('needs-you')!.textContent).not.toContain('All clear')
  expect(card('running')!.textContent).toContain('Couldn’t load sessions')
  expect(card('running')!.textContent).not.toContain('Nothing running')
})

test('reminders are kept per workspace and Today’s focus per day', async () => {
  localStorage.setItem(
    'adea:home-reminders:v1:w1',
    JSON.stringify([{ id: 'a', text: 'Ship Home', done: false }])
  )
  localStorage.setItem('adea:home-focus:v1', 'old undated focus')
  dispose = render(() => <Home storageScope="w1" />, document.body)
  await settle()
  expect(text()).toContain('Ship Home')
  const focus = document.querySelector<HTMLInputElement>('#home-focus')!
  expect(focus.value).toBe('')
  focus.value = 'Wire live widgets'
  focus.dispatchEvent(new InputEvent('input', { bubbles: true }))
  const day = Object.keys(localStorage).find((key) =>
    /^adea:home-focus:v1:\d{4}-\d{2}-\d{2}$/.test(key)
  )
  expect(day && localStorage.getItem(day)).toBe('Wire live widgets')
})

test('a long reminder may shrink, so it ends before its due time and the Remove button', async () => {
  localStorage.setItem(
    'adea:home-reminders:v1',
    JSON.stringify([{ id: 'a', text: 'word '.repeat(60).trim(), done: false }])
  )
  dispose = render(() => <Home />, document.body)
  await settle()
  const box = document.querySelector('[data-home-widget="reminders"] [data-slot="checkbox"]')!
  // The label sits in the checkbox's own grid, whose items never shrink below their text unasked.
  expect(box.querySelector('label .truncate')).not.toBeNull()
  expect(box.querySelector('label')!.classList.contains('min-w-0')).toBe(true)
})

test('a reminder past its due time reads in the warning color', async () => {
  const past = new Date(Date.now() - 3_600_000).toISOString()
  localStorage.setItem(
    'adea:home-reminders:v1',
    JSON.stringify([{ id: 'a', text: 'Send notes', done: false, due: past }])
  )
  dispose = render(() => <Home />, document.body)
  await settle()
  const label = [...document.querySelectorAll('span')].find(
    (span) =>
      span.className.includes('tabular-nums') &&
      span.className.includes('text-xs') &&
      span.hasAttribute('title') &&
      span.closest('[data-home-widget="reminders"]')
  )
  expect(label?.className).toContain('text-warning')
})

test('a refresh that changes one row leaves the other rows drawn as they were', async () => {
  const { createSignal } = await import('solid-js')
  const [running, setRunning] = createSignal([
    homeRow('s1', 'Usage store'),
    homeRow('s2', 'Relay pin'),
  ])
  dispose = render(() => <Home data={{ running: running() }} />, document.body)
  await settle()
  const kept = rowOf('Usage store')
  const keptButton = kept?.querySelector('button')
  setRunning([homeRow('s1', 'Usage store'), homeRow('s2', 'Relay pin, reviewed')])
  await settle()
  expect(rowOf('Usage store')).toBe(kept)
  expect(kept?.querySelector('button')).toBe(keptButton)
  expect(rowOf('Relay pin, reviewed')).toBeDefined()
})

test('Needs you shows an item again when its answer failed', async () => {
  const { createSignal } = await import('solid-js')
  const item = {
    id: 'a1',
    who: 'Octy',
    title: 'Merge the theme fix?',
    choices: [
      { id: 'yes', label: 'Merge', primary: true },
      { id: 'no', label: 'Not yet' },
    ],
  }
  const [approvals, setApprovals] = createSignal([item])
  dispose = render(
    () => <Home data={{ approvals: approvals() }} onAnswer={() => setApprovals([])} />,
    document.body
  )
  await settle()
  button('Merge: Merge the theme fix?')!.click()
  await settle()
  expect(text()).not.toContain('Merge the theme fix?')
  setApprovals([item])
  await settle()
  expect(text()).toContain('Merge the theme fix?')
})

const REMINDERS = 'adea:home-reminders:v1'
const addReminder = async (words: string) => {
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Add a reminder"]')!
  field.value = words
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle()
}
const savedReminders = () =>
  (JSON.parse(localStorage.getItem(REMINDERS) ?? '[]') as { text: string }[]).map((r) => r.text)

test('reminders that cannot be read are kept, not replaced by an empty list', async () => {
  for (const saved of ['[{"id":"a","text":"Call the ba', '{"list":[]}']) {
    localStorage.clear()
    localStorage.setItem(REMINDERS, saved)
    dispose = render(() => <Home />, document.body)
    await settle()
    expect(localStorage.getItem(REMINDERS)).toBe(saved)
    await addReminder('Water plants')
    expect(savedReminders()).toEqual(['Water plants'])
    expect(localStorage.getItem(`${REMINDERS}:quarantine:v1`)).toBe(saved)
    dispose()
    document.body.innerHTML = ''
  }
})

test('a reminder this version cannot show stays saved beside the others', async () => {
  const later = { id: 'b', text: 'Later', done: false, due: { every: 'week' } }
  localStorage.setItem(
    REMINDERS,
    JSON.stringify([{ id: 'a', text: 'Call', done: false, color: 'red' }, later])
  )
  dispose = render(() => <Home />, document.body)
  await settle()
  await addReminder('Water plants')
  const saved = JSON.parse(localStorage.getItem(REMINDERS)!)
  expect(saved).toContainEqual(later)
  expect(saved).toContainEqual({ id: 'a', text: 'Call', done: false, color: 'red' })
  expect(saved).toHaveLength(3)
})

test('two windows adding reminders keep both, and each shows the other’s', async () => {
  dispose = render(() => <Home />, document.body)
  await settle()
  // The other window saves its own while this one is open.
  localStorage.setItem(
    REMINDERS,
    JSON.stringify([{ id: 'w2', text: 'Second window', done: false }])
  )
  await addReminder('First window')
  expect(savedReminders()).toEqual(['Second window', 'First window'])
  localStorage.setItem(REMINDERS, JSON.stringify([{ id: 'w3', text: 'Third', done: false }]))
  window.dispatchEvent(new StorageEvent('storage', { key: REMINDERS }))
  await settle()
  expect(text()).toContain('Third')
})

test('a reminder that could not be saved says so and stays on screen', async () => {
  const { toast } = await import('@adea-ai/ui/components/ui/toast')
  const shown = spyOn(toast, 'error')
  dispose = render(() => <Home />, document.body)
  await settle()
  // happy-dom's storage is a proxy that a spy cannot reach, so the whole object is swapped.
  const real = window.localStorage
  let refused = 0
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => real.getItem(key),
      setItem: () => {
        refused += 1
        throw new DOMException('full', 'QuotaExceededError')
      },
    },
  })
  try {
    await addReminder('Water plants')
    await addReminder('Feed cat')
  } finally {
    Object.defineProperty(window, 'localStorage', { configurable: true, value: real })
  }
  expect(refused).toBe(2)
  expect(text()).toContain('Water plants')
  expect(text()).toContain('Feed cat')
  expect(shown).toHaveBeenCalled()
  // Room again: the next change saves them all.
  await addReminder('Pay rent')
  expect(savedReminders()).toEqual(['Water plants', 'Feed cat', 'Pay rent'])
  shown.mockRestore()
})

test('damaged reminders with no room for a copy are not saved over', async () => {
  const damaged = '[{"id":"a","text":"Call the ba'
  localStorage.setItem(REMINDERS, damaged)
  const real = window.localStorage
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => real.getItem(key),
      setItem: (key: string, value: string) => {
        if (key.includes('quarantine')) throw new DOMException('full', 'QuotaExceededError')
        real.setItem(key, value)
      },
    },
  })
  try {
    dispose = render(() => <Home />, document.body)
    await settle()
    await addReminder('Water plants')
    await addReminder('Feed cat')
  } finally {
    Object.defineProperty(window, 'localStorage', { configurable: true, value: real })
  }
  expect(localStorage.getItem(REMINDERS)).toBe(damaged)
  expect(text()).toContain('Water plants')
  expect(text()).toContain('Feed cat')
  // Room again: the damaged list is copied, then the new ones are saved.
  await addReminder('Pay rent')
  expect(localStorage.getItem(`${REMINDERS}:quarantine:v1`)).toBe(damaged)
  expect(savedReminders()).toEqual(['Water plants', 'Feed cat', 'Pay rent'])
})

const reminders = (...texts: string[]) =>
  localStorage.setItem(
    'adea:home-reminders:v1',
    JSON.stringify(texts.map((line) => ({ id: line, text: line, done: false })))
  )
const active = () => document.activeElement as HTMLElement | null
const painted = () => new Promise((resolve) => requestAnimationFrame(resolve))

const ask = (id: string, title: string) => ({
  id,
  who: 'Octy',
  title,
  choices: [
    { id: 'yes', label: 'Merge', primary: true },
    { id: 'no', label: 'Not yet' },
  ],
})

test('answers name their ask, and answering by key moves focus to the next ask', async () => {
  dispose = render(
    () => <Home data={{ approvals: [ask('a1', 'Theme fix?'), ask('a2', 'Relay pin?')] }} />,
    document.body
  )
  await settle()
  expect(button('Not yet: Relay pin?')).toBeDefined()
  const first = button('Merge: Theme fix?')!
  first.focus()
  first.click()
  await settle()
  expect(button('Merge: Theme fix?')).toBeUndefined()
  expect(active()!.closest('[data-home-row]')?.textContent).toContain('Relay pin?')
  button('Merge: Relay pin?')!.focus()
  button('Merge: Relay pin?')!.click()
  await settle()
  expect(active()!.closest('[data-home-widget]')).toBe(card('needs-you'))
})

test('ticking a reminder keeps focus on its checkbox', async () => {
  reminders('Send notes', 'Call back')
  dispose = render(() => <Home />, document.body)
  await settle()
  const box = card('reminders')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  box.focus()
  box.click()
  await settle()
  expect(box.checked).toBe(true)
  expect(box.isConnected).toBe(true)
  expect(active()).toBe(box)
})

test('removing a reminder by key moves focus to the next one, then to the add field', async () => {
  reminders('Send notes', 'Call back')
  dispose = render(() => <Home />, document.body)
  await settle()
  button('Remove Call back')!.focus()
  button('Remove Call back')!.click()
  await settle()
  expect(active()!.getAttribute('aria-label')).toBe('Remove Send notes')
  active()!.click()
  await settle()
  expect(active()!.tagName).toBe('INPUT')
  expect(active()!.closest('[data-home-widget]')).toBe(card('reminders'))
})

test('Enter on Today’s focus moves keyboard focus to its Edit button', async () => {
  dispose = render(() => <Home />, document.body)
  await settle()
  const focus = document.querySelector<HTMLInputElement>('#home-focus')!
  focus.focus()
  focus.value = 'Ship Home'
  focus.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  focus.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  await painted()
  await settle()
  expect(active()!.getAttribute('aria-label')).toBe('Edit focus')
})

const said = () =>
  [...document.querySelectorAll('[role="status"]')]
    .map((status) => status.textContent ?? '')
    .find((line) => line.includes(' moved'))

test('each keyboard move says where the card is now', async () => {
  dispose = render(() => <Home />, document.body)
  await settle()
  const press = async (key: string) => {
    button('Move Needs you')!.dispatchEvent(
      new KeyboardEvent('keydown', { key, altKey: true, bubbles: true })
    )
    await settle()
  }
  await press('ArrowLeft')
  expect(said()).toBe('Needs you moved to column 1 of 2, position 1 of 4.')
  await press('ArrowDown')
  expect(said()).toBe('Needs you moved to column 1 of 2, position 2 of 4.')
})

test('a row says its status in words, not only by the color of its dot', async () => {
  dispose = render(
    () => <Home data={{ running: [{ ...homeRow('r1', 'Fix the header'), status: 'Waiting' }] }} />,
    document.body
  )
  await settle()
  expect(rowOf('Fix the header')!.querySelector('button')!.textContent).toContain('Waiting')
})

test('Focus keeps one name while its pressed state changes', async () => {
  dispose = render(() => <Home />, document.body)
  await settle()
  const toggle = button('Focus')!
  expect(toggle.getAttribute('aria-pressed')).toBe('false')
  toggle.click()
  await settle()
  expect(toggle.getAttribute('aria-label')).toBe('Focus')
  expect(toggle.getAttribute('aria-pressed')).toBe('true')
})

const reduceMotion = () => {
  const { matchMedia } = window
  window.matchMedia = ((query: string) => ({
    ...matchMedia.call(window, query),
    matches: query.includes('reduced-motion'),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as typeof window.matchMedia
  return () => {
    window.matchMedia = matchMedia
  }
}

test('with reduced motion a scene shows its still, not its endless loop', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  const restore = reduceMotion()
  try {
    dispose = render(() => <Home />, document.body)
    await settle()
    const shown = [...document.querySelectorAll('img')].map((image) => image.getAttribute('src'))
    expect(shown).toEqual([expect.stringMatching(/-still\.webp$/)])
  } finally {
    restore()
  }
})

/** An IndexedDB request that succeeds with `result`. */
const answer = (result: unknown) => {
  const request = Object.assign(new EventTarget(), { result })
  queueMicrotask(() => request.dispatchEvent(new Event('success')))
  return request
}

/** An IndexedDB that holds one uploaded background. */
const uploadStore = (upload: Blob) => {
  const transaction = () => {
    const done = new EventTarget()
    const get = () => {
      const request = answer(upload)
      request.addEventListener('success', () =>
        queueMicrotask(() => done.dispatchEvent(new Event('complete')))
      )
      return request
    }
    return Object.assign(done, { objectStore: () => ({ get }) })
  }
  return { open: () => answer({ transaction, close: () => {} }) }
}

test('with reduced motion an uploaded loop is drawn once, not played', async () => {
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...sceneSettings, background: 'upload' })
  )
  const restore = reduceMotion()
  Object.assign(globalThis, { indexedDB: uploadStore(new Blob(['loop'], { type: 'image/webp' })) })
  try {
    dispose = render(() => <Home />, document.body)
    await settle()
    expect(document.querySelectorAll('canvas')).toHaveLength(1)
    expect(document.querySelector('img[src^="blob:"]')).toBeNull()
  } finally {
    Reflect.deleteProperty(globalThis, 'indexedDB')
    restore()
  }
})

const reminderInput = () =>
  document.querySelector<HTMLInputElement>('input[aria-label="Add a reminder"]')!
const type = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

test('a reminder added in another window stays when this window adds one', async () => {
  const key = 'adea:home-reminders:v1:w1'
  dispose = render(() => <Home storageScope="w1" />, document.body)
  await settle()
  const other = JSON.stringify([{ id: 'a', text: 'From the other window', done: false }])
  localStorage.setItem(key, other)
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: other }))
  await settle()
  expect(rowOf('From the other window')).toBeDefined()
  type(reminderInput(), 'From here')
  await settle()
  reminderInput().form!.requestSubmit()
  await settle()
  expect(
    JSON.parse(localStorage.getItem(key)!).map((reminder: { text: string }) => reminder.text)
  ).toEqual(['From the other window', 'From here'])
})

test('ticking a reminder from the keyboard keeps focus on it', async () => {
  localStorage.setItem(
    'adea:home-reminders:v1',
    JSON.stringify([
      { id: 'a', text: 'Send notes', done: false },
      { id: 'b', text: 'Ship Home', done: false },
    ])
  )
  dispose = render(() => <Home />, document.body)
  await settle()
  const box = rowOf('Ship Home')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  box.focus()
  box.click()
  await settle()
  expect(JSON.parse(localStorage.getItem('adea:home-reminders:v1')!)[1].done).toBe(true)
  expect(box.checked).toBe(true)
  expect(box.isConnected).toBe(true)
  expect(document.activeElement === box).toBe(true)
})

test('a reminder being typed stays when an installed app joins Home', async () => {
  const { registerApps, unregisterApp } = await import('@adea-ai/app-sdk/registry')
  dispose = render(() => <Home storageScope="typing" />, document.body)
  await settle()
  type(reminderInput(), 'Half a remi')
  await settle()
  const { origin: _, ...app } = widgetContributions()[2]!.app
  registerApps([{ ...app, id: 'com.example.notes' }], 'installed')
  try {
    await settle()
    expect(card('com-example-notes-running')).not.toBeNull()
    expect(reminderInput().value).toBe('Half a remi')
  } finally {
    unregisterApp('com.example.notes')
  }
})

test('a reminder being typed is still there after Focus, and stays in its workspace', async () => {
  const { createSignal } = await import('solid-js')
  const [scope, setScope] = createSignal('draft-one')
  dispose = render(() => <Home storageScope={scope()} />, document.body)
  await settle()
  type(reminderInput(), 'Half a remi')
  await settle()
  button('Focus')!.click()
  await settle()
  expect(reminderInput()).toBeNull()
  button('Focus')!.click()
  await settle()
  expect(reminderInput().value).toBe('Half a remi')
  setScope('draft-two')
  await settle()
  expect(reminderInput().value).toBe('')
  setScope('draft-one')
  await settle()
  expect(reminderInput().value).toBe('Half a remi')
  reminderInput().form!.requestSubmit()
  await settle()
  expect(reminderInput().value).toBe('')
  expect(rowOf('Half a remi')).toBeDefined()
})

test('a half-typed reminder does not show to the next account in the same workspace', async () => {
  localStorage.setItem(ACCOUNT_STORAGE_OWNER_KEY, 'account-one')
  dispose = render(() => <Home storageScope="shared" />, document.body)
  await settle()
  type(reminderInput(), 'Only for me')
  await settle()
  expect(reminderInput().value).toBe('Only for me')
  // Another account signs in while Home is open.
  adoptAccountStorage('account-two')
  await settle()
  expect(reminderInput().value).toBe('')
  button('Focus')!.click()
  await settle()
  button('Focus')!.click()
  await settle()
  expect(reminderInput().value).toBe('')
})

test('Today past five shows its time in the time list', async () => {
  setSystemTime(new Date(2026, 5, 10, 18, 23))
  try {
    dispose = render(() => <Home storageScope="due" />, document.body)
    await settle()
    button('Due')!.click()
    await settle()
    button('Today')!.click()
    await settle()
    const time = document.querySelector<HTMLSelectElement>('select[aria-label="Time"]')!
    expect(time.value).toBe('19:23')
    button('Clear')!.click()
    await settle()
    expect(time.value).toBe('')
  } finally {
    setSystemTime()
  }
})

test('the time list writes times as the reminders do, with the clock off too', async () => {
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...defaultHomeSettings, clock: 'off' })
  )
  dispose = render(() => <Home storageScope="due" />, document.body)
  await settle()
  button('Due')!.click()
  await settle()
  const time = document.querySelector<HTMLSelectElement>('select[aria-label="Time"]')!
  const evening = [...time.options].find((option) => option.value === '19:30')!
  const due = new Date(2026, 5, 10, 19, 30)
  expect(evening.textContent).toBe(homeReminderDueLabel(due.toISOString(), due, 'off')!.short)
})

test('a refresh keeps keyboard focus on the row it was on, wherever that row moves', async () => {
  const { createSignal } = await import('solid-js')
  const [running, setRunning] = createSignal([
    { ...homeRow('s1', 'Usage store'), meta: '1m' },
    { ...homeRow('s2', 'Relay pin'), meta: '4m' },
  ])
  dispose = render(() => <Home data={{ running: running() }} />, document.body)
  await settle()
  const focused = rowOf('Relay pin')!.querySelector('button')!
  focused.focus()
  setRunning([
    { ...homeRow('s0', 'Just started'), meta: '2s' },
    { ...homeRow('s1', 'Usage store'), meta: '2m' },
    { ...homeRow('s2', 'Relay pin'), meta: '5m' },
  ])
  await settle()
  expect(document.activeElement === focused).toBe(true)
  expect(rowOf('Relay pin')!.textContent).toContain('5m')
  expect(
    [...card('running')!.querySelectorAll('[data-home-row]')].map((row) => row.textContent)
  ).toEqual(['Just startedadea2s', 'Usage storeadea2m', 'Relay pinadea5m'])
})

const approveOrDeny = (id: string) => ({
  id,
  who: 'Octy',
  title: `Merge ${id}?`,
  choices: [
    { id: 'yes', label: 'Approve', primary: true },
    { id: 'no', label: 'Deny' },
  ],
})

// Each answer names its ask: the first one drawn is the one under the pointer.
const approve = () => document.querySelector<HTMLElement>('button[aria-label^="Approve: "]')

test('a double click on Approve answers one item, and so does a held Enter', async () => {
  const { createSignal } = await import('solid-js')
  const [approvals, setApprovals] = createSignal([
    approveOrDeny('a1'),
    approveOrDeny('a2'),
    approveOrDeny('a3'),
  ])
  const answers: string[] = []
  dispose = render(
    () => (
      <Home
        data={{ approvals: approvals() }}
        onAnswer={(id) => {
          answers.push(id)
          setApprovals((all) => all.filter((item) => item.id !== id))
        }}
      />
    ),
    document.body
  )
  await settle()
  const press = async (detail: number) => {
    // What lies under the pointer now, as the browser finds it for each click of a double click.
    approve()!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
    await settle()
  }
  await press(1)
  await press(2)
  expect(answers).toEqual(['a1'])
  // The keyboard (detail 0) still answers. Focus moves to the next item itself, not its Approve,
  // and a key still held down presses nothing there.
  approve()!.focus()
  await press(0)
  expect(answers).toEqual(['a1', 'a2'])
  expect(document.activeElement?.textContent).toContain('Merge a3?')
  const held = new KeyboardEvent('keydown', {
    key: 'Enter',
    repeat: true,
    bubbles: true,
    cancelable: true,
  })
  document.activeElement!.dispatchEvent(held)
  expect(held.defaultPrevented).toBe(true)
  // The last answer leaves no item: focus goes to the card's own button.
  approve()!.focus()
  await press(0)
  expect(answers).toEqual(['a1', 'a2', 'a3'])
  expect(document.activeElement?.closest('header')?.textContent).toContain('Needs you')
})

const usageAccount = (id: string) => ({
  id,
  kind: 'subscription' as const,
  label: id,
  percentLeft: 50,
})

test('switching Usage left between rings and bars keeps focus on the switch', async () => {
  const { createSignal } = await import('solid-js')
  const [usage, setUsage] = createSignal(['a', 'b', 'c', 'd', 'e'].map(usageAccount))
  dispose = render(() => <Home data={{ usage: usage() }} />, document.body)
  await settle()
  const toggle = button('Show as bars')!
  toggle.focus()
  toggle.click()
  await settle()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Show as rings')
  setUsage((all) => all.slice(0, 4))
  await settle()
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Show as rings')
})

test('a long list of tasks keeps every state in the card’s bar', async () => {
  const tasks = [
    ...Array.from({ length: 150 }, (_, index) => homeRow(`t${index}`, `Task ${index}`)),
    { ...homeRow('blocked', 'Blocked task'), tone: 'danger' as const },
  ]
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...defaultHomeSettings, widgets: { tasks: true } })
  )
  dispose = render(() => <Home data={{ tasks }} />, document.body)
  await settle()
  const segments = [...card('tasks')!.querySelector('[role="img"]')!.children]
  // Each segment is at least 4 px with a 2 px gap: more than about 45 run past a card's edge.
  expect(segments.length).toBeLessThanOrEqual(45)
  expect(segments.at(-1)!.className).toContain('bg-destructive')
})

const storeReminders = (scope: string, count: number) =>
  localStorage.setItem(
    `adea:home-reminders:v1:${scope}`,
    JSON.stringify(
      Array.from({ length: count }, (_, index) => ({
        id: `r${index}`,
        text: `Reminder ${index}`,
        done: false,
      }))
    )
  )

test('reminders the card has no room for open from its +N, past the 24 it draws', async () => {
  storeReminders('many', 30)
  dispose = render(() => <Home storageScope="many" />, document.body)
  await settle()
  const all = button('All reminders')!
  expect(all.textContent).toBe('+27')
  all.click()
  await settle()
  const list = document.querySelector<HTMLElement>('[data-reminder-list]')!
  expect(list.querySelectorAll('input[type="checkbox"]')).toHaveLength(30)
  // The list scrolls; its rows keep their height instead of squeezing to fit.
  expect(list.firstElementChild!.classList.contains('shrink-0')).toBe(true)
  // The oldest one, which the card never draws. The list stays open while it changes.
  const oldest = [...list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!
  oldest.click()
  await settle()
  expect(JSON.parse(localStorage.getItem('adea:home-reminders:v1:many')!)[0].done).toBe(true)
  expect(oldest.isConnected).toBe(true)
  list.querySelector<HTMLButtonElement>('button[aria-label="Remove Reminder 0"]')!.click()
  await settle()
  expect(list.isConnected).toBe(true)
  expect(button('All reminders')!.textContent).toBe('+26')
})

test('a due time already past, picked alone, is tomorrow; correcting it goes back to today', async () => {
  setSystemTime(new Date(2026, 5, 10, 15, 0))
  try {
    dispose = render(() => <Home storageScope="past" />, document.body)
    await settle()
    button('Due')!.click()
    await settle()
    const pick = async (time: string) => {
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="Time"]')!
      select.value = time
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await settle()
    }
    const add = async (name: string) => {
      type(reminderInput(), name)
      await settle()
      reminderInput().form!.requestSubmit()
      await settle()
      const stored = JSON.parse(localStorage.getItem('adea:home-reminders:v1:past')!)
      return new Date(stored.at(-1).due)
    }
    await pick('08:00')
    expect(await add('Early')).toEqual(new Date(2026, 5, 11, 8, 0))
    await pick('08:00')
    await pick('18:00')
    expect(await add('Tonight')).toEqual(new Date(2026, 5, 10, 18, 0))
    // A day the person picked is kept, whatever the time.
    button('Tomorrow')!.click()
    await settle()
    await pick('18:00')
    expect(await add('Then')).toEqual(new Date(2026, 5, 11, 18, 0))
  } finally {
    setSystemTime()
  }
})

test('removing a reminder from the keyboard moves focus to the next one, then to the field', async () => {
  storeReminders('removing', 2)
  dispose = render(() => <Home storageScope="removing" />, document.body)
  await settle()
  const press = async (detail: number) => {
    const current = document.activeElement as HTMLElement
    current.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
    await settle()
  }
  button('Remove Reminder 1')!.focus()
  await press(0)
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove Reminder 0')
  await press(0)
  expect(rowOf('Reminder 0')).toBeUndefined()
  expect(document.activeElement === reminderInput()).toBe(true)
})

/** Replaced on the object itself: happy-dom binds its own copy of each method. */
const putSetItem = (value: Storage['setItem']) =>
  Object.defineProperty(localStorage, 'setItem', { configurable: true, value })
/** Storage that takes no more, as a full or blocked one; answers with how to free it. */
const fillStorage = () => {
  const { setItem } = localStorage
  putSetItem(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  return () => void putSetItem(setItem)
}

test('a reminder that storage cannot keep is said, and opening Home alone is not', async () => {
  const { toast } = await import('@adea-ai/ui/components/ui/toast')
  const errors = spyOn(toast, 'error')
  const free = fillStorage()
  try {
    dispose = render(() => <Home storageScope="w1" />, document.body)
    await settle()
    expect(errors).not.toHaveBeenCalled()
    type(reminderInput(), 'Water the plants')
    await settle()
    reminderInput().form!.requestSubmit()
    await settle()
    expect(rowOf('Water the plants')).toBeDefined()
    expect(errors.mock.calls.map(([title]) => title)).toEqual(['Reminders not saved'])
  } finally {
    errors.mockRestore()
    free()
  }
})
