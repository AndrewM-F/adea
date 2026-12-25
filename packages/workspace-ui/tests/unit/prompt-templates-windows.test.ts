// Two Adea windows share one list of prompt templates. A template saved in one must survive a
// change made in the other, also when that other window read the list before and shows it nowhere.
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()
// The shared copy outlives a test page, so one left by an earlier file or run starts afresh here.
const shared = (globalThis as Record<symbol, object | undefined>)[
  Symbol.for('adea.workspace-ui.prompt-templates')
]
if (shared) Object.assign(shared, { value: undefined, following: false })

const {
  addPromptTemplate,
  PROMPT_TEMPLATES_STORAGE_KEY,
  promptTemplates,
  removePromptTemplate,
  subscribePromptTemplates,
} = await import('../../src/prompt-templates')

afterAll(() => GlobalRegistrator.unregister())

type Stored = { id: string; title: string; prompt: string }
const stored = () =>
  JSON.parse(localStorage.getItem(PROMPT_TEMPLATES_STORAGE_KEY) ?? '[]') as Stored[]

/** What the browser does here when another window saves the list. */
function saveInOtherWindow(templates: readonly Stored[]) {
  const newValue = JSON.stringify(templates)
  localStorage.setItem(PROMPT_TEMPLATES_STORAGE_KEY, newValue)
  window.dispatchEvent(new StorageEvent('storage', { key: PROMPT_TEMPLATES_STORAGE_KEY, newValue }))
}

const theirs = { id: 'theirs', title: 'Theirs', prompt: 'Saved in the other window.' }

beforeEach(() => {
  saveInOtherWindow([])
})

test('a template saved in another window survives a change made here', () => {
  addPromptTemplate({ title: 'Mine', prompt: 'Saved here.' })
  saveInOtherWindow([...stored(), theirs])
  addPromptTemplate({ title: 'Later', prompt: 'Saved here afterwards.' })
  expect(stored().map((template) => template.title)).toEqual(['Mine', 'Theirs', 'Later'])
})

test('a template deleted in another window does not come back', () => {
  const mine = addPromptTemplate({ title: 'Mine', prompt: 'Saved here.' })!
  saveInOtherWindow([theirs])
  removePromptTemplate(mine.id)
  addPromptTemplate({ title: 'Later', prompt: 'Saved here afterwards.' })
  expect(stored().map((template) => template.title)).toEqual(['Theirs', 'Later'])
})

test('a view that shows the templates is told once, with the new list, until it closes', () => {
  const shown: string[][] = []
  const stop = subscribePromptTemplates(() =>
    shown.push(promptTemplates().map((template) => template.title))
  )
  saveInOtherWindow([theirs])
  expect(shown).toEqual([['Theirs']])
  stop()
  saveInOtherWindow([])
  expect(shown).toHaveLength(1)
})
