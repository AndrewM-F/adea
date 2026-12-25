// A pane too narrow for its action row folds it into a menu. The row shows a floating pane as a
// pressed button; the menu has only words, so they say what choosing it does now.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { PaneActions } = await import('../src/layout/pane-actions')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const items = () => [...document.querySelectorAll('[role="menuitem"]')]

async function menuWords(floating: boolean): Promise<string> {
  const dispose = render(
    () => (
      <PaneActions
        paneName="terminal"
        floating={floating}
        zoomed={false}
        canFloat
        canZoom
        canSplit
        onSplit={() => undefined}
        onFloat={() => undefined}
        onZoom={() => undefined}
        onClose={() => undefined}
      />
    ),
    document.body
  )
  const more = document.querySelector<HTMLElement>('[aria-label="More terminal pane actions"]')!
  more.focus()
  more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  more.click()
  await until(() => items().length > 0, 'the open menu')
  const words = items()
    .map((item) => item.textContent)
    .join('\n')
  dispose()
  return words
}

test('the menu says whether the pane floats or goes back', async () => {
  const docked = await menuWords(false)
  expect(docked).toContain('Float Pane')
  expect(docked).not.toContain('Restore Pane')
  const floating = await menuWords(true)
  expect(floating).toContain('Restore Pane')
  expect(floating).not.toContain('Float Pane')
})
