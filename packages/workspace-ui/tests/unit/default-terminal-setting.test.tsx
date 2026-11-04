// The "Default terminal app" row, exercised as a person uses it: it lists what the shell found, saves a
// pick through the shell and shows its answer, says so when no terminal is installed, and keeps the
// previous pick when the shell refuses. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DefaultTerminalService, DefaultTerminalState } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { DefaultTerminalSetting } = await import('../../src/default-terminal-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the row never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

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
    const { container, select } = mount({
      get: async () => ({ installed, selected: 'terminal' }),
      set: async () => {
        throw new Error('terminal_unavailable')
      },
    })
    await waitFor(() => select()?.value === 'terminal', 'the stored pick')
    select()!.value = 'ghostty'
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => container.textContent!.includes('Could not change this.'), 'the notice')
    expect(select()!.value).toBe('terminal')
  })
})
