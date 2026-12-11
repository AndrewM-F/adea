import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { HomeView } = await import('../../src/home-view')
const { globalWorkspaceRailSlots } = await import('../../src/global-workspace-rail')
const { HOME_SETTINGS_STORAGE_KEY, defaultHomeSettings, homeColumns, readHomeSettings } =
  await import('../../src/home-settings')
type HomeSettingsV1 = import('../../src/home-settings').HomeSettingsV1

/** Settings with the default scene picked, for the tests that work in the Image tab. */
const sceneSettings: HomeSettingsV1 = {
  ...defaultHomeSettings,
  background: 'catalog',
  backgroundChosen: true,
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

const only = (ids: string[]) => (id: string) => ids.includes(id)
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
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const text = () => document.body.textContent ?? ''
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )

test('Home starts on the theme’s first scene, with the greeting and empty widget states', async () => {
  dispose = render(() => <HomeView userName="Andrew" />, document.body)
  await settle()
  expect(document.querySelector('img')?.getAttribute('src')).toBe('/home/rainy-studio.webp')
  expect(text()).toContain(', Andrew')
  expect(text()).toContain('All clear')
  expect(text()).toContain('Nothing running')
  expect(text()).toContain('No accounts connected')
  expect(text()).not.toContain('Recent sessions')
})

