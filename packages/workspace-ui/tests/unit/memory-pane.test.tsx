// Settings › Workspaces › Memory: nothing typed is lost without a word, and the list follows
// changes made by agents and other windows.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { WorkspaceMemoryEntry } from '@adea-ai/types'

import type { WorkspaceMemoryService } from '../../src/platform'

GlobalRegistrator.register()

const { recordedTitles, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { default: MemoryPane } = await import('../../src/memory-pane')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const note = (id: string, text: string, more: Partial<WorkspaceMemoryEntry> = {}) =>
  ({
    id,
    workspaceId: 'studio',
    text,
    source: 'user',
    origin: { kind: 'user' },
    status: 'active',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    revision: 1,
    ...more,
  }) as WorkspaceMemoryEntry

/** The desktop store's revision check over an in-memory list. */
function store(initial: WorkspaceMemoryEntry[]) {
  const state = { entries: initial, created: [] as string[] }
  const service = {
    list: async () => ({ entries: state.entries, injectionEnabled: true, unreadable: 0 }),
    create: async ({ text }: { text: string }) => {
      state.created.push(text)
      return note('new', text)
    },
    update: async (input: { entryId: string; expectedRevision: number; text: string }) => {
      const current = state.entries.find((entry) => entry.id === input.entryId)!
      if (current.revision !== input.expectedRevision) throw new Error('memory_stale_revision')
      const next = { ...current, text: input.text, revision: current.revision + 1 }
      state.entries = state.entries.map((entry) => (entry.id === next.id ? next : entry))
      return next
    },
  } as unknown as WorkspaceMemoryService
  return { state, service }
}

async function mount(service: WorkspaceMemoryService) {
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <MemoryPane service={service} workspaceId="studio" />, host)
  await until(() => host.querySelector('[name="memory-note"]') !== null, 'the notes')
  return host
}

const buttons = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
    (item) =>
      item.getAttribute('aria-label')?.startsWith(`${name}:`) || item.textContent?.trim() === name
  )
const editors = () => [
  ...document.querySelectorAll<HTMLTextAreaElement>('[name="memory-note-edit"]'),
]
const type = async (field: HTMLTextAreaElement, value: string) => {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
}
/** The window is looked at again: the poll reads at once. */
const look = async () => {
  document.dispatchEvent(new Event('visibilitychange'))
  await promisesSettled()
}

test('editing a second note keeps what is typed in the first', async () => {
  const { service } = store([note('a', 'first'), note('b', 'second')])
  await mount(service)
  buttons('Edit note')[0]!.click()
  await until(() => editors().length === 1, 'the first editor')
  const first = editors()[0]!
  await until(() => document.activeElement === first, 'the cursor in the note')
  await type(first, 'typed words')
  buttons('Edit note')[0]!.click()
  await until(() => editors().some((field) => field !== first), 'the second editor')
  expect(editors()).toContain(first)
  expect(first.value).toBe('typed words')
})

test('a note over the limit is refused with its reason, not cut short', async () => {
  const { service, state } = store([])
  const host = await mount(service)
  const field = host.querySelector<HTMLTextAreaElement>('[name="memory-note"]')!
  expect(field.hasAttribute('maxlength')).toBe(false)
  await type(field, 'x'.repeat(2_001))
  buttons('Add note')[0]!.click()
  await promisesSettled()
  expect(host.textContent).toContain('Notes are at most 2000 characters.')
  expect(state.created).toEqual([])
  await type(field, 'x'.repeat(2_000))
  buttons('Add note')[0]!.click()
  await until(() => state.created.length === 1, 'the save')
})

test('a proposal made while Memory is open appears, and an open edit keeps its place', async () => {
  const { service, state } = store([note('a', 'first')])
  const host = await mount(service)
  buttons('Edit note')[0]!.click()
  await until(() => editors().length === 1, 'the editor')
  const field = editors()[0]!
  await type(field, 'half typed')
  state.entries = [
    note('a', 'changed elsewhere', { revision: 2 }),
    note('p', 'Use bun here', { status: 'pending', source: 'agent' }),
  ]
  await look()
  await until(() => host.textContent!.includes('Use bun here'), 'the proposal')
  expect(editors()[0]).toBe(field)
  expect(field.value).toBe('half typed')

  // The other window's change is not replaced unseen: the first save says so, the second goes on.
  state.entries = [note('a', 'changed again', { revision: 3 })]
  buttons('Save')[0]!.click()
  await until(() => recordedTitles().length > 0, 'the refusal')
  expect(recordedTitles()).toEqual(['That note changed. List refreshed.'])
  expect(state.entries[0]!.text).toBe('changed again')
  await until(() => buttons('Save')[0]?.disabled === false, 'the refreshed list')
  buttons('Save')[0]!.click()
  await until(() => state.entries[0]!.text === 'half typed', 'the second save')
})
