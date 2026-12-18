// The "Default terminal app" row, exercised as a person uses it: it lists what the shell found, saves a
// pick through the shell and shows its answer, says so when no terminal is installed, and keeps the
// previous pick when the shell refuses. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DefaultTerminalService, DefaultTerminalState } from '../../src/platform'

GlobalRegistrator.register()

// Record toast titles instead of mounting a toaster; the real module goes back afterwards.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { DefaultTerminalSetting } = await import('../../src/default-app-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  toasts.length = 0
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')
/** Waits for what the row shows after its async read. */
const waitFor = (check: () => boolean, what: string) => until(check, what, 5_000)

function mount(service: DefaultTerminalService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <DefaultTerminalSetting service={service} />, container))
  const select = () => container.querySelector<HTMLSelectElement>('select')
  return { container, select }
}

const installed = [
  { id: 'terminal', label: 'Terminal' },
  { id: 'ghostty', label: 'Ghostty' },
]

describe('Default terminal app', () => {
  test('lists the installed terminals and saves a pick through the shell', async () => {
    let current: DefaultTerminalState = { installed, selected: null }
    const calls: Array<string | null> = []
    const { container, select } = mount({
      get: async () => current,
      set: async (id) => {
        calls.push(id)
        current = { installed, selected: id }
        return current
      },
    })
    await waitFor(() => select() !== null, 'the list')
    expect([...select()!.options].map((option) => option.textContent)).toEqual([
      'None',
      'Terminal',
      'Ghostty',
    ])
    expect(container.textContent).toContain('Default terminal app')
    select()!.value = 'ghostty'
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => calls.length === 1 && select()!.value === 'ghostty', 'the pick')
    select()!.value = ''
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => calls.length === 2 && select()!.value === '', 'none again')
    expect(calls).toEqual(['ghostty', null])
  })

  test('says so when no supported terminal app is installed', async () => {
    const { container, select } = mount({
      get: async () => ({ installed: [], selected: null }),
      set: async () => ({ installed: [], selected: null }),
    })
    await waitFor(
      () => container.textContent!.includes('No supported terminal app found.'),
      'the note'
    )
    expect(select()).toBeNull()
  })

  test('a refused change says so and keeps the earlier pick', async () => {
    const { select } = mount({
      get: async () => ({ installed, selected: 'terminal' }),
      set: async () => {
        throw new Error('terminal_unavailable')
      },
    })
    await waitFor(() => select()?.value === 'terminal', 'the stored pick')
    select()!.value = 'ghostty'
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => toasts.includes('Could not change this.'), 'the toast')
    expect(select()!.value).toBe('terminal')
  })
})
