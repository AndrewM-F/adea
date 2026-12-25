// Settings › Input & notifications › Panes: the row that chooses hover or click focus for panes.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { paneFocusMode, setPaneFocusMode } =
  await import('@adea-ai/ui/components/layout/split-layout/pane-focus')
const { otherWindowSaved } = await import('../../src/other-window-storage')
const { PaneFocusSetting } = await import('../../src/pane-focus-setting')

const disposers: Array<() => void> = []
beforeEach(() => setPaneFocusMode('hover'))
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

describe('the pane focus row', () => {
  test('defaults to hover and switches to click', () => {
    const host = document.createElement('div')
    document.body.append(host)
    disposers.push(render(() => <PaneFocusSetting />, host))
    const buttons = [...host.querySelectorAll('button')]
    const hover = buttons.find((button) => button.textContent === 'Hover')!
    const click = buttons.find((button) => button.textContent === 'Click')!
    expect(hover.getAttribute('aria-pressed')).toBe('true')
    click.click()
    flush()
    expect(paneFocusMode()).toBe('click')
    expect(click.getAttribute('aria-pressed')).toBe('true')
    setPaneFocusMode('hover')
    flush()
    expect(hover.getAttribute('aria-pressed')).toBe('true')
  })
  test('follows a choice made in another window', () => {
    const key = 'adea:pane-focus-mode:v1'
    localStorage.setItem(key, 'click')
    otherWindowSaved({ key })
    expect(paneFocusMode()).toBe('click')
    localStorage.removeItem(key)
    otherWindowSaved({ key })
    expect(paneFocusMode()).toBe('hover')
  })
})
