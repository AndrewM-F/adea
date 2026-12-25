// The bell's dot is drawn without a word, so the count is also said as it changes.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createSignal, flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { NotificationsControl } = await import('../src/components/notifications-control')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const item = (id: string) => ({ id, who: 'Claude Code', title: 'Run npm test', choices: [] })

test('an item that starts to wait is said, not only marked with a dot', () => {
  const [items, setItems] = createSignal<ReturnType<typeof item>[]>([])
  const dispose = render(
    () => (
      <NotificationsControl
        items={items()}
        onAnswer={() => undefined}
        onOpenItem={() => undefined}
      />
    ),
    document.body
  )
  flush()
  const status = document.querySelector('[role="status"]')
  expect(status?.textContent).toBe('')
  setItems([item('a')])
  flush()
  // The same region, so assistive technology reads its new text.
  expect(document.querySelector('[role="status"]')).toBe(status)
  expect(status?.textContent).toBe('1 needs you')
  setItems([item('a'), item('b')])
  flush()
  expect(status?.textContent).toBe('2 need you')
  setItems([])
  flush()
  expect(status?.textContent).toBe('')
  dispose()
})
