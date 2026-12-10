// Appearance › Global "Tooltips" (Andrew, Dec 4): tips paint the theme surface by default; the
// inverted, high-contrast chip is a choice, kept on this device and written on the document root.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { GlobalAppearanceRowsAfterFonts } = await import('../../src/appearance-rows')
const {
  TOOLTIP_STYLE_ATTRIBUTE,
  TOOLTIP_STYLE_STORAGE_KEY,
  installTooltipStyle,
  readTooltipStyle,
  setTooltipStyle,
  tooltipStyle,
} = await import('../../src/tooltip-style')

let dispose: (() => void) | undefined
let uninstall: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  uninstall?.()
  uninstall = undefined
  setTooltipStyle('theme')
  localStorage.clear()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const rootStyle = () => document.documentElement.getAttribute(TOOLTIP_STYLE_ATTRIBUTE)

const tooltipsRow = () => {
  const group = document.querySelector('[aria-label="Tooltips"]')!
  const buttons = [...group.querySelectorAll('button')]
  return {
    group,
    labels: buttons.map((button) => (button.textContent ?? '').trim()),
    button: (label: string) => buttons.find((button) => button.textContent?.trim() === label)!,
  }
}

test('an unset or unreadable saved style reads as the theme default', () => {
  expect(readTooltipStyle(undefined)).toBe('theme')
  const storage = new Map<string, string>()
  const fake = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  }
  expect(readTooltipStyle(fake)).toBe('theme')
  storage.set(TOOLTIP_STYLE_STORAGE_KEY, 'sideways')
  expect(readTooltipStyle(fake)).toBe('theme')
  storage.set(TOOLTIP_STYLE_STORAGE_KEY, 'inverted')
  expect(readTooltipStyle(fake)).toBe('inverted')
  const blocked = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {},
  }
  expect(readTooltipStyle(blocked)).toBe('theme')
})

test('Tooltips offers Theme and Inverted, with Theme the default and no root attribute', async () => {
  uninstall = installTooltipStyle()
  dispose = render(() => <GlobalAppearanceRowsAfterFonts />, document.body)
  await settle()
  const row = tooltipsRow()
  expect(row.labels).toEqual(['Theme', 'Inverted'])
  expect(row.group.closest('section')?.textContent).toContain('Tooltips')
  expect(tooltipStyle()).toBe('theme')
  expect(
    row.button('Theme').getAttribute('aria-pressed') ??
      row.button('Theme').getAttribute('aria-checked')
  ).toBe('true')
  expect(rootStyle()).toBeNull()
})

test('choosing Inverted writes the root attribute and keeps it on this device', async () => {
  uninstall = installTooltipStyle()
  dispose = render(() => <GlobalAppearanceRowsAfterFonts />, document.body)
  await settle()
  tooltipsRow().button('Inverted').click()
  await settle()
  expect(tooltipStyle()).toBe('inverted')
  expect(rootStyle()).toBe('inverted')
  expect(localStorage.getItem(TOOLTIP_STYLE_STORAGE_KEY)).toBe('inverted')

  tooltipsRow().button('Theme').click()
  await settle()
  expect(rootStyle()).toBeNull()
  expect(localStorage.getItem(TOOLTIP_STYLE_STORAGE_KEY)).toBe('theme')
})

test("a window applies the saved style when it mounts and follows another window's pick", () => {
  // A fresh module copy reads storage once; set it through the API, then drop the attribute as a
  // newly opened window's document would have none.
  setTooltipStyle('inverted')
  document.documentElement.removeAttribute(TOOLTIP_STYLE_ATTRIBUTE)
  uninstall = installTooltipStyle()
  expect(rootStyle()).toBe('inverted')

  window.dispatchEvent(
    new StorageEvent('storage', { key: TOOLTIP_STYLE_STORAGE_KEY, newValue: 'theme' })
  )
  expect(rootStyle()).toBeNull()
  window.dispatchEvent(
    new StorageEvent('storage', { key: TOOLTIP_STYLE_STORAGE_KEY, newValue: 'inverted' })
  )
  expect(rootStyle()).toBe('inverted')

  uninstall()
  uninstall = undefined
  window.dispatchEvent(
    new StorageEvent('storage', { key: TOOLTIP_STYLE_STORAGE_KEY, newValue: 'theme' })
  )
  expect(rootStyle()).toBe('inverted')
})
