import { describe, expect, test } from 'bun:test'
import { contrastRatio } from '@adea-ai/ui/lib/accent-roles'
import { themeById } from '@adea-ai/ui/lib/themes'
import { flush } from 'solid-js'

import {
  catalogueThemeForSystem,
  followAfterSelectionChange,
  followPatch,
  followSystemTheme,
  hasChosenTheme,
  parseSystemThemeSnapshot,
  readFollowSystemTheme,
  reportSystemTheme,
  setFollowSystemTheme,
  systemTheme,
  systemThemeDocument,
  systemThemeSnapshot,
} from '../../src/system-theme'

const ANSI = Array.from(
  { length: 16 },
  (_, index) => `#${(index * 15).toString(16).padStart(2, '0')}8899`
)
const palette = { background: '#1e1e2e', foreground: '#cdd6f4', accent: '#89b4fa', ansi: ANSI }

describe('the Omarchy default themes the catalogue has', () => {
  test.each([
    ['catppuccin', 'dark', 'catppuccin-mocha'],
    ['catppuccin-latte', 'light', 'catppuccin-latte'],
    ['tokyo-night', 'dark', 'tokyonight-night'],
    ['everforest', 'dark', 'everforest-dark'],
    ['gruvbox', 'dark', 'gruvbox-dark'],
    ['kanagawa', 'dark', 'kanagawa'],
    ['nord', 'dark', 'nord'],
    ['rose-pine', 'light', 'rosepine-dawn'],
    ['flexoki', 'light', 'flexoki-light'],
    ['last-horizon', 'dark', 'last-horizon'],
    ['matte-black', 'dark', 'matte-black'],
    ['miasma', 'dark', 'miasma'],
    ['anduril-bluechip', 'dark', 'omarchy-anduril-bluechip'],
    ['ethereal', 'dark', 'omarchy-ethereal'],
    ['hackerman', 'dark', 'omarchy-hackerman'],
    ['jade-horse', 'dark', 'omarchy-jade-horse'],
    ['lumon', 'dark', 'omarchy-lumon'],
    ['lupine', 'light', 'omarchy-lupine'],
    ['retro-82', 'dark', 'omarchy-retro-82'],
    ['starship', 'dark', 'starship'],
  ] as const)('%s (%s) is %s', (name, appearance, id) => {
    expect(catalogueThemeForSystem(name, appearance, themeById)).toBe(id)
  })

  test('a community theme named like a catalogue theme matches as it is', () => {
    expect(catalogueThemeForSystem('dracula', 'dark', themeById)).toBe('dracula')
  })

  test('looks up Omarchy-namespaced catalogue entries without a per-theme alias', () => {
    const themes = new Map([['omarchy-hackerman', { appearance: 'dark' } as const]])
    const lookup = (id: string) => themes.get(id)

    expect(catalogueThemeForSystem('hackerman', 'dark', lookup)).toBe('omarchy-hackerman')
    expect(catalogueThemeForSystem('hackerman', 'light', lookup)).toBeUndefined()
  })

  test('an uncatalogued Omarchy theme, or the wrong appearance, has no catalogue match', () => {
    expect(catalogueThemeForSystem('ristretto', 'dark', themeById)).toBeUndefined()
    expect(catalogueThemeForSystem('catppuccin-latte', 'dark', themeById)).toBeUndefined()
  })
})

describe('the shell report', () => {
  test('keeps a well-formed Omarchy report', () => {
    const report = { source: 'omarchy', name: 'catppuccin', appearance: 'dark', palette }
    expect(parseSystemThemeSnapshot(report)).toEqual(report)
  })

  test('drops a malformed palette but keeps the theme', () => {
    const report = { source: 'omarchy', name: 'nord', appearance: 'dark', palette: { ansi: [] } }
    expect(parseSystemThemeSnapshot(report)?.palette).toBeNull()
  })

  test('refuses what it cannot follow', () => {
    expect(
      parseSystemThemeSnapshot({ source: 'omarchy', name: '../x', appearance: 'dark' })
    ).toBeUndefined()
    expect(parseSystemThemeSnapshot({ source: 'freedesktop', appearance: 'blue' })).toBeUndefined()
    expect(parseSystemThemeSnapshot('none')).toBeUndefined()
  })

  test('a none report is nothing to follow, but is still a report', () => {
    reportSystemTheme({ source: 'freedesktop', name: null, appearance: 'light', palette: null })
    flush()
    expect(systemTheme()?.appearance).toBe('light')
    expect(systemThemeSnapshot()?.appearance).toBe('light')
    reportSystemTheme({ source: 'none', name: null, appearance: null, palette: null })
    flush()
    expect(systemTheme()).toBeUndefined()
    expect(systemThemeSnapshot()?.source).toBe('none')
  })
})

