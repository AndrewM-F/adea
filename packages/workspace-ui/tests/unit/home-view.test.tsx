import { afterAll, afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { HomeView } = await import('../../src/home-view')
const { useWidgetFrame } = await import('@adea-ai/app-sdk/shell')
const { Inbox } = await import('@lucide/solid')
const { globalWorkspaceRailSlots } = await import('../../src/global-workspace-rail')
await import('../fixtures/built-in-apps')
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { HOME_SETTINGS_STORAGE_KEY, defaultHomeSettings } = await import('../../src/home-settings')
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

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const text = () => document.body.textContent ?? ''
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )

/** A widget body that says its count in the card header, as every app's widget does. */
function CountedBody() {
  const frame = useWidgetFrame()
  frame.header(() => ({ count: 3 }))
  return <p>three things</p>
}

test('a widget body sets its card header while it renders, and Home draws it', async () => {
  // Every app's widget calls `useWidgetFrame().header(...)` in its component body. That write lands
  // inside the card's owned scope; Solid's development build refuses such writes unless the signal
  // allows them, and Home failed to load in Adea (Dev) when it did not. The package's tests run on
  // that build (`--conditions=development`) so this throws here too.
  dispose = render(
    () => (
      <HomeView
        widgets={[
          { id: 'counted', title: 'Counted', icon: Inbox, defaultShown: true, body: CountedBody },
        ]}
      />
    ),
    document.body
  )
  await settle()
  const card = document.querySelector('[data-home-widget="counted"]')
  expect(card?.textContent).toContain('three things')
  expect(card?.querySelector('header')?.textContent).toContain('3')
})

test('a picked scene draws behind Home', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  dispose = render(() => <HomeView widgets={[]} />, document.body)
  await settle()
  expect(document.querySelector('img')?.getAttribute('src')).toBe('/home/rainy-studio.webp')
})

const sources = () => [...document.querySelectorAll('img')].map((img) => img.getAttribute('src'))

test('a scene that cannot be downloaded keeps its still, says so, and loads once back online', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  dispose = render(() => <HomeView widgets={[]} />, document.body)
  await settle()
  expect(sources()).toEqual(['/home/rainy-studio.webp', '/home/rainy-studio-still.webp'])
  document.querySelector('img')!.dispatchEvent(new Event('error'))
  await settle()
  expect(sources()).toEqual(['/home/rainy-studio-still.webp'])
  // The pick is kept, so the scene comes back by itself.
  expect(JSON.parse(localStorage.getItem(HOME_SETTINGS_STORAGE_KEY)!).background).toBe('catalog')
  window.dispatchEvent(new Event('online'))
  await settle()
  expect(sources()).toEqual(['/home/rainy-studio.webp', '/home/rainy-studio-still.webp'])
})

test('every scene has its loop and its still in the web app', async () => {
  const { homeCatalog } = await import('../../src/home-catalog')
  for (const entry of homeCatalog)
    for (const path of [entry.src, entry.still])
      expect(
        await Bun.file(new URL(`../../../../apps/web/public${path}`, import.meta.url)).exists()
      ).toBe(true)
})

test('on a scene the header sits on a frosted card in the card text color, not bare over the art', async () => {
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(sceneSettings))
  dispose = render(() => <HomeView widgets={[]} />, document.body)
  await settle()
  const header = document.querySelector<HTMLElement>('[data-home-header]')!
  for (const name of ['bg-card/85', 'backdrop-blur-xl', 'text-card-foreground'])
    expect(header.classList.contains(name)).toBe(true)
  expect(header.classList.contains('text-scrim-foreground')).toBe(false)
})

/** Home on a custom color, in the dark or light theme. */
const openOnColor = async (color: string, dark: boolean) => {
  document.documentElement.classList.toggle('dark', dark)
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...sceneSettings, background: 'color', color })
  )
  dispose = render(() => <HomeView widgets={[]} />, document.body)
  await settle()
  return {
    header: document.querySelector<HTMLElement>('[data-home-header]')!,
    buttons: button('Customize Home')!.parentElement!,
  }
}

test('Focus and Customize stay above the header card, readable on their own ground', async () => {
  // The card's backdrop blur stacks it over earlier siblings, and beside it, in three columns, it
  // reaches under the buttons: without their own level they could not be clicked.
  const { header, buttons } = await openOnColor('#101010', false)
  expect(header.classList.contains('backdrop-blur-xl')).toBe(true)
  for (const name of ['min-[900px]:z-10', 'bg-card/85', 'text-card-foreground'])
    expect(buttons.classList.contains(name)).toBe(true)
  button('Focus')!.click()
  await settle()
  const note = [...document.querySelectorAll('p')].find((p) =>
    p.textContent?.includes('Approvals still notify you.')
  )!
  expect(note.classList.contains('bg-card/85')).toBe(true)
})

