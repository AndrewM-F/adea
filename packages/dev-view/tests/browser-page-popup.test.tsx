// The page's drop-downs and date fields, drawn by Adea: the keyboard works in them at once.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { BrowserPagePopup } = await import('../src/browser/browser-page-popup')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const box = () => ({ x: 0, y: 0, width: 200, height: 30 })

/** Opens the popup as the pane does: the page view has the focus. */
function open(popup: Record<string, unknown>) {
  const page = document.createElement('canvas')
  page.tabIndex = 0
  const host = document.createElement('div')
  document.body.append(page, host)
  page.focus()
  dispose = render(
    () => (
      <BrowserPagePopup
        popup={{ id: 'p1', rect: box(), ...popup } as never}
        anchor={box}
        anchorInViewport={box}
        onChoose={() => undefined}
        onClose={() => undefined}
      />
    ),
    host
  )
  return page
}

test('a drop-down takes the keyboard from the page', async () => {
  const page = open({
    control: 'select',
    selectedIndex: 1,
    options: ['one', 'two'].map((label, index) => ({ index, label, disabled: false, group: '' })),
  })
  await until(() => document.activeElement !== page, 'the popup to take the focus')
  expect(
    document.activeElement?.closest('[data-slot="select-content"], [role="listbox"]')
  ).toBeTruthy()
})

test('a date field takes the keyboard from the page', async () => {
  const page = open({ control: 'date', value: '2026-12-25' })
  await until(() => document.activeElement !== page, 'the popup to take the focus')
  expect((document.activeElement as HTMLInputElement | null)?.type).toBe('date')
})
