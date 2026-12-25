import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AppHostProvider, createStaticAppHost } = await import('@adea-ai/app-sdk/host')
const { widgetContributions } = await import('@adea-ai/app-sdk/registry')
const { HomeCustomizeSheet } = await import('@adea-ai/workspace-ui/home-customize')
const { HOME_SETTINGS_STORAGE_KEY, defaultHomeSettings, readHomeSettings } =
  await import('@adea-ai/workspace-ui/home-settings')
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
  button('Show as bars')!.click()
  await settle()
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

test('with reduced motion a scene shows its still, not its endless loop', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  const matchMedia = window.matchMedia
  window.matchMedia = ((query: string) => ({
    ...matchMedia.call(window, query),
    matches: query.includes('reduced-motion'),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as typeof window.matchMedia
  try {
    dispose = render(() => <Home />, document.body)
    await settle()
    const shown = [...document.querySelectorAll('img')].map((image) => image.getAttribute('src'))
    expect(shown).toEqual([expect.stringMatching(/-still\.webp$/)])
  } finally {
    window.matchMedia = matchMedia
  }
})