test('a light custom color in the dark theme keeps the header readable on the card', async () => {
  const { header } = await openOnColor('#ffffff', true)
  expect(header.classList.contains('bg-card/85')).toBe(true)
})

test('a light custom color in the light theme draws the header bare', async () => {
  const { header, buttons } = await openOnColor('#ffffff', false)
  expect(header.classList.contains('bg-card/85')).toBe(false)
  expect(buttons.classList.contains('bg-card/85')).toBe(false)
})

test('a column taller than a short window scrolls instead of cutting its last widgets off', async () => {
  dispose = render(
    () => (
      <HomeView
        widgets={[
          { id: 'counted', title: 'Counted', icon: Inbox, defaultShown: true, body: CountedBody },
        ]}
      />
    ),
    document.body
  )
  await settle()
  const column = document.querySelector('[data-home-column]')!
  expect(column.classList.contains('min-[900px]:overflow-y-auto')).toBe(true)
  expect(column.classList.contains('min-[900px]:overflow-hidden')).toBe(false)
})

test('a set focus keeps the accent, drawn toward the card text for contrast', async () => {
  dispose = render(() => <HomeView widgets={[]} />, document.body)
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
  dispose = render(() => <HomeView widgets={[]} />, document.body)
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
        widgets={[]}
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

test('the Color tab is the Appearance accent control: theme grounds, then Custom', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  let latest = { ...defaultHomeSettings, background: 'color' as const }
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={latest}
        widgets={[]}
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
        widgets={[]}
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

test('removing the uploaded image moves focus to Upload', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={{ ...sceneSettings, background: 'upload' }}
        widgets={[]}
        theme="dark"
        onChange={() => {}}
        hasUpload
        uploadUrl="blob:home-upload"
        onUploaded={() => {}}
      />
    ),
    document.body
  )
  await settle()
  const remove = button('Remove your image') ?? button('Remove')!
  remove.focus()
  remove.click()
  await settle()
  await settle()
  expect(document.activeElement).toBe(button('Replace your image')!)
})

test('with the upload gone no scene reads as picked, and each can be', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  let latest: HomeSettingsV1 = { ...sceneSettings, background: 'upload' }
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={latest}
        widgets={[]}
        theme="dark"
        onChange={(next) => (latest = next)}
        hasUpload={false}
        onUploaded={() => {}}
      />
    ),
    document.body
  )
  await settle()
  button('Rainy studio')!.click()
  await settle()
  expect(latest.background).toBe('catalog')
})

/** An IndexedDB request that succeeds on the next turn. */
const request = (result: unknown) => {
  const target = Object.assign(new EventTarget(), { result })
  setTimeout(() => target.dispatchEvent(new Event('success')))
  return target
}

const transaction = () => {
  const tx = Object.assign(new EventTarget(), {
    objectStore: () => ({ get: () => request(new Blob(['picture'])) }),
  })
  setTimeout(() => tx.dispatchEvent(new Event('complete')), 5)
  return tx
}

const columns = () => document.querySelector('[data-home-page]')!.getAttribute('data-home-columns')

test('Home keeps the layout of its upload while the upload is read', async () => {
  window.happyDOM?.setViewport?.({ width: 1440, height: 900 })
  const own = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  const opening = Object.assign(new EventTarget(), { error: new Error('gone') })
  Object.defineProperty(globalThis, 'indexedDB', {
    value: { open: () => opening },
    configurable: true,
  })
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...sceneSettings, background: 'upload' })
  )
  try {
    dispose = render(() => <HomeView widgets={[]} />, document.body)
    await settle()
    expect(columns()).toBe('2')
    expect(document.querySelector('[data-home-ground]')).toBeNull()
    // An upload that turns out to be gone leaves the plain color, in three columns.
    opening.dispatchEvent(new Event('error'))
    await settle()
    expect(columns()).toBe('3')
  } finally {
    if (own) Object.defineProperty(globalThis, 'indexedDB', own)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  }
})

