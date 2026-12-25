// The "File openers" card, exercised as a person uses it: existing choices are listed, a new file
// type is added with an editor, a choice is changed or removed through the shell, and the card is
// absent when no editor is installed. The DOM is registered before the components load because
// Solid's browser build decides what it is when it is imported.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DefaultEditorService, DefaultEditorState } from '../../src/platform'

GlobalRegistrator.register()

// Toasts go to the shared recorder: a mock of this file's own would take other files' toasts.
const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { FileOpenersSetting } = await import('../../src/file-openers-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`the card never showed ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const installed = [
  { id: 'vscode', label: 'Visual Studio Code' },
  { id: 'zed', label: 'Zed' },
]

function fake(initial: Partial<DefaultEditorState> = {}) {
  let current: DefaultEditorState = { installed, selected: null, byExtension: {}, ...initial }
  const calls: Array<[string, string | null]> = []
  const service: DefaultEditorService = {
    get: async () => current,
    set: async () => current,
    setFileOpener: async (extension, id) => {
      calls.push([extension, id])
      const byExtension = { ...current.byExtension }
      if (id === null) delete byExtension[extension]
      else byExtension[extension] = id
      current = { ...current, byExtension }
      return current
    },
  }
  return { service, calls }
}

function mount(service: DefaultEditorService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <FileOpenersSetting service={service} />, container))
  return container
}

function type(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('File openers', () => {
  test('shows nothing when no editor is installed', async () => {
    const container = mount({
      get: async () => ({ installed: [], selected: null, byExtension: {} }),
      set: async () => ({ installed: [], selected: null, byExtension: {} }),
      setFileOpener: async () => ({ installed: [], selected: null, byExtension: {} }),
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(container.textContent).not.toContain('File openers')
  })

  test('adds a file type, changes its editor and removes it', async () => {
    const { service, calls } = fake({ byExtension: { md: 'zed' } })
    const container = mount(service)
    await waitFor(() => container.textContent!.includes('.md files'), 'the existing choice')
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="File type"]')!
    const picker = () =>
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Editor for the new file type"]'
      )!
    const add = () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!
    expect(add().disabled).toBe(true)
    type(field(), '.TS')
    picker().value = 'vscode'
    picker().dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => !add().disabled, 'the Add button enabled')
    add().click()
    await waitFor(() => container.textContent!.includes('.ts files'), 'the new type')
    expect(calls).toEqual([['ts', 'vscode']])
    expect(field().value).toBe('')

    const tsPicker = () =>
      container.querySelector<HTMLSelectElement>('select[aria-label="Opener for .ts files"]')!
    tsPicker().value = 'zed'
    tsPicker().dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => calls.length === 2, 'the change')
    expect(calls[1]).toEqual(['ts', 'zed'])

    const removeMd = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove the opener for .md files"]'
      )!
    // The controls stay disabled while the change is saved; a person clicks once they are back.
    await waitFor(() => !removeMd().disabled, 'the change saved')
    removeMd().click()
    await waitFor(() => !container.textContent!.includes('.md files'), 'the removal')
    expect(calls[2]).toEqual(['md', null])
  })

  test('a refused change says so and keeps the earlier choice on screen', async () => {
    const { service } = fake({ byExtension: { md: 'zed' } })
    const container = mount({
      ...service,
      setFileOpener: async () => {
        throw new Error('editor_unavailable')
      },
    })
    await waitFor(() => container.textContent!.includes('.md files'), 'the choice')
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Opener for .md files"]'
    )!
    select.value = 'vscode'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await waitFor(() => recordedTitles().includes('Could not change this.'), 'the toast')
    expect(container.textContent).not.toContain('Could not change this.')
    expect(select.value).toBe('zed')
  })
})
