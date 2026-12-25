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

const opener = () => document.querySelector<HTMLElement>('[data-opens="cleanup"]')
const back = () => document.querySelector<HTMLElement>('.dev-resources__view-header button')

test('opening and closing a view of the sheet takes the keyboard with it', async () => {
  const snapshot = {
    processes: [],
    ports: [],
    metrics: [],
    retainedData: [],
    observedAt: new Date(0).toISOString(),
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({ accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }),
    execute: async (command: { operation: string }) =>
      command.operation === 'dev.resources.snapshot'
        ? { ok: true, value: snapshot }
        : { ok: false, error: { code: 'unavailable' } },
    subscribe: () => () => undefined,
  }
  const host = document.createElement('div')
  document.body.append(host)
  type Runtime = NonNullable<Parameters<typeof ResourcesSheet>[0]['runtime']>
  disposers.push(
    render(
      () => <ResourcesSheet runtime={runtime as unknown as Runtime} onClose={() => {}} />,
      host
    )
  )
  await waitFor(() => opener() !== null, 'the clean-up button')
  opener()!.focus()
  opener()!.click()
  await waitFor(() => back() !== null, 'the clean-up view')
  expect(document.activeElement === back()).toBe(true)
  back()!.click()
  await waitFor(() => back() === null, 'the main view')
  expect(document.activeElement === opener()).toBe(true)
})
