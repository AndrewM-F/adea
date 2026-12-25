// Octy Home open in two tabs: what one arranges, the other shows and keeps.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { flush } = await import('solid-js')
const { render } = await import('@solidjs/web')
const { createHomeLayout } = await import('../src/components/remote/home/home-layout')
const {
  addWidget,
  DEFAULT_REMOTE_HOME_LAYOUT,
  readRemoteHomeLayout,
  removeWidget,
  writeRemoteHomeLayout,
} = await import('../src/lib/remote-home-layout')
const { toast } = await import('@adea-ai/ui/components/ui/toast')

afterAll(() => GlobalRegistrator.unregister())

test('a change in one tab stays when the other tab changes something else', async () => {
  let home!: ReturnType<typeof createHomeLayout>
  const dispose = render(() => {
    home = createHomeLayout()
    return null
  }, document.body)
  await Promise.resolve()
  flush()
  const form = window.matchMedia('(min-width: 768px)').matches ? 'wide' : 'phone'

  // A browser tells the other tabs about a write, never the one that made it.
  const elsewhere = removeWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'usage')
  writeRemoteHomeLayout(form, elsewhere)
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'octy:home-layout:v1' }))
  flush()
  expect(home.layout()).toEqual(elsewhere)

  home.arrange(addWidget(home.layout(), 'recent'))
  expect(readRemoteHomeLayout(form)).toEqual(addWidget(elsewhere, 'recent'))
  dispose()
})

/** Replaced on the object itself: happy-dom binds its own copy of each method. */
const putSetItem = (value: Storage['setItem']) =>
  Object.defineProperty(localStorage, 'setItem', { configurable: true, value })
/** Storage that takes no more, as a full or blocked one; answers with how to free it. */
const fillStorage = () => {
  const { setItem } = localStorage
  putSetItem(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  return () => void putSetItem(setItem)
}

test('an arrangement that storage cannot keep is said once', () => {
  const said = spyOn(toast, 'error')
  const free = fillStorage()
  try {
    writeRemoteHomeLayout('phone', removeWidget(DEFAULT_REMOTE_HOME_LAYOUT, 'usage'))
    writeRemoteHomeLayout('phone', DEFAULT_REMOTE_HOME_LAYOUT)
    expect(said.mock.calls.map(([title]) => title)).toEqual(['Couldn’t save your Home changes'])
  } finally {
    said.mockRestore()
    free()
  }
})
