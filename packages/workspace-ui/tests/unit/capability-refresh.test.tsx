// Refresh on the Local capabilities list stays a control the keyboard is on while the check runs:
// a disabled button drops focus, and the next Tab starts again from the top of Settings. The DOM
// is registered before Solid loads.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { CapabilityList } = await import('../../src/capability-card')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('Refresh is not disabled while a check runs, and starts no second one', () => {
  const [busy, setBusy] = createSignal(false)
  let refreshes = 0
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <CapabilityList
        busy={busy()}
        onRefresh={() => {
          refreshes += 1
          setBusy(true)
        }}
        snapshot={{ capabilities: [], checkedAt: '2026-12-25T00:00:00.000Z' } as never}
      />
    ),
    host
  )
  try {
    const refresh = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh local capability status"]'
    )!
    refresh.click()
    flush()
    expect(refresh.disabled).toBe(false)
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    refresh.click()
    expect(refreshes).toBe(1)
  } finally {
    dispose()
    host.remove()
  }
})