test('an upload that cannot be removed says so and stays', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  const own = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', {
    value: {
      open: () => {
        throw new Error('blocked')
      },
    },
    configurable: true,
  })
  const settings: HomeSettingsV1 = { ...sceneSettings, background: 'upload' }
  let changed = 0
  clearRecordedToasts()
  try {
    dispose = render(
      () => (
        <HomeCustomizeSheet
          open
          onOpenChange={() => {}}
          settings={settings}
          widgets={[]}
          theme="dark"
          onChange={() => (changed += 1)}
          hasUpload
          uploadUrl="blob:home-upload"
          onUploaded={() => {}}
        />
      ),
      document.body
    )
    await settle()
    button('Remove')!.click()
    await settle()
    expect(recordedTitles()).toEqual(['Couldn’t remove your image. Try again.'])
    expect(changed).toBe(0)
  } finally {
    if (own) Object.defineProperty(globalThis, 'indexedDB', own)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  }
})

test('leaving Home before its upload is read keeps no copy of it in memory', async () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  const { createObjectURL, revokeObjectURL } = URL
  const live = new Set<string>()
  Object.defineProperty(globalThis, 'indexedDB', {
    value: { open: () => request({ transaction, close() {} }) },
    configurable: true,
  })
  URL.createObjectURL = () => {
    const url = `blob:home-${live.size}`
    live.add(url)
    return url
  }
  URL.revokeObjectURL = (url) => void live.delete(url)
  try {
    dispose = render(() => <HomeView widgets={[]} />, document.body)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(live.size).toBe(1)
    dispose()
    expect(live.size).toBe(0)
    dispose = render(() => <HomeView widgets={[]} />, document.body)
    await Promise.resolve()
    dispose()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(live.size).toBe(0)
  } finally {
    Object.assign(URL, { createObjectURL, revokeObjectURL })
    if (own) Object.defineProperty(globalThis, 'indexedDB', own)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  }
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
        widgets={[]}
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

test('a Home choice made in another window is kept by the next one made here', async () => {
  dispose = render(() => <HomeView widgets={[]} />, document.body)
  await settle()
  const theirs = { ...sceneSettings, clock: 'off', greeting: false }
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, JSON.stringify(theirs))
  window.dispatchEvent(new StorageEvent('storage', { key: HOME_SETTINGS_STORAGE_KEY }))
  await settle()
  expect(document.querySelector('img')?.getAttribute('src')).toBe('/home/rainy-studio.webp')
})

test('Enter sets Today’s focus as accent text with Edit and Clear', async () => {
  dispose = render(() => <HomeView widgets={[]} />, document.body)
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

const plainBody = () => <p>body</p>
const widgetCards = () => [...document.querySelectorAll<HTMLElement>('[data-home-widget]')]

test('dragging a widget keeps its card mounted: the drag source never leaves the page', async () => {
  window.happyDOM?.setViewport?.({ width: 1440, height: 900 })
  dispose = render(
    () => (
      <HomeView
        widgets={['one', 'two', 'three', 'four'].map((id) => ({
          id,
          title: id,
          icon: Inbox,
          defaultShown: true,
          body: plainBody,
        }))}
      />
    ),
    document.body
  )
  await settle()
  const first = widgetCards()[0]
  expect(first).toBeDefined()
  const header = first!.querySelector<HTMLElement>('header[draggable="true"]')
  expect(header).not.toBeNull()
  header!.dispatchEvent(new Event('dragstart', { bubbles: true }))
  await settle()
  expect(document.querySelector('[data-home-drop-place]')).not.toBeNull()
  expect(first!.isConnected).toBe(true)
  expect(header!.isConnected).toBe(true)
  // Moving over another card moves the drop place; the moving card stays mounted.
  const other = widgetCards().find((card) => card !== first && !card.classList.contains('hidden'))!
  other.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }))
  await settle()
  expect(first!.isConnected).toBe(true)
  header!.dispatchEvent(new Event('dragend', { bubbles: true }))
  await settle()
  expect(document.querySelector('[data-home-drop-place]')).toBeNull()
  expect(first!.classList.contains('hidden')).toBe(false)
})

const altArrow = (id: string, key: string) =>
  document
    .querySelector(`[data-home-widget="${id}"] header button[aria-label^="Move "]`)!
    .dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true }))
const plainWidgets = (...ids: string[]) =>
  ids.map((id) => ({ id, title: id, icon: Inbox, defaultShown: true, body: plainBody }))
const storedSettings = () =>
  JSON.parse(localStorage.getItem(HOME_SETTINGS_STORAGE_KEY)!) as HomeSettingsV1