describe('an Omarchy palette the catalogue lacks', () => {
  test('becomes an importer document with surfaces stepped from the canvas', () => {
    const document = JSON.parse(systemThemeDocument('community-custom', 'dark', palette))
    expect(document.name).toBe('Community Custom')
    expect(document.appearance).toBe('dark')
    expect(document.colors.background).toBe('#1e1e2e')
    expect(document.colors.accent).toBe('#89b4fa')
    expect(document.colors.error).toBe(ANSI[1])
    expect(document.ansi.brightWhite).toBe(ANSI[15])
    // Each surface step sits further from the canvas than the one before it.
    const steps = ['surface', 'surfaceHover', 'surfaceActive', 'border'].map((key) =>
      contrastRatio(document.colors[key], document.colors.background)
    )
    expect(steps.toSorted((a, b) => a - b)).toEqual(steps)
  })

  test('takes blue for the accent when the palette names none', () => {
    const { accent: _accent, ...plain } = palette
    expect(JSON.parse(systemThemeDocument('x', 'dark', plain)).colors.accent).toBe(ANSI[4])
  })
})

function memoryStore(entries: Record<string, string> = {}) {
  const items = new Map(Object.entries(entries))
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  }
}

describe('the follow switch', () => {
  test('persists on this device', () => {
    const items = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
      },
    })
    setFollowSystemTheme(true)
    flush()
    expect(followSystemTheme()).toBe(true)
    expect(localStorage.getItem('adea.appearance.follow-system.v1')).toBe('1')
    setFollowSystemTheme(false)
    flush()
    expect(followSystemTheme()).toBe(false)
    expect(localStorage.getItem('adea.appearance.follow-system.v1')).toBe('0')
    Reflect.deleteProperty(globalThis, 'localStorage')
  })

  test('starts on for a fresh install and writes that down', () => {
    const store = memoryStore()
    expect(readFollowSystemTheme(store)).toBe(true)
    expect(store.items.get('adea.appearance.follow-system.v1')).toBe('1')
  })

  test('starts on when the appearance is still the default', () => {
    const appearance = JSON.stringify({
      version: 2,
      mode: 'system',
      lightThemeId: 'adea-light',
      darkThemeId: 'adea-dark',
      accent: 'blue',
    })
    expect(readFollowSystemTheme(memoryStore({ appearance }))).toBe(true)
  })

  test.each([
    ['a mode', { version: 2, mode: 'dark', lightThemeId: 'adea-light', darkThemeId: 'adea-dark' }],
    ['a dark theme', { version: 2, mode: 'system', darkThemeId: 'catppuccin-mocha' }],
    ['a light theme', { version: 2, mode: 'system', lightThemeId: 'catppuccin-latte' }],
  ])('stays off for a user who picked %s', (_, record) => {
    const store = memoryStore({ appearance: JSON.stringify(record) })
    expect(readFollowSystemTheme(store)).toBe(false)
    expect(store.items.get('adea.appearance.follow-system.v1')).toBe('0')
  })

  test('stays off over an appearance it cannot read', () => {
    expect(readFollowSystemTheme(memoryStore({ appearance: '{not json' }))).toBe(false)
  })

  test('keeps a stored answer over the appearance', () => {
    const picked = JSON.stringify({ version: 2, mode: 'dark' })
    expect(
      readFollowSystemTheme(
        memoryStore({ appearance: picked, 'adea.appearance.follow-system.v1': '1' })
      )
    ).toBe(true)
    expect(readFollowSystemTheme(memoryStore({ 'adea.appearance.follow-system.v1': '0' }))).toBe(
      false
    )
  })

  test('works without storage', () => {
    expect(readFollowSystemTheme(undefined)).toBe(true)
    expect(hasChosenTheme(null)).toBe(false)
  })

  test('a pick of a mode or a theme stops following, System resumes it', () => {
    const ours = { appearance: 'dark', lightThemeId: 'adea-light', darkThemeId: 'catppuccin-mocha' }
    expect(followAfterSelectionChange({ ...ours }, ours)).toBeUndefined()
    expect(followAfterSelectionChange({ ...ours, appearance: 'light' }, ours)).toBe(false)
    expect(followAfterSelectionChange({ ...ours, darkThemeId: 'nord' }, ours)).toBe(false)
    expect(followAfterSelectionChange({ ...ours, appearance: 'system' }, ours)).toBe(true)
    const system = { ...ours, appearance: 'system' }
    expect(followAfterSelectionChange({ ...system, darkThemeId: 'nord' }, system)).toBe(false)
    expect(followAfterSelectionChange({ ...system, lightThemeId: 'paper' }, system)).toBe(false)
  })
})

describe('what following changes', () => {
  const system = { appearance: 'system', lightThemeId: 'adea-light', darkThemeId: 'adea-dark' }

  test('keeps the mode on System and selects the desktop theme for its appearance', () => {
    expect(followPatch(system, 'dark', 'catppuccin-mocha')).toEqual({
      darkThemeId: 'catppuccin-mocha',
    })
    expect(followPatch(system, 'light', 'catppuccin-latte')).toEqual({
      lightThemeId: 'catppuccin-latte',
    })
  })

  test('a plain freedesktop report changes nothing: System already answers with it', () => {
    expect(followPatch(system, 'dark', undefined)).toEqual({})
    expect(followPatch({ ...system, darkThemeId: 'nord' }, 'dark', 'nord')).toEqual({})
  })

  test('puts back System where an earlier build wrote the desktop mode', () => {
    expect(followPatch({ ...system, appearance: 'dark' }, 'dark', undefined)).toEqual({
      mode: 'system',
    })
    expect(
      followPatch(
        { ...system, appearance: 'light', lightThemeId: 'flexoki-light' },
        'light',
        'flexoki-light'
      )
    ).toEqual({ mode: 'system' })
  })
})
