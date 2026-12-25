// The person's prompt templates: the device store, the chips under a new conversation with their
// Add template button, and the Settings section that edits, reorders and deletes them.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createSignal } = await import('solid-js')
const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click', 'input'])
const store = await import('../../src/prompt-templates')
const { PromptSuggestions, PromptTemplatesSettings } = await import('../../src/prompt-templates-ui')

const {
  addPromptTemplate,
  movePromptTemplate,
  normalizePromptTemplates,
  PROMPT_TEMPLATE_LIMIT,
  PROMPT_TEMPLATE_TITLE_LIMIT,
  PROMPT_TEMPLATES_STORAGE_KEY,
  promptTemplates,
  removePromptTemplate,
  updatePromptTemplate,
} = store

/** Clears storage and the shared in-memory copy the store keeps between reads. */
const resetStore = () => {
  localStorage.clear()
  const state = (globalThis as Record<symbol, { value: unknown; unsaved?: boolean }>)[
    Symbol.for('adea.workspace-ui.prompt-templates')
  ]
  if (state) {
    state.value = undefined
    state.unsaved = false
  }
}

let dispose: (() => void) | undefined
beforeEach(resetStore)
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )
const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  element.value = value
  element.dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const rows = () =>
  [...document.querySelectorAll('[data-prompt-template-row]')].map(
    (row) => row.querySelector('[data-slot="settings-row-label"]')?.textContent
  )
const titles = () => promptTemplates().map((template) => template.title)

describe('the template store', () => {
  test('adds, edits, moves and removes templates, kept on this device', () => {
    const first = addPromptTemplate({
      title: '  Standup ',
      prompt: ' What changed since yesterday? ',
    })
    addPromptTemplate({ title: 'Triage', prompt: 'Triage new issues' })
    expect(first).toMatchObject({ title: 'Standup', prompt: 'What changed since yesterday?' })
    expect(titles()).toEqual(['Standup', 'Triage'])
    movePromptTemplate(first!.id, 1)
    expect(titles()).toEqual(['Triage', 'Standup'])
    movePromptTemplate(first!.id, 1)
    expect(titles()).toEqual(['Triage', 'Standup'])
    updatePromptTemplate(first!.id, { title: 'Daily', prompt: 'Summarize today' })
    expect(promptTemplates()[1]).toMatchObject({ title: 'Daily', prompt: 'Summarize today' })
    const stored = JSON.parse(localStorage.getItem(PROMPT_TEMPLATES_STORAGE_KEY)!)
    expect(stored.map((template: { title: string }) => template.title)).toEqual(['Triage', 'Daily'])
    removePromptTemplate(first!.id)
    expect(titles()).toEqual(['Triage'])
  })

  test('a change here keeps the templates another window saved since', () => {
    addPromptTemplate({ title: 'Standup', prompt: 'What changed?' })
    // The other window's save, before this one heard of it.
    const saved = JSON.parse(localStorage.getItem(PROMPT_TEMPLATES_STORAGE_KEY)!)
    localStorage.setItem(
      PROMPT_TEMPLATES_STORAGE_KEY,
      JSON.stringify([...saved, { id: 'other', title: 'Triage', prompt: 'Triage new issues' }])
    )
    addPromptTemplate({ title: 'Review', prompt: 'Review my pull requests' })
    expect(titles()).toEqual(['Standup', 'Triage', 'Review'])
  })

  test('templates last for the session when the browser gives no storage', () => {
    const real = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError')
      },
    })
    try {
      addPromptTemplate({ title: 'One', prompt: 'first' })
      addPromptTemplate({ title: 'Two', prompt: 'second' })
      expect(titles()).toEqual(['One', 'Two'])
    } finally {
      if (real) Object.defineProperty(window, 'localStorage', real)
      else Reflect.deleteProperty(window, 'localStorage')
    }
  })

  test('templates that do not read whole are kept beside the list that replaces them', () => {
    const copy = `${PROMPT_TEMPLATES_STORAGE_KEY}:quarantine:v1`
    const long = JSON.stringify([{ id: 'a', title: 'A', prompt: 'p'.repeat(5000) }])
    for (const damaged of ['[{"id":"a","title":"Standup","pro', long]) {
      resetStore()
      localStorage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, damaged)
      addPromptTemplate({ title: 'Review', prompt: 'Review my pull requests' })
      expect(titles()).toContain('Review')
      expect(localStorage.getItem(copy)).toBe(damaged)
    }
  })

  test('refuses empty fields, clips long titles and stops at the limit', () => {
    expect(addPromptTemplate({ title: ' ', prompt: 'x' })).toBeUndefined()
    expect(addPromptTemplate({ title: 'x', prompt: '  ' })).toBeUndefined()
    const long = addPromptTemplate({ title: 'a'.repeat(80), prompt: 'p' })
    expect(long!.title).toHaveLength(PROMPT_TEMPLATE_TITLE_LIMIT)
    for (let index = 1; index < PROMPT_TEMPLATE_LIMIT; index += 1)
      addPromptTemplate({ title: `T${index}`, prompt: 'p' })
    expect(promptTemplates()).toHaveLength(PROMPT_TEMPLATE_LIMIT)
    expect(addPromptTemplate({ title: 'One more', prompt: 'p' })).toBeUndefined()
  })

  test('reads a stored list entry by entry, dropping bad and repeated entries', () => {
    expect(
      normalizePromptTemplates([
        { id: 'a', title: 'A', prompt: 'first' },
        { id: 'a', title: 'Again', prompt: 'repeat' },
        { id: 'b', title: '', prompt: 'no title' },
        { id: 'c', title: 'C', prompt: 3 },
        null,
        { id: 'd', title: 'D', prompt: 'fourth' },
      ]).map((template) => template.id)
    ).toEqual(['a', 'd'])
    expect(normalizePromptTemplates('nope')).toEqual([])
  })
})

