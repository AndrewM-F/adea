// Focus inside a Settings page when the focused control is disabled or leaves. The dialog's focus
// trap is played by hand: it puts focus that was lost on the dialog's own frame.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
const { keepSettingsFocus } = await import('../../src/settings-focus')

const at = (id: string) => document.getElementById(id) as HTMLButtonElement
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const focused = () => document.activeElement?.id
const exportRow = (id: string) =>
  `<div data-slot="settings-row"><span data-slot="settings-row-label">Export</span><button id="${id}">Go</button></div>`
let stop: () => void

beforeEach(() => {
  document.body.innerHTML = `
    <div role="dialog" id="frame" tabindex="-1">
      <button id="nav">Section</button>
      <div role="tabpanel" id="page">
        <div data-slot="settings-section">
          <button id="first">First</button>
          <div data-slot="settings-row">
            <button data-slot="settings-row-help">About</button>
            <button id="gone">Remove</button>
            <button id="near">Change</button>
          </div>
        </div>
      </div>
    </div>`
  stop = keepSettingsFocus(at('page'))
})
afterEach(() => stop())
afterAll(() => GlobalRegistrator.unregister())

test('a control disabled while its action runs gets focus back when it is enabled', async () => {
  at('gone').focus()
  at('gone').disabled = true
  at('frame').focus()
  await settle()
  expect(focused()).toBe('frame')
  at('gone').disabled = false
  await settle()
  expect(focused()).toBe('gone')
})

test('a control that leaves gives focus to the nearest one left, not to the help button', async () => {
  at('gone').focus()
  at('gone').remove()
  at('frame').focus()
  await settle()
  expect(focused()).toBe('near')
  at('near').closest('[data-slot="settings-row"]')!.remove()
  at('frame').focus()
  await settle()
  expect(focused()).toBe('first')
})

test('a row drawn again in another form keeps focus in the row of that name', async () => {
  const section = document.querySelector('[data-slot="settings-section"]')!
  section.insertAdjacentHTML('beforeend', exportRow('export'))
  at('export').focus()
  at('export').closest('[data-slot="settings-row"]')!.remove()
  section.insertAdjacentHTML('beforeend', exportRow('download'))
  at('frame').focus()
  await settle()
  expect(focused()).toBe('download')
})

test('focus the person moved is not taken back', async () => {
  at('gone').focus()
  at('gone').disabled = true
  at('nav').focus()
  at('gone').disabled = false
  await settle()
  expect(focused()).toBe('nav')
  at('near').focus()
  at('frame').dispatchEvent(new Event('pointerdown', { bubbles: true }))
  at('frame').focus()
  at('gone').remove()
  await settle()
  expect(focused()).toBe('frame')
})
