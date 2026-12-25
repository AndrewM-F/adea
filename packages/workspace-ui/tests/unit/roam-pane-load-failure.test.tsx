// The conversation stays open when its view does not load: the pane says so and offers another try.
// It was blank before, and only leaving the session, which a reload then forgot, got past that.
import { afterAll, afterEach, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

let up = false
void mock.module('../../src/roam/roam-pane', () => ({
  get RoamPane() {
    if (!up) throw new TypeError('Failed to fetch dynamically imported module')
    return () => <p data-conversation="">The conversation</p>
  },
}))
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { RoamPane } = await import('../../src/roam/pane-surface')

const warn = console.warn
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  console.warn = warn
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

const settle = async () => {
  for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const again = () =>
  [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === 'Try again')

test('a conversation whose view does not load says so and loads on another try', async () => {
  console.warn = () => undefined
  clearRecordedToasts()
  let left = 0
  dispose = render(
    () => (
      <RoamPane
        host={{} as never}
        client={{} as never}
        workspaceId="w1"
        onBack={() => (left += 1)}
      />
    ),
    document.body
  )
  await settle()
  expect(document.body.textContent).toContain('Couldn’t open the conversation')
  // The pane says it, so no toast says it again.
  expect(recordedTitles()).toEqual([])

  again()!.focus()
  again()!.click()
  await settle()
  expect(document.body.textContent).toContain('Couldn’t open the conversation')
  expect(document.activeElement).toBe(again()!)

  up = true
  again()!.click()
  await settle()
  expect(document.querySelector('[data-conversation]')).not.toBeNull()
  expect(again()).toBeUndefined()
  // Leaving is what makes the window forget its session: only the person does that.
  expect(left).toBe(0)
})