test('a template chip fills in its prompt, and a built-in chip its own text', async () => {
  addPromptTemplate({ title: 'Standup', prompt: 'What changed since yesterday?' })
  const selected: string[] = []
  dispose = render(
    () => (
      <PromptSuggestions
        suggestions={['Plan the next milestone']}
        draft=""
        onSelect={(text) => selected.push(text)}
      />
    ),
    document.body
  )
  await settle()
  const group = document.querySelector('[aria-label="Suggested prompts"]')!
  expect(
    [...group.querySelectorAll('[data-slot="suggestion"]')].map((chip) => chip.textContent)
  ).toEqual(['Plan the next milestone', 'Standup'])
  // The Add template button closes the row, to the right of the chips.
  expect(group.lastElementChild?.getAttribute('aria-label')).toBe('Add template')
  button('Standup')!.click()
  button('Plan the next milestone')!.click()
  expect(selected).toEqual(['What changed since yesterday?', 'Plan the next milestone'])
})

test('a chip keeps what the person wrote, and replaces what another chip filled in', async () => {
  addPromptTemplate({ title: 'Standup', prompt: 'What changed since yesterday?' })
  const [draft, setDraft] = createSignal('')
  dispose = render(
    () => <PromptSuggestions suggestions={['Plan']} draft={draft()} onSelect={setDraft} />,
    document.body
  )
  await settle()
  const pick = async (chip: string) => {
    button(chip)!.click()
    await settle()
    return draft()
  }
  expect(await pick('Plan')).toBe('Plan')
  expect(await pick('Standup')).toBe('What changed since yesterday?')
  setDraft('For the web team: ')
  await settle()
  expect(await pick('Plan')).toBe('For the web team:\n\nPlan')
  expect(await pick('Standup')).toBe('For the web team:\n\nWhat changed since yesterday?')
})

test('Add template saves a title and prompt and shows the new chip', async () => {
  dispose = render(
    () => <PromptSuggestions suggestions={[]} draft="" onSelect={() => undefined} />,
    document.body
  )
  await settle()
  button('Add template')!.click()
  await settle()
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.getAttribute('aria-label')).toBe('New template')
  const save = button('Save')!
  expect(save.disabled).toBe(true)
  type(dialog.querySelector<HTMLInputElement>('#prompt-template-title')!, 'Release notes')
  type(dialog.querySelector<HTMLTextAreaElement>('#prompt-template-prompt')!, 'Draft notes')
  await settle()
  expect(save.disabled).toBe(false)
  dialog.querySelector('form')!.requestSubmit()
  await settle()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(promptTemplates()).toMatchObject([{ title: 'Release notes', prompt: 'Draft notes' }])
  expect(button('Release notes')).toBeDefined()
})

test('Settings lists the templates to edit, reorder and delete', async () => {
  addPromptTemplate({ title: 'Standup', prompt: 'What changed?' })
  addPromptTemplate({ title: 'Triage', prompt: 'Triage issues' })
  dispose = render(() => <PromptTemplatesSettings />, document.body)
  await settle()
  expect(rows()).toEqual(['Standup', 'Triage'])
  expect(button('Move Standup up')!.getAttribute('aria-disabled')).toBe('true')
  button('Move Triage up')!.click()
  await settle()
  expect(rows()).toEqual(['Triage', 'Standup'])
  button('Edit Standup')!.click()
  await settle()
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.getAttribute('aria-label')).toBe('Edit template')
  const title = dialog.querySelector<HTMLInputElement>('#prompt-template-title')!
  expect(title.value).toBe('Standup')
  type(title, 'Daily')
  dialog.querySelector('form')!.requestSubmit()
  await settle()
  expect(rows()).toEqual(['Triage', 'Daily'])
  button('Delete Triage')!.click()
  await settle()
  expect(rows()).toEqual(['Daily'])
  button('Delete Daily')!.click()
  await settle()
  expect(document.body.textContent).toContain('No templates yet.')
})

const said = () => document.querySelector('[role="status"]')!.textContent

test('editing, moving and deleting a template keep keyboard focus and say what changed', async () => {
  for (const title of ['Standup', 'Triage']) addPromptTemplate({ title, prompt: title })
  dispose = render(() => <PromptTemplatesSettings />, document.body)
  await settle()
  const press = async (name: string) => {
    button(name)!.focus()
    button(name)!.click()
    await settle()
  }
  await press('Move Triage up')
  expect(said()).toContain('Triage')
  expect(said()).toContain('1 of 2')
  await press('Edit Standup')
  const dialog = document.querySelector('[role="dialog"]')!
  type(dialog.querySelector<HTMLInputElement>('#prompt-template-title')!, 'Daily')
  dialog.querySelector('form')!.requestSubmit()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(document.activeElement).toBe(button('Edit Daily')!)
  await press('Delete Triage')
  expect(said()).toContain('Triage')
  expect(document.activeElement).toBe(button('Delete Daily')!)
  await press('Delete Daily')
  expect(document.activeElement).toBe(button('Add template')!)
})
