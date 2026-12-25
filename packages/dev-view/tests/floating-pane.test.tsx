// The floating pane from the keyboard: its header's arrow keys move it, and with Shift resize it,
// which was only possible by dragging its corner.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { FloatingPane } = await import('../src/layout/floating-pane')

afterAll(() => GlobalRegistrator.unregister())

test('Shift with the arrow keys resizes the floating pane inside its center', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <FloatingPane
        leaf={() => ({ kind: 'leaf', id: 'leaf-a', pane: 'terminal' }) as never}
        label="terminal pane"
        name="Claude Code zsh"
        focused
        title={<span>Claude Code zsh</span>}
        actions={undefined}
        onFocus={() => undefined}
      >
        <p>content</p>
      </FloatingPane>
    ),
    host
  )
  flush()
  const frame = host.querySelector<HTMLElement>('.dev-floating-pane')!
  // The test page has no layout: the frame is 400 by 300 in a center 440 wide and 600 high.
  const size = (name: 'width' | 'height', start: number) => () =>
    Number.parseFloat(frame.style.getPropertyValue(name)) || start
  Object.defineProperties(frame, {
    offsetWidth: { get: size('width', 400) },
    offsetHeight: { get: size('height', 300) },
    offsetParent: { get: () => host },
  })
  host.getBoundingClientRect = () => ({ width: 440, height: 600 }) as DOMRect
  const handle = host.querySelector<HTMLElement>('button')!
  const press = (key: string) =>
    handle.dispatchEvent(
      new KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true, cancelable: true })
    )
  press('ArrowDown')
  expect(frame.style.getPropertyValue('height')).toBe('316px')
  expect(frame.style.getPropertyValue('width')).toBe('')
  press('ArrowUp')
  press('ArrowUp')
  expect(frame.style.getPropertyValue('height')).toBe('284px')
  press('ArrowLeft')
  expect(frame.style.getPropertyValue('width')).toBe('384px')
  // Never wider than the center less the gap on each side.
  for (let index = 0; index < 5; index += 1) press('ArrowRight')
  expect(frame.style.getPropertyValue('width')).toBe('416px')
  // The handle is named for what it shows, so speech control can press it by its visible words.
  expect(handle.getAttribute('aria-label')).toBe('Move Claude Code zsh')
  dispose()
  host.remove()
})
