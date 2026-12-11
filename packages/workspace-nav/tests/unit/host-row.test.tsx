// Settings › Machines › Your machines: each machine is two lines. Its name, badges and controls sit
// on the first; its muted detail (OS, version, how it is reached) on its own second line, under the
// name, never squeezed into the first.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { HostRow } = await import('../../src/host-mark')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('a machine row puts its detail on a second line under the name', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <HostRow
        icon={<svg />}
        title="This computer"
        badges={<span data-badge="">Online</span>}
        detail="macOS · v1.2.3"
        actions={<span data-action="">Rename</span>}
      />
    ),
    root
  )
  const title = document.querySelector('[data-slot="host-row-title"]')!
  const detail = document.querySelector('[data-slot="host-row-detail"]')!
  const actions = document.querySelector('[data-slot="host-row-actions"]')!
  // The name's line holds the name and its badges, and nothing else.
  const nameLine = title.parentElement!
  expect(nameLine.querySelector('[data-badge]')).not.toBeNull()
  expect(nameLine.contains(detail)).toBe(false)
  // The detail is the next line in the same column, under the name.
  expect(detail.parentElement).toBe(nameLine.parentElement)
  expect(nameLine.nextElementSibling).toBe(detail)
  expect(nameLine.parentElement!.className).toContain('flex-col')
  expect(detail.className).toContain('text-muted-foreground')
  // The controls stay at the end of the first line, outside the name's column.
  expect(nameLine.parentElement!.contains(actions)).toBe(false)
})

test('a row without detail stays one line', () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <HostRow icon={<svg />} title="devbox" />, root)
  expect(document.querySelector('[data-slot="host-row-detail"]')).toBeNull()
})