test('each widget draws its card and title at once; only a pending one waits for its rows', async () => {
  dispose = render(
    () => (
      <HomeView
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
  expect(text()).not.toContain('No open pull requests')
  expect(text()).not.toContain('No accounts connected')
})

test('loading draws every card with its title; reminders never wait', async () => {
  dispose = render(() => <HomeView loading />, document.body)
  await settle()
  expect(document.querySelectorAll('[data-home-widget][aria-busy="true"]').length).toBeGreaterThan(
    0
  )
  expect(text()).toContain('Running now')
  expect(text()).not.toContain('Nothing running')
})

test('Needs you answers inline and Focus hides the widgets', async () => {
  const answers: string[] = []
  dispose = render(
    () => (
      <HomeView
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
  button('Merge')!.click()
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
  dispose = render(() => <HomeView />, document.body)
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

test('hidden widgets reflow and an empty column collapses', () => {
  const layout = defaultHomeSettings.layout
  expect(homeColumns(layout, only(['needs-you', 'usage']))).toEqual([['usage'], ['needs-you']])
  expect(homeColumns(layout, only(['running', 'tasks']))).toEqual([['running', 'tasks']])
  expect(homeColumns(layout, () => false)).toEqual([])
})

test('Alt+Arrow on a card moves it and Home keeps the layout', async () => {
  dispose = render(() => <HomeView />, document.body)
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

test('a picked scene draws behind Home', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  dispose = render(() => <HomeView />, document.body)
  await settle()
  expect(document.querySelector('img')?.getAttribute('src')).toBe('/home/rainy-studio.webp')
})

test('on a scene the header sits on a frosted card in the card text color, not bare over the art', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  dispose = render(() => <HomeView />, document.body)
  await settle()
  const header = document.querySelector<HTMLElement>('[data-home-header]')!
  for (const name of ['bg-card/85', 'backdrop-blur-xl', 'text-card-foreground'])
    expect(header.classList.contains(name)).toBe(true)
  expect(header.classList.contains('text-scrim-foreground')).toBe(false)
})

test('a set focus keeps the accent, drawn toward the card text for contrast', async () => {
  dispose = render(() => <HomeView />, document.body)
  await settle()
  const focus = document.querySelector<HTMLInputElement>('#home-focus')!
  focus.value = 'Ship Home'
  focus.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  focus.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  const focusText = document.querySelector('[data-home-focus-text]')!
  expect(focusText.textContent).toBe('Ship Home')
  // The color is the stylesheet's: no other text color competes with it.
  expect(focusText.className).not.toMatch(/\btext-(primary|\[)/)
  const css = await Bun.file(
    new URL('../../../ui/src/styles/conventional-workspace.css', import.meta.url)
  ).text()
  expect(css).toContain('[data-home-focus-text] {\n  color: var(--home-focus-foreground);')
  const theme = await Bun.file(new URL('../../../ui/src/styles/theme.css', import.meta.url)).text()
  expect(theme).toContain(
    '[data-home-focus-text] {\n  --home-focus-foreground: color-mix(in oklch, var(--primary) 70%, var(--card-foreground));'
  )
})

test('a plain color background shows no scene image', async () => {
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...defaultHomeSettings,
      background: 'color',
      backgroundChosen: true,
      color: 'muted',
    })
  )
  dispose = render(() => <HomeView />, document.body)
  await settle()
  expect(document.querySelector('img')).toBeNull()
})

test('the rail puts Home first and clears the active view while Home is open', async () => {
  let opened = 0
  dispose = render(() => {
    const slots = globalWorkspaceRailSlots({
      accountMenu: <span />,
      views: ['agent', 'dev'],
      view: 'agent',
      homeActive: true,
      onOpenHome: () => opened++,
      onOpenPlugins: () => {},
      onOpenAppLibrary: () => {},
      onViewChange: () => {},
    })
    return slots.rail
  }, document.body)
  await settle()
  const labels = [...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))
  expect(labels[0]).toBe('Home')
  expect(button('Home')!.getAttribute('aria-pressed')).toBe('true')
  expect(button('Agent view')!.getAttribute('aria-pressed')).toBeNull()
  button('Home')!.click()
  expect(opened).toBe(1)
})

test('Customize offers Image and Color, with Rotate and Upload as cards in the image row', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  const { createSignal } = await import('solid-js')
  const changes: string[] = []
  const chosen: boolean[] = []
  dispose = render(() => {
    const [settings, setSettings] = createSignal<HomeSettingsV1>(sceneSettings)
    return (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={settings()}
        theme="dark"
        onChange={(next) => {
          changes.push(next.background)
          chosen.push(next.backgroundChosen)
          setSettings(next)
        }}
        hasUpload={false}
        onUploaded={() => {}}
      />
    )
  }, document.body)
  await settle()
  const background = document.querySelector('[aria-label="Background"]')!
  expect([...background.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
    'Image',
    'Color',
  ])
  // Upload is a card beside the scenes, not a tab of its own.
  expect(text()).not.toContain('More soon')
  expect(button('Upload an image')).toBeDefined()
  expect(document.querySelector('[aria-label="Change"]')).toBeNull()
  button('Rotate')!.click()
  await settle()
  expect(changes.at(-1)).toBe('rotate')
  expect(chosen.at(-1)).toBe(true)
  expect(document.querySelector('[aria-label="Change"]')).not.toBeNull()
  button('Rainy studio')!.click()
  await settle()
  expect(changes.at(-1)).toBe('catalog')
  expect(document.querySelector('[aria-label="Change"]')).toBeNull()
  expect(button('Moonlit harbor')).toBeDefined()
  expect(button('Koi garden')).toBeUndefined()
})

test('Customize draws each widget row with the icon its card header draws', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  const { HOME_WIDGETS } = await import('../../src/home-settings')
  const widgets = Object.fromEntries(HOME_WIDGETS.map(({ id }) => [id, true]))
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify({ ...sceneSettings, widgets }))
  dispose = render(
    () => (
      <>
        <HomeView />
        <HomeCustomizeSheet
          open
          onOpenChange={() => {}}
          settings={defaultHomeSettings}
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
  for (const { id, label } of HOME_WIDGETS) {
    const row = document.querySelector(`[data-home-widget-row="${id}"]`)!
    expect(row.textContent).toContain(label)
    const rowIcon = row.querySelector('svg')!.getAttribute('class')
    const cardIcon = document.querySelector(`[data-home-widget="${id}"] svg`)!.getAttribute('class')
    expect(rowIcon).toBeTruthy()
    expect(rowIcon).toBe(cardIcon)
  }
})

test('the Color tab is the Appearance accent control: theme grounds, then Custom', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  let latest = { ...defaultHomeSettings, background: 'color' as const }
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={latest}
        theme="dark"
        onChange={(next) => (latest = next as typeof latest)}
        hasUpload={false}
        onUploaded={() => {}}
      />
    ),
    document.body
  )
  await settle()
  const options = [...document.querySelectorAll('[data-accent-option]')].map((node) =>
    node.getAttribute('data-accent-option')
  )
  expect(options).toEqual(['theme', 'muted', 'card', 'secondary', 'accent'])
  expect(document.querySelector('[data-slot="swatch-custom"]')).not.toBeNull()
  const native = document.querySelector<HTMLInputElement>(
    'input[aria-label="Custom accent color"]'
  )!
  native.value = '#1e3a8a'
  native.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
  expect(latest.color).toBe('#1e3a8a')
})

