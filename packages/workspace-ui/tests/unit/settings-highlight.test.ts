// Finding and marking the row a palette pick names. The DOM is registered first, as the other
// component tests do, and the rows are plain markup carrying the shared Settings slots.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { findSettingTarget, highlightSetting } = await import('../../src/settings-highlight')

afterEach(() => {
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const row = (label: string) =>
  `<div data-slot="settings-row"><div data-slot="settings-row-label"> ${label} </div><button>x</button></div>`

describe('finding a setting', () => {
  test('a row is found by its label, ignoring case and spacing', () => {
    document.body.innerHTML = `<section data-slot="settings-section"><h2>App</h2>${row('Open at login')}${row('Default editor')}</section>`
    const found = findSettingTarget('open  AT login')
    expect(found?.getAttribute('data-slot')).toBe('settings-row')
    expect(found?.textContent).toContain('Open at login')
  })

  test('a section heading finds the whole card', () => {
    document.body.innerHTML = `<section data-slot="settings-section"><h2>File openers</h2>${row('.ts files')}</section>`
    expect(findSettingTarget('File openers')?.getAttribute('data-slot')).toBe('settings-section')
  })

  test('a label that is not on the page finds nothing', () => {
    document.body.innerHTML = `<section data-slot="settings-section"><h2>App</h2>${row('Open at login')}</section>`
    expect(findSettingTarget('Launch on boot')).toBeNull()
  })
})

describe('marking a setting', () => {
  test('a row already on the page is marked at once', async () => {
    document.body.innerHTML = row('Open at login')
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    target.scrollIntoView = () => undefined
    highlightSetting('Open at login')
    expect(target.dataset.settingHighlighted).toBe('true')
  })

  test('a row that loads later is marked when it appears', async () => {
    const stop = highlightSetting('Default editor')
    document.body.innerHTML = row('Default editor')
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    target.scrollIntoView = () => undefined
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(target.dataset.settingHighlighted).toBe('true')
    stop()
  })

  test('a label that never appears leaves the page alone and stops waiting on request', () => {
    document.body.innerHTML = row('Open at login')
    const stop = highlightSetting('Missing row')
    stop()
    expect(document.querySelector('[data-setting-highlighted]')).toBeNull()
  })
})