test('moving a card keeps the place of a widget whose app has not loaded', async () => {
  window.happyDOM?.setViewport?.({ width: 1000, height: 900 })
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...defaultHomeSettings,
      layout: [
        ['installed-notes', 'running', 'usage', 'pull-requests', 'tasks'],
        ['needs-you', 'reminders', 'recent'],
      ],
    })
  )
  dispose = render(() => <HomeView widgets={plainWidgets('running', 'usage')} />, document.body)
  await settle()
  altArrow('usage', 'ArrowUp')
  await settle()
  expect(storedSettings().layout).toEqual([
    ['installed-notes', 'usage', 'running', 'pull-requests', 'tasks'],
    ['needs-you', 'reminders', 'recent'],
  ])
})

const moveAnnouncement = () => document.querySelector('p[role="status"]')!.textContent
test('each keyboard move says where the card landed, so the second one is announced too', async () => {
  window.happyDOM?.setViewport?.({ width: 1000, height: 900 })
  dispose = render(() => <HomeView widgets={plainWidgets('one', 'two', 'three')} />, document.body)
  await settle()
  altArrow('one', 'ArrowDown')
  await settle()
  expect(moveAnnouncement()).toBe('one moved to position 2 of 3.')
  altArrow('one', 'ArrowDown')
  await settle()
  expect(moveAnnouncement()).toBe('one moved to position 3 of 3.')
})

test('a move beside another column names the column', async () => {
  window.happyDOM?.setViewport?.({ width: 1000, height: 900 })
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...defaultHomeSettings, layout: [['running'], ['usage', 'tasks']] })
  )
  dispose = render(
    () => <HomeView widgets={plainWidgets('running', 'usage', 'tasks')} />,
    document.body
  )
  await settle()
  altArrow('usage', 'ArrowDown')
  await settle()
  expect(moveAnnouncement()).toBe('usage moved to column 2 of 2, position 2 of 2.')
})

test('a keyboard move keeps focus on the moved card when another has the same title', async () => {
  window.happyDOM?.setViewport?.({ width: 1000, height: 900 })
  dispose = render(
    () => (
      <HomeView
        widgets={plainWidgets('one', 'two', 'three').map((widget) => ({
          ...widget,
          title: 'Say "hi"',
        }))}
      />
    ),
    document.body
  )
  await settle()
  altArrow('two', 'ArrowDown')
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(
    document.activeElement?.closest('[data-home-widget]')?.getAttribute('data-home-widget')
  ).toBe('two')
})

test('a change to Home in another window shows here, and the next change here keeps it', async () => {
  window.happyDOM?.setViewport?.({ width: 1000, height: 900 })
  dispose = render(() => <HomeView widgets={plainWidgets('one', 'two')} />, document.body)
  await settle()
  const other = JSON.stringify({ ...defaultHomeSettings, greeting: false })
  localStorage.setItem(HOME_SETTINGS_STORAGE_KEY, other)
  window.dispatchEvent(
    new StorageEvent('storage', { key: HOME_SETTINGS_STORAGE_KEY, newValue: other })
  )
  await settle()
  expect(document.querySelectorAll('h1')).toHaveLength(0)
  altArrow('one', 'ArrowDown')
  await settle()
  expect(storedSettings().greeting).toBe(false)
})

const focusField = () => document.querySelector<HTMLInputElement>('#home-focus')
test('midnight clears a set focus but not one being typed', async () => {
  const ticks: (() => void)[] = []
  const real = globalThis.setInterval
  const timers = spyOn(globalThis, 'setInterval').mockImplementation(((
    run: () => void,
    every: number
  ) => {
    if (every !== 15_000) return real(run, every)
    ticks.push(run)
    return 0
  }) as typeof setInterval)
  const at = async (time: Date) => {
    setSystemTime(time)
    for (const tick of ticks) tick()
    await settle()
  }
  try {
    setSystemTime(new Date(2026, 5, 10, 23, 59, 50))
    dispose = render(() => <HomeView widgets={[]} />, document.body)
    await settle()
    focusField()!.focus()
    focusField()!.value = 'Ship Ho'
    focusField()!.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await settle()
    await at(new Date(2026, 5, 11, 0, 0, 5))
    expect(focusField()?.value).toBe('Ship Ho')
    focusField()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await settle()
    expect(localStorage.getItem('adea:home-focus:v1:2026-06-11')).toBe('Ship Ho')
    await at(new Date(2026, 5, 12, 0, 0, 5))
    expect(focusField()?.value).toBe('')
  } finally {
    setSystemTime()
    timers.mockRestore()
  }
})

