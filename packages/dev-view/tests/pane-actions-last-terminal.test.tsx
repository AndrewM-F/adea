// Dec 2 feedback: a session keeps at least one terminal, so the last terminal pane's Close Pane is
// disabled and says to close the session instead. The DOM is registered before Solid loads because
// its browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { PaneActions } = await import('../src/layout/pane-actions')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const mount = (canClose: boolean | undefined) => {
  let closed = 0
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <PaneActions
        paneName="terminal"
        floating={false}
        zoomed={false}
        canFloat={false}
        canZoom={false}
        canSplit
        {...(canClose === undefined ? {} : { canClose })}
        onSplit={() => undefined}
        onFloat={() => undefined}
        onZoom={() => undefined}
        onClose={() => {
          closed += 1
        }}
      />
    ),
    host
  )
  const close = host.querySelector<HTMLButtonElement>('[data-pane-action="dev.close-pane"]')!
  return {
    close,
    closed: () => closed,
    done: () => {
      dispose()
      host.remove()
    },
  }
}

const disabled = (element: HTMLElement) =>
  element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true'

test('the last terminal pane cannot be closed', () => {
  const pane = mount(false)
  expect(disabled(pane.close)).toBe(true)
  pane.close.click()
  expect(pane.closed()).toBe(0)
  pane.done()
})

test('any other pane closes', () => {
  const pane = mount(undefined)
  expect(disabled(pane.close)).toBe(false)
  pane.close.click()
  expect(pane.closed()).toBe(1)
  pane.done()
})