test('an uploaded image is a card in the image row, and Upload replaces it', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  let latest: HomeSettingsV1 = sceneSettings
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={sceneSettings}
        theme="dark"
        onChange={(next) => (latest = next)}
        hasUpload
        uploadUrl="blob:home-upload"
        onUploaded={() => {}}
      />
    ),
    document.body
  )
  await settle()
  expect(button('Your image')!.querySelector('img')!.getAttribute('src')).toBe('blob:home-upload')
  expect(button('Replace your image')).toBeDefined()
  button('Your image')!.click()
  await settle()
  expect(latest.background).toBe('upload')
})

test('Customize offers the light scenes in light theme and keeps the dark pick', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  let latest: HomeSettingsV1 = sceneSettings
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={sceneSettings}
        theme="light"
        onChange={(next) => (latest = next)}
        hasUpload={false}
        onUploaded={() => {}}
      />
    ),
    document.body
  )
  await settle()
  expect(button('Rainy studio')).toBeUndefined()
  button('Seaside balcony')!.click()
  await settle()
  expect(latest.catalog).toEqual({ dark: 'rainy-studio', light: 'seaside-balcony' })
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
    () => <HomeView data={{ usage }} onOpenApp={(app) => opened.push(app)} />,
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

test('rows draw a state dot, a reference and a figure, and the header opens the widget’s view', async () => {
  const opened: string[] = []
  dispose = render(
    () => (
      <HomeView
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
    () => (
      <HomeView data={{ pullRequestsDisconnected: true }} onOpenApp={(app) => opened.push(app)} />
    ),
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
  dispose = render(() => <HomeView storageScope="w1" />, document.body)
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

test('Enter sets Today’s focus as accent text with Edit and Clear', async () => {
  dispose = render(() => <HomeView />, document.body)
  await settle()
  const focus = document.querySelector<HTMLInputElement>('#home-focus')!
  focus.value = '  Ship Home  '
  focus.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
  // Still typing: the field stays until Enter.
  expect(document.querySelector('#home-focus')).not.toBeNull()
  focus.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  expect(document.querySelector('#home-focus')).toBeNull()
  const set = document.querySelector('[data-home-focus]')!
  expect(set.querySelector('[data-home-focus-text]')?.textContent).toBe('Ship Home')
  const day = Object.keys(localStorage).find((key) => key.startsWith('adea:home-focus:v1:'))
  expect(day && localStorage.getItem(day)).toBe('Ship Home')
  button('Edit focus')!.click()
  await settle()
  expect(document.querySelector<HTMLInputElement>('#home-focus')?.value).toBe('Ship Home')
  document
    .querySelector('#home-focus')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  button('Clear focus')!.click()
  await settle()
  expect(document.querySelector<HTMLInputElement>('#home-focus')?.value).toBe('')
  expect(day && localStorage.getItem(day)).toBe('')
})

test('a reminder past its due time reads in the warning color', async () => {
  const past = new Date(Date.now() - 3_600_000).toISOString()
  localStorage.setItem(
    'adea:home-reminders:v1',
    JSON.stringify([{ id: 'a', text: 'Send notes', done: false, due: past }])
  )
  dispose = render(() => <HomeView />, document.body)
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
  dispose = render(() => <HomeView data={{ running: running() }} />, document.body)
  await settle()
  const kept = rowOf('Usage store')
  const keptButton = kept?.querySelector('button')
  setRunning([homeRow('s1', 'Usage store'), homeRow('s2', 'Relay pin, reviewed')])
  await settle()
  expect(rowOf('Usage store')).toBe(kept)
  expect(kept?.querySelector('button')).toBe(keptButton)
  expect(rowOf('Relay pin, reviewed')).toBeDefined()
})