test('a card moved in one column leaves the third column to fill on a wide window', async () => {
  window.happyDOM?.setViewport?.({ width: 700, height: 900 })
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      ...defaultHomeSettings,
      layout: [
        ['usage', 'running', 'pull-requests', 'tasks'],
        ['needs-you', 'reminders', 'recent'],
      ],
      layout3: undefined,
      layout3Arranged: undefined,
    })
  )
  dispose = render(
    () => <HomeView widgets={plainWidgets('usage', 'running', 'pull-requests')} />,
    document.body
  )
  await settle()
  altArrow('usage', 'ArrowDown')
  await settle()
  expect(storedSettings().layout3[2]).toEqual([])
  window.happyDOM?.setViewport?.({ width: 1440, height: 900 })
  window.dispatchEvent(new Event('resize'))
  await settle()
  expect(document.querySelectorAll('[data-home-column]')).toHaveLength(2)
  expect(storedSettings().layout3[2]).toEqual(['pull-requests'])
})

test('after a sleep the clock is right as Home shows again, and a focus typed at once is today’s', async () => {
  localStorage.setItem(
    HOME_SETTINGS_STORAGE_KEY,
    JSON.stringify({ ...defaultHomeSettings, clock: '24h' })
  )
  try {
    setSystemTime(new Date(2026, 5, 10, 22, 0))
    dispose = render(() => <HomeView widgets={[]} />, document.body)
    await settle()
    expect(text()).toContain('22:00')
    setSystemTime(new Date(2026, 5, 11, 8, 30))
    // Typed before any timer has run again.
    focusField()!.value = 'Ship Home'
    focusField()!.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await settle()
    expect(localStorage.getItem('adea:home-focus:v1:2026-06-11')).toBe('Ship Home')
    expect(localStorage.getItem('adea:home-focus:v1:2026-06-10')).toBeNull()
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(text()).toContain('08:30')
    expect(focusField()?.value).toBe('Ship Home')
    setSystemTime(new Date(2026, 5, 11, 9, 45))
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(text()).toContain('09:45')
  } finally {
    setSystemTime()
  }
})

const focusDays = () =>
  Object.keys(localStorage)
    .filter((key) => key.startsWith('adea:home-focus:v1:'))
    .map((key) => key.slice('adea:home-focus:v1:'.length))
    .toSorted()

test('focuses of past days are deleted, on opening Home and at midnight', async () => {
  for (const day of ['2025-12-31', '2026-06-09', '2026-06-10'])
    localStorage.setItem(`adea:home-focus:v1:${day}`, day)
  try {
    setSystemTime(new Date(2026, 5, 10, 12, 0))
    dispose = render(() => <HomeView widgets={[]} />, document.body)
    await settle()
    expect(focusDays()).toEqual(['2026-06-10'])
    expect(document.querySelector('[data-home-focus-text]')?.textContent).toBe('2026-06-10')
    setSystemTime(new Date(2026, 5, 11, 0, 1))
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(focusDays()).toEqual([])
  } finally {
    setSystemTime()
  }
})

test('Color and back to Image returns to the image that was set: the upload, or Rotate', async () => {
  const { HomeCustomizeSheet } = await import('../../src/home-customize')
  const { createSignal } = await import('solid-js')
  const { normalizeHomeSettings } = await import('../../src/home-settings')
  const [settings, setSettings] = createSignal<HomeSettingsV1>(sceneSettings)
  dispose = render(
    () => (
      <HomeCustomizeSheet
        open
        onOpenChange={() => {}}
        settings={settings()}
        widgets={[]}
        theme="dark"
        // Read back as Home does: the choice outlives the sheet and the app.
        onChange={(next) => setSettings(normalizeHomeSettings(JSON.parse(JSON.stringify(next))))}
        hasUpload
        uploadUrl="blob:home-upload"
        onUploaded={() => {}}
      />
    ),
    document.body
  )
  await settle()
  for (const [pick, mode] of [
    ['Your image', 'upload'],
    ['Rotate', 'rotate'],
    ['Rainy studio', 'catalog'],
  ] as const) {
    button(pick)!.click()
    await settle()
    button('Color')!.click()
    await settle()
    expect(settings().background).toBe('color')
    button('Image')!.click()
    await settle()
    expect(settings().background).toBe(mode)
  }
})
