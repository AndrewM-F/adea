// What the frame's runtime does to the frame's document: ADEA's look, and the browser APIs it stands in for.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({
  url: 'http://127.0.0.1:1/__apps/dev.example.notes/1.0.0/__frame',
  settings: { handleDisabledFileLoadingAsSuccess: true },
})

const { applyFrameTheme, installFrameShims } = await import('../../src/frame-client')

type FrameStylesheet = import('../../src/frame-protocol').FrameStylesheet

afterEach(() => {
  document.head.replaceChildren()
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const theme = (...stylesheets: FrameStylesheet[]) => ({
  className: '',
  attributes: {},
  stylesheets,
})
const sheets = () =>
  [...document.head.querySelectorAll('style, link[rel="stylesheet"]')].map(
    (element) => element.getAttribute('href') ?? element.textContent
  )

test("ADEA's stylesheets keep the window's order, ahead of the app's own", () => {
  const app = document.createElement('style')
  app.textContent = 'app'
  document.head.append(app)

  applyFrameTheme(
    document,
    theme({ text: '@layer base, utilities;' }, { href: '/shell.css' }, { text: 'overrides' })
  )
  expect(sheets()).toEqual(['@layer base, utilities;', '/shell.css', 'overrides', 'app'])

  // A view loaded later adds a sheet in the middle and drops one.
  applyFrameTheme(
    document,
    theme({ text: '@layer base, utilities;' }, { text: 'late view' }, { href: '/shell.css' })
  )
  expect(sheets()).toEqual(['@layer base, utilities;', 'late view', '/shell.css', 'app'])
})

test('a theme change leaves the stylesheets that did not change in place', () => {
  const unchanged = [{ text: 'a' }, { href: '/shell.css' }]
  applyFrameTheme(document, theme(...unchanged))
  const before = [...document.head.children]
  applyFrameTheme(document, { ...theme(...unchanged), attributes: { 'data-theme': 'adea-dark' } })
  expect(before.map((element, index) => element === document.head.children[index])).toEqual([
    true,
    true,
  ])
  expect(document.documentElement.getAttribute('data-theme')).toBe('adea-dark')
})

function clickLink(href: string, onClick?: (event: Event) => void) {
  const anchor = Object.assign(document.createElement('a'), { href })
  if (onClick) anchor.addEventListener('click', onClick)
  document.body.append(anchor)
  anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

test('a link goes to the browser unless the app handled it or it stays in the page', async () => {
  const opened: unknown[] = []
  let openedOne = Promise.withResolvers<void>()
  installFrameShims(
    window as unknown as Window & typeof globalThis,
    { external: true, localStorage: {} } as unknown as import('../../src/frame-protocol').FrameInit,
    (async (name: string, href: unknown) => {
      if (name !== 'openExternal') return
      opened.push(href)
      openedOne.resolve()
    }) as unknown as Parameters<typeof installFrameShims>[2]
  )
  clickLink('https://example.com/handled', (event) => event.preventDefault())
  clickLink('#section')
  clickLink('https://example.com/row', (event) => event.stopPropagation())
  await openedOne.promise
  openedOne = Promise.withResolvers()
  clickLink('https://example.com/plain')
  await openedOne.promise
  expect(opened).toEqual(['https://example.com/row', 'https://example.com/plain'])
})

const pressEscape = () =>
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

test('Escape leaves full screen before the app sees the key', () => {
  const seen: string[] = []
  document.body.addEventListener('keydown', (event) => seen.push(event.key))
  let full: Element | null = document.body
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => full })
  Object.assign(document, { exitFullscreen: async () => void (full = null) })
  installFrameShims(
    window as unknown as Window & typeof globalThis,
    { localStorage: {} } as unknown as import('../../src/frame-protocol').FrameInit,
    (async () => {}) as unknown as Parameters<typeof installFrameShims>[2]
  )
  pressEscape()
  expect(full).toBeNull()
  expect(seen).toEqual([])
  pressEscape()
  expect(seen).toEqual(['Escape'])
  Reflect.deleteProperty(document, 'exitFullscreen')
  Reflect.deleteProperty(document, 'fullscreenElement')
})

test('a mail link leaves the frame only after a click or key press in the app', () => {
  const opened: unknown[] = []
  installFrameShims(
    window as unknown as Window & typeof globalThis,
    { external: true, localStorage: {} } as unknown as import('../../src/frame-protocol').FrameInit,
    (async (_: string, href: unknown) => void opened.push(href)) as unknown as Parameters<
      typeof installFrameShims
    >[2]
  )
  const activation = { isActive: false }
  Object.defineProperty(navigator, 'userActivation', { configurable: true, value: activation })
  window.open('mailto:ada@example.com')
  expect(opened).toEqual([])
  activation.isActive = true
  window.open('mailto:ada@example.com')
  expect(opened).toEqual(['mailto:ada@example.com'])
  Reflect.deleteProperty(navigator, 'userActivation')
})
