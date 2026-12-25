// Finding and marking the row a palette pick names. The DOM is registered first, as the other
// component tests do, and the rows are plain markup carrying the shared Settings slots.
import { afterAll, afterEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { findSettingTarget, highlightSetting } = await import('../../src/settings-highlight')
const { until } = await import('./until')

afterEach(() => {
  jest.useRealTimers()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const row = (label: string) =>
  `<div data-slot="settings-row"><div data-slot="settings-row-content"><div data-slot="settings-row-label"> ${label} </div></div><button>x</button></div>`

/** The open section's panel, with the id the Settings tabs give it. */
const page = (section: string, content: string) =>
  `<div role="tabpanel" id="tabs-1-content-${section}">${content}</div>`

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

  test('a section and a row with a slot name of their own are found too', () => {
    document.body.innerHTML = `<section data-slot="folder-sync"><h2>Folders</h2>${row('Sync a folder').replace('"settings-row"', '"folder-sync-add"')}</section>`
    expect(findSettingTarget('Folders')?.getAttribute('data-slot')).toBe('folder-sync')
    expect(findSettingTarget('Sync a folder')?.getAttribute('data-slot')).toBe('folder-sync-add')
  })

  test('a label that is not on the page finds nothing', () => {
    document.body.innerHTML = `<section data-slot="settings-section"><h2>App</h2>${row('Open at login')}</section>`
    expect(findSettingTarget('Launch on boot')).toBeNull()
  })
})

describe('marking a setting', () => {
  test('a row already on the page is marked at once', async () => {
    document.body.innerHTML = page('account', row('Open at login'))
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    target.scrollIntoView = () => undefined
    highlightSetting('Open at login', 'account')
    expect(target.dataset.settingHighlighted).toBe('true')
  })

  test('a row that loads later is marked when it appears', async () => {
    const stop = highlightSetting('Default editor', 'account')
    document.body.innerHTML = page('account', row('Default editor'))
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    target.scrollIntoView = () => undefined
    await until(() => target.dataset.settingHighlighted === 'true', 'the late row to be marked')
    stop()
  })

  test('a row of the same name on the page being left is not the one', async () => {
    document.body.innerHTML = page('machine-execution', row('Execution mode'))
    const left = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    left.scrollIntoView = () => undefined
    highlightSetting('Execution mode', 'source-control')
    expect(left.dataset.settingHighlighted).toBeUndefined()
    document.body.innerHTML = page('source-control', row('Execution mode'))
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    target.scrollIntoView = () => undefined
    await until(() => target.dataset.settingHighlighted === 'true', 'the opened page row')
  })

  test('a row pushed out of view or drawn anew while its page loads is brought back', async () => {
    document.body.innerHTML = page('account', row('Default editor'))
    const panel = document.querySelector('[role="tabpanel"]')!
    const first = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    let scrolls = 0
    first.scrollIntoView = () => void scrolls++
    const stop = highlightSetting('Default editor', 'account')
    panel.insertAdjacentHTML('afterbegin', row('Loaded late'))
    await until(() => scrolls === 2, 'the row to be brought back')
    panel.innerHTML = row('Default editor')
    const second = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    second.scrollIntoView = () => undefined
    await until(() => second.dataset.settingHighlighted === 'true', 'the new row to be marked')
    stop()
  })

  test('a row drawn anew keeps the keyboard focus it was given', async () => {
    const control = row('Default editor').replace('</div>', '</div><button>Change</button>')
    document.body.innerHTML = page('account', control)
    const stop = highlightSetting('Default editor', 'account', { focus: true })
    const first = document.activeElement
    expect(first?.textContent).toBe('Change')
    document.querySelector('[role="tabpanel"]')!.innerHTML = control
    await until(
      () => document.activeElement !== first && document.activeElement?.textContent === 'Change',
      'the new control to be focused'
    )
    stop()
  })

  test('a section taller than the page is brought to its heading', () => {
    document.body.innerHTML = page('account', '<section><h2>Usage limits</h2></section>')
    let brought = ''
    for (const name of ['section', 'h2'])
      document.querySelector<HTMLElement>(name)!.scrollIntoView = () => void (brought = name)
    highlightSetting('Usage limits', 'account')()
    expect(brought).toBe('h2')
  })

  test('once the person scrolls, the row is left where they put it', async () => {
    document.body.innerHTML = page('account', row('Default editor'))
    let scrolls = 0
    document.querySelector<HTMLElement>('[data-slot="settings-row"]')!.scrollIntoView = () =>
      void scrolls++
    highlightSetting('Default editor', 'account')
    window.dispatchEvent(new Event('wheel'))
    // The observer that follows this change proves the earlier one would have been delivered.
    const control = highlightSetting('Later', 'agents')
    document.body.insertAdjacentHTML('beforeend', page('agents', row('Later')))
    await until(
      () => document.querySelectorAll('[data-setting-highlighted]').length === 2,
      'the control row to be marked'
    )
    control()
    expect(scrolls).toBe(1)
  })

  test('the mark lasts a moment and then goes', () => {
    jest.useFakeTimers()
    document.body.innerHTML = page('account', row('Open at login'))
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    const scrolls: unknown[] = []
    target.scrollIntoView = (options) => void scrolls.push(options)
    highlightSetting('Open at login', 'account')
    expect(scrolls).toEqual([{ block: 'center', behavior: 'auto' }])
    jest.advanceTimersByTime(1_599)
    expect(target.dataset.settingHighlighted).toBe('true')
    jest.advanceTimersByTime(1)
    expect(target.dataset.settingHighlighted).toBeUndefined()
  })

  test('a row that arrives after three seconds is left alone: the wait has ended', async () => {
    jest.useFakeTimers()
    highlightSetting('Default editor', 'account')
    jest.advanceTimersByTime(3_000)
    jest.useRealTimers()
    document.body.innerHTML = page('account', row('Default editor'))
    const target = document.querySelector<HTMLElement>('[data-slot="settings-row"]')!
    target.scrollIntoView = () => undefined
    // A row that does arrive in time is marked from the observer's next delivery; one more row
    // added after this one proves that delivery happened, so the absence below is final.
    const control = highlightSetting('Open at login', 'agents')
    document.body.insertAdjacentHTML('beforeend', page('agents', row('Open at login')))
    await until(
      () => document.querySelectorAll('[data-setting-highlighted]').length > 0,
      'the in-time row to be marked'
    )
    control()
    expect(target.dataset.settingHighlighted).toBeUndefined()
  })

  test('a label that never appears leaves the page alone and stops waiting on request', () => {
    document.body.innerHTML = page('account', row('Open at login'))
    const stop = highlightSetting('Missing row', 'account')
    stop()
    expect(document.querySelector('[data-setting-highlighted]')).toBeNull()
  })
})
