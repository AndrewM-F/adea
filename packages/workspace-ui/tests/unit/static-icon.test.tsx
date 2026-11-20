import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MessageSquareReply } = await import('@lucide/solid')
const { staticIcon } = await import('../../src/static-icon')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a static icon is the markup the icon draws, copied for each use', () => {
  const drawn = document.createElement('div')
  const dispose = render(() => <MessageSquareReply aria-hidden="true" />, drawn)
  const icon = staticIcon(MessageSquareReply)
  const first = icon() as Element
  const second = icon() as Element
  expect(first.outerHTML).toBe(drawn.innerHTML)
  expect(second.outerHTML).toBe(first.outerHTML)
  expect(second).not.toBe(first)
  dispose()
})
