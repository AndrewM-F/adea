// The "Default editor" row, exercised as a person uses it: it lists what the shell found, saves a
// pick through the shell and shows its answer, says so when no editor is installed, and keeps the
// previous pick when the shell refuses. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DefaultEditorService, DefaultEditorState } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { DefaultEditorSetting } = await import('../../src/default-editor-setting')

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

function mount(service: DefaultEditorService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <DefaultEditorSetting service={service} />, container))
  const select = () => container.querySelector<HTMLSelectElement>('select')
  return { container, select }
}

const installed = [
  { id: 'vscode', label: 'Visual Studio Code' },
  { id: 'zed', label: 'Zed' },
]

describe('Default editor', () => {
  test('lists the installed editors and saves a pick through the shell', async () => {
    let current: DefaultEditorState = { installed, selected: null, byExtension: {} }
    const calls: Array<string | null> = []
    const { container, select } = mount({
      get: async () => current,
      setFileOpener: async () => current,
      set: async (id) => {
        calls.push(id)
        current = { installed, selected: id, byExtension: {} }
        return current
      },
    })
    await waitFor(() => select() !== null, 'the list')
    expect([...select()!.options].map((option) => option.textContent)).toEqual([
      'None',
      'Visual Studio Code',
      'Zed',
    ])
    expect(container.textContent).toContain('Default editor')
    select()!.value = 'zed'
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => calls.length === 1 && select()!.value === 'zed', 'the pick')
    select()!.value = ''
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => calls.length === 2 && select()!.value === '', 'none again')
    expect(calls).toEqual(['zed', null])
  })

  test('says so when no supported editor is installed', async () => {
    const { container, select } = mount({
      get: async () => ({ installed: [], selected: null, byExtension: {} }),
      set: async () => ({ installed: [], selected: null, byExtension: {} }),
      setFileOpener: async () => ({ installed: [], selected: null, byExtension: {} }),
    })
    await waitFor(() => container.textContent!.includes('No supported editor found.'), 'the note')
    expect(select()).toBeNull()
  })

  test('a refused change says so and keeps the earlier pick', async () => {
    const { container, select } = mount({
      get: async () => ({ installed, selected: 'vscode', byExtension: {} }),
      set: async () => {
        throw new Error('editor_unavailable')
      },
      setFileOpener: async () => {
        throw new Error('editor_unavailable')
      },
    })
    await waitFor(() => select()?.value === 'vscode', 'the stored pick')
    select()!.value = 'zed'
    select()!.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => container.textContent!.includes('Could not change this.'), 'the notice')
    expect(select()!.value).toBe('vscode')
  })
})
