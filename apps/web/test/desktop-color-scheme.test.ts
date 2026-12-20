import { describe, expect, test } from 'bun:test'

import { setDesktopColorScheme } from '../src/lib/desktop-color-scheme'
import {
  DESKTOP_COLOR_SCHEME_STORAGE_KEY,
  desktopColorSchemeScript,
} from '../src/lib/desktop-color-scheme-script'

type Listener = (event: { matches: boolean }) => void

/** A window whose own colour scheme is `own`, with the head script run on it. */
function schemeWindow(own: 'light' | 'dark', stored?: string) {
  const items = new Map<string, string>(
    stored === undefined ? [] : [[DESKTOP_COLOR_SCHEME_STORAGE_KEY, stored]]
  )
  const ownListeners = new Set<Listener>()
  let scheme = own
  const win: Record<string, unknown> = {
    localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    },
    matchMedia: (media: string) => ({
      media,
      get matches() {
        if (media.includes('prefers-color-scheme: dark')) return scheme === 'dark'
        if (media.includes('prefers-color-scheme: light')) return scheme === 'light'
        return media === '(min-width: 1px)'
      },
      addEventListener: (_type: string, listener: Listener) => ownListeners.add(listener),
      removeEventListener: (_type: string, listener: Listener) => ownListeners.delete(listener),
    }),
  }
  new Function('window', desktopColorSchemeScript)(win)
  return {
    win: win as unknown as Window & { matchMedia: (media: string) => MediaQueryList },
    items,
    /** The OS flips its own scheme. */
    flipOwn(next: 'light' | 'dark') {
      scheme = next
      for (const listener of ownListeners) listener({ matches: next === 'dark' })
    },
  }
}

describe('the colour-scheme query on a desktop that reports its theme', () => {
  test("answers with the window's own scheme until the desktop reports one", () => {
    const { win } = schemeWindow('light')
    expect(win.matchMedia('(prefers-color-scheme: dark)').matches).toBe(false)
    expect(win.matchMedia('(prefers-color-scheme: light)').matches).toBe(true)
    expect(win.matchMedia('(min-width: 1px)').matches).toBe(true)
  })

  test('answers with the report, tells listeners, and keeps it for the next start', () => {
    const { win, items } = schemeWindow('light')
    const query = win.matchMedia('(prefers-color-scheme: dark)')
    const heard: boolean[] = []
    query.addEventListener('change', (event) => heard.push(event.matches))
    setDesktopColorScheme('dark', win)
    expect(query.matches).toBe(true)
    expect(heard).toEqual([true])
    expect(items.get(DESKTOP_COLOR_SCHEME_STORAGE_KEY)).toBe('dark')
    // The same report again changes nothing.
    setDesktopColorScheme('dark', win)
    expect(heard).toEqual([true])
    // No report any more: the window's own scheme again.
    setDesktopColorScheme(null, win)
    expect(query.matches).toBe(false)
    expect(heard).toEqual([true, false])
    expect(items.has(DESKTOP_COLOR_SCHEME_STORAGE_KEY)).toBe(false)
  })

  test('the first paint after a restart already has the last report', () => {
    const { win } = schemeWindow('light', 'dark')
    expect(win.matchMedia('(prefers-color-scheme: dark)').matches).toBe(true)
  })

  test("the window's own changes count only while there is no report", () => {
    const { win, flipOwn } = schemeWindow('light')
    const query = win.matchMedia('(prefers-color-scheme: dark)')
    const heard: boolean[] = []
    query.addEventListener('change', (event) => heard.push(event.matches))
    flipOwn('dark')
    expect(heard).toEqual([true])
    setDesktopColorScheme('light', win)
    flipOwn('light')
    expect(heard).toEqual([true, false])
    expect(query.matches).toBe(false)
  })

  test('one answer per query, so reading it again adds no listener', () => {
    const { win } = schemeWindow('dark')
    expect(win.matchMedia('(prefers-color-scheme: dark)')).toBe(
      win.matchMedia('(prefers-color-scheme: dark)')
    )
  })

  test('without the script installed, setting a scheme does nothing', () => {
    expect(() => setDesktopColorScheme('dark', {} as Window)).not.toThrow()
  })
})

test('the head script stores under the exported key', () => {
  expect(desktopColorSchemeScript).toContain(`var KEY='${DESKTOP_COLOR_SCHEME_STORAGE_KEY}'`)
})
