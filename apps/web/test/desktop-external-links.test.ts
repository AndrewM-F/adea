import { describe, expect, spyOn, test } from 'bun:test'

import { openExternalUrl } from '../src/lib/desktop-bridge'
import { externalLinkTarget, startExternalLinkHandoff } from '../src/lib/desktop-external-links'

const LOCATION = { href: 'http://127.0.0.1:4789/', origin: 'http://127.0.0.1:4789' }

function anchor(attributes: { href: string; target?: string; download?: boolean }) {
  return {
    tagName: 'A',
    href: new URL(attributes.href, LOCATION.href).href,
    target: attributes.target ?? '',
    hasAttribute: (name: string) => name === 'download' && attributes.download === true,
  }
}

function fakeWindow() {
  let click: ((event: Event) => void) | undefined
  const sameWindow: unknown[][] = []
  const target = {
    location: LOCATION,
    addEventListener: (type: string, listener: (event: Event) => void) => {
      if (type === 'click') click = listener
    },
    open: (...args: unknown[]) => {
      sameWindow.push(args)
      return null
    },
  }
  const opened: string[] = []
  startExternalLinkHandoff(target as unknown as Window, async (url) => {
    opened.push(url)
  })
  const clickOn = (
    element: unknown,
    options: { button?: number; defaultPrevented?: boolean } = {}
  ) => {
    let prevented = options.defaultPrevented ?? false
    const event = {
      button: options.button ?? 0,
      get defaultPrevented() {
        return prevented
      },
      preventDefault: () => {
        prevented = true
      },
      composedPath: () => [{ tagName: 'SPAN' }, element, { tagName: 'BODY' }],
    }
    click?.(event as unknown as Event)
    return prevented
  }
  return { target: target as unknown as Window, opened, sameWindow, clickOn }
}

const tryOpen = (url: string) => openExternalUrl(url).catch(() => undefined)

describe('desktop external links', () => {
  test('only plain web links on another origin leave the window', () => {
    expect(externalLinkTarget('https://adea.dev/help', LOCATION)).toBe('https://adea.dev/help')
    expect(externalLinkTarget('http://example.com', LOCATION)).toBe('http://example.com/')
    for (const href of [
      '/settings',
      'http://127.0.0.1:4789/other',
      'https://user:secret@example.com/',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'adea://callback',
      'http://[bad',
    ])
      expect(externalLinkTarget(href, LOCATION)).toBeNull()
  })

  test('a mail link goes to the mail program', () => {
    const fake = fakeWindow()
    expect(fake.clickOn(anchor({ href: 'mailto:ada@example.com?subject=Hi' }))).toBe(true)
    expect(fake.opened).toEqual(['mailto:ada@example.com?subject=Hi'])
  })

  test('a mail link opens once for each click, and never without one', async () => {
    const opened: unknown[] = []
    const activation = { isActive: false }
    let now = 10_000
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    const before = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        __adeaDesktop: {
          invoke: async (_: string, args: { url: string }) => opened.push(args.url),
        },
      },
    })
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: activation })
    try {
      await tryOpen('mailto:ada@example.com')
      expect(opened).toEqual([])
      activation.isActive = true
      for (let count = 0; count < 20; count++) await tryOpen('mailto:ada@example.com')
      expect(opened).toEqual(['mailto:ada@example.com'])
      await tryOpen('https://example.com/')
      now += 5_000
      await tryOpen('MAILTO:bob@example.com')
      expect(opened.slice(1)).toEqual(['https://example.com/', 'MAILTO:bob@example.com'])
    } finally {
      clock.mockRestore()
      Reflect.deleteProperty(navigator, 'userActivation')
      if (before) Object.defineProperty(globalThis, 'window', before)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })

  test('a new-window link in the top document goes to the shell', () => {
    const fake = fakeWindow()
    expect(
      fake.clickOn(anchor({ href: 'https://github.com/adea-ai/adea', target: '_blank' }))
    ).toBe(true)
    expect(fake.opened).toEqual(['https://github.com/adea-ai/adea'])
  })

  test('a link with a user name in its address opens nothing and never moves the app window', () => {
    const fake = fakeWindow()
    expect(fake.clickOn(anchor({ href: 'https://user@example.com/' }))).toBe(true)
    expect(fake.opened).toEqual([])
  })

  test('a same-window or download link to another origin never moves the app window', () => {
    const fake = fakeWindow()
    expect(fake.clickOn(anchor({ href: 'https://example.com/' }))).toBe(true)
    expect(fake.clickOn(anchor({ href: 'https://example.com/a.zip', download: true }))).toBe(true)
    expect(
      fake.clickOn(anchor({ href: 'https://example.com/b.zip', target: '_blank', download: true }))
    ).toBe(true)
    expect(fake.opened).toEqual([
      'https://example.com/',
      'https://example.com/a.zip',
      'https://example.com/b.zip',
    ])
  })

  test('handled, secondary-button, same-origin and local download links stay in the app', () => {
    const fake = fakeWindow()
    expect(fake.clickOn(anchor({ href: '/settings' }))).toBe(false)
    expect(fake.clickOn(anchor({ href: '/export.zip', download: true }))).toBe(false)
    expect(fake.clickOn(anchor({ href: 'blob:http://127.0.0.1:4789/a', download: true }))).toBe(
      false
    )
    expect(
      fake.clickOn(anchor({ href: 'https://example.com/', target: '_blank' }), {
        defaultPrevented: true,
      })
    ).toBe(true)
    expect(
      fake.clickOn(anchor({ href: 'https://example.com/', target: '_blank' }), { button: 1 })
    ).toBe(false)
    expect(fake.clickOn(anchor({ href: '/settings', target: '_blank' }))).toBe(false)
    expect(fake.clickOn({ tagName: 'DIV' })).toBe(false)
    expect(fake.opened).toEqual([])
  })

  test('window.open hands new windows to the shell and keeps named opens', () => {
    const fake = fakeWindow()
    expect(fake.target.open('https://adea.dev/', '_blank', 'noopener')).toBeNull()
    expect(fake.target.open('https://adea.dev/docs')).toBeNull()
    expect(fake.target.open('javascript:alert(1)', '_blank')).toBeNull()
    expect(fake.target.open('https://user:pw@adea.dev/', '_blank')).toBeNull()
    fake.target.open('/settings', '_self')
    expect(fake.opened).toEqual(['https://adea.dev/', 'https://adea.dev/docs'])
    expect(fake.sameWindow).toEqual([['/settings', '_self', undefined]])
  })

  test('a refused hand-off is swallowed', async () => {
    let click: ((event: Event) => void) | undefined
    const target = {
      location: LOCATION,
      addEventListener: (_: string, listener: (event: Event) => void) => {
        click = listener
      },
      open: () => null,
    }
    startExternalLinkHandoff(target as unknown as Window, () =>
      Promise.reject(new Error('untrusted external url'))
    )
    expect(() => (target.open as Window['open'])('https://adea.dev/')).not.toThrow()
    expect(click).toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
})
