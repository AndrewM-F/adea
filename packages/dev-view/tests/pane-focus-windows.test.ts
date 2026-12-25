import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const { paneFocusMode } = await import('@adea-ai/ui/components/layout/split-layout/pane-focus')
await import('../src/layout/pane-keyboard')

const chosen = (newValue: string | null) =>
  window.dispatchEvent(
    Object.assign(new Event('storage'), { key: 'adea:pane-focus-mode:v1', newValue })
  )

test('panes take focus the way another window chose', () => {
  expect(paneFocusMode()).toBe('hover')
  chosen('click')
  expect(paneFocusMode()).toBe('click')
  chosen(null)
  expect(paneFocusMode()).toBe('hover')
})
