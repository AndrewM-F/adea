// Mac check of !885: Runtime resources opened a second or two after the click, while the host
// waited for the pane's chunk. The sheet now opens at once on its pending shape, and the pane takes
// that panel's place without fading in again. The DOM is registered before the components load.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ResourcesSheet } = await import('../src/resources/resources-sheet')

afterAll(() => GlobalRegistrator.unregister())
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 4_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never saw ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const pending = () => document.querySelector('[data-resources-pending]')

test('the sheet shows its skeleton at once, then the pane without a second open', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(render(() => <ResourcesSheet onClose={() => {}} />, host))
  await waitFor(() => pending() !== null, 'the pending skeleton')
  expect(pending()?.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe(
    'Loading runtime resources'
  )
  // No caption while it loads.
  expect(pending()?.textContent?.trim()).toBe('')
  await waitFor(
    () => document.querySelector('[role="region"][aria-label="Runtime resources"]') !== null,
    'the pane'
  )
  expect(pending()).toBeNull()
  expect(
    document.querySelector('[data-resources-sheet]')?.hasAttribute('data-replaces-pending')
  ).toBe(true)
})
