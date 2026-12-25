// Two windows, one appearance document: a theme picked in another window is shown here, and a later
// change here keeps it. The DOM is registered before Solid loads because its browser build decides
// what it is when it is imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createComponent, render } = await import('@solidjs/web')
const { ThemeProvider, useTheme } = await import('@adea-ai/app-framework/appearance-host')
const { APPEARANCE_STORAGE_KEY, defaultAppearancePreferences } =
  await import('@adea-ai/app-framework/appearance-preferences')
const { FOLLOW_SYSTEM_THEME_STORAGE_KEY, followSystemTheme } =
  await import('@adea-ai/workspace-ui/system-theme')
const { AppearanceWindowSync } = await import('../src/components/appearance-window-sync')
const { SystemThemeSync } = await import('../src/components/system-theme-sync')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  localStorage.clear()
})
afterAll(() => GlobalRegistrator.unregister())

async function until(done: () => boolean) {
  const end = Date.now() + 4000
  while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5))
}

function openWindow() {
  let theme!: ReturnType<typeof useTheme>
  const Read = () => {
    theme = useTheme()
    return null
  }
  const views = [AppearanceWindowSync, SystemThemeSync, Read]
  dispose = render(
    () =>
      createComponent(ThemeProvider, {
        get children() {
          return views.map((view) => createComponent(view, {}))
        },
      }),
    document.body
  )
  return theme
}

const stored = () => JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)

function otherWindowPicks(change: object, follow: '0' | '1') {
  localStorage.setItem(
    APPEARANCE_STORAGE_KEY,
    JSON.stringify({ ...defaultAppearancePreferences, ...change })
  )
  localStorage.setItem(FOLLOW_SYSTEM_THEME_STORAGE_KEY, follow)
  window.dispatchEvent(new StorageEvent('storage', { key: APPEARANCE_STORAGE_KEY }))
}

test('a theme picked in another window shows here and survives a change made here', async () => {
  const theme = openWindow()
  otherWindowPicks({ mode: 'dark', darkThemeId: 'nord' }, '0')
  await until(() => theme.selection().darkThemeId === 'nord')
  expect(theme.selection()).toMatchObject({ appearance: 'dark', darkThemeId: 'nord' })
  expect(followSystemTheme()).toBe(false)
  theme.update({ accent: 'blue' })
  await until(() => stored().accent === 'blue')
  expect(stored()).toMatchObject({ mode: 'dark', darkThemeId: 'nord', accent: 'blue' })
})

test('a desktop theme another window followed does not stop following here', async () => {
  const theme = openWindow()
  otherWindowPicks({ darkThemeId: 'nord' }, '1')
  await until(() => theme.selection().darkThemeId === 'nord')
  expect(theme.selection().darkThemeId).toBe('nord')
  expect(followSystemTheme()).toBe(true)
  expect(localStorage.getItem(FOLLOW_SYSTEM_THEME_STORAGE_KEY)).toBe('1')
})
