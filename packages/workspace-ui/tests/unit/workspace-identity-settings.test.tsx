// Settings › Workspace › General › Identity: what a person types or picks is what gets saved.
import { afterAll, afterEach, expect, test } from 'bun:test'
import type { WorkspaceSummary, WorkspaceUpdate } from '@adea-ai/types'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { WorkspaceIdentitySettings } = await import('../../src/workspace-identity-settings')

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

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

type Save = WorkspaceUpdate & Readonly<{ expectedVersion: number }>

/** The section over a versioned store that answers each save only when the test lets it. */
function mount() {
  const [workspace, setWorkspace] = createSignal({
    id: 'one',
    name: 'Studio',
    accent: null,
    logo: { kind: 'box' },
    scene: 'home',
    sortOrder: 0,
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
  } as WorkspaceSummary)
  let stored = workspace()
  const saves: Save[] = []
  const waiting: ((refuse?: boolean) => void)[] = []
  const targets: string[] = []
  const onUpdate = (update: Save, workspaceId: string) => {
    saves.push(update)
    targets.push(workspaceId)
    return new Promise<void>((resolve, reject) => {
      waiting.push((refuse) => {
        if (refuse) return reject(new Error('Unavailable'))
        const { expectedVersion, ...changes } = update
        if (expectedVersion !== stored.version) {
          setWorkspace({ ...stored })
          reject(new Error('Workspace version conflict'))
          return
        }
        stored = { ...stored, ...changes, version: stored.version + 1 }
        setWorkspace(stored)
        resolve()
      })
    })
  }
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => <WorkspaceIdentitySettings workspace={workspace()} onUpdate={onUpdate} />,
    host
  )
  flush()
  const name = () => host.querySelector<HTMLInputElement>('input[aria-label="Workspace name"]')!
  return {
    host,
    name,
    saves,
    targets,
    stored: () => stored,
    refresh: (next: Partial<WorkspaceSummary>) => {
      stored = { ...stored, ...next }
      setWorkspace(stored)
      flush()
    },
    answer: async (refuse?: boolean) => {
      await settle()
      waiting.shift()?.(refuse)
      await settle()
    },
    type: (value: string) => {
      name().focus()
      name().value = value
      name().dispatchEvent(new Event('input', { bubbles: true }))
      flush()
    },
    pick: (label: string) => {
      ;[...host.querySelectorAll<HTMLElement>('button')]
        .find((button) => button.textContent?.trim() === label)!
        .click()
      flush()
    },
  }
}

test('a member who may not change the workspace sees its identity without fields to edit', () => {
  const view = mount()
  expect(view.name().disabled).toBe(false)
  view.refresh({ canEdit: false })
  expect(view.name().disabled).toBe(true)
  expect(view.name().value).toBe('Studio')
  expect(view.host.textContent).not.toContain('Changes save as you make them.')
})

test('Escape puts the saved name back and saves nothing', async () => {
  const view = mount()
  view.type('Half typed')
  view.name().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await settle()
  expect(view.name().value).toBe('Studio')
  expect(view.saves).toEqual([])
})

test('a refresh of the workspace keeps the name being typed', async () => {
  const view = mount()
  view.type('Half typed')
  view.refresh({ accent: 'violet' as never, version: 2 })
  expect(view.name().value).toBe('Half typed')
  view.name().blur()
  await settle()
  expect(view.saves).toEqual([{ name: 'Half typed', expectedVersion: 2 }])
})

test('a second change made while the first is saving is saved too', async () => {
  const view = mount()
  view.type('Atelier')
  view.name().blur()
  view.pick('Work')
  await view.answer()
  await view.answer()
  expect(view.stored()).toMatchObject({ name: 'Atelier', scene: 'work' })
  expect(view.host.querySelector('[role="status"]')!.textContent).toContain('Saved.')
})

test('typing on while an earlier name is saving keeps the newer text', async () => {
  const view = mount()
  view.type('Atelier')
  view.name().blur()
  view.type('Atelier North')
  await view.answer()
  expect(view.name().value).toBe('Atelier North')
  view.name().blur()
  await view.answer()
  expect(view.stored().name).toBe('Atelier North')
})

test('confirming a composed name with Enter does not save it yet', async () => {
  const view = mount()
  view.type('すたじお')
  view
    .name()
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
  await settle()
  expect(view.saves).toEqual([])
  expect(document.activeElement).toBe(view.name())
})

test('typing the old name back while the rename is saving restores it', async () => {
  const view = mount()
  view.type('Atelier')
  view.name().blur()
  view.type('Studio')
  view.name().blur()
  await view.answer()
  expect(view.name().value).toBe('Studio')
  await view.answer()
  expect(view.stored().name).toBe('Studio')
})

test('Escape during a save goes back to the name being saved', async () => {
  const view = mount()
  view.type('Atelier')
  view.name().blur()
  view.type('Oops')
  view.name().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await settle()
  expect(view.name().value).toBe('Atelier')
  await view.answer()
  expect(view.saves).toHaveLength(1)
  expect(view.stored().name).toBe('Atelier')
})

test('a change still waiting when another workspace is chosen saves to its own workspace', async () => {
  const view = mount()
  view.type('Atelier')
  view.name().blur()
  view.pick('Work')
  await settle()
  view.refresh({ id: 'two', name: 'Other' })
  await view.answer()
  await settle()
  expect(view.targets).toEqual(['one', 'one'])
})

test('a refused save says so in a toast, not in the section', async () => {
  const view = mount()
  view.type('Atelier')
  view.name().blur()
  await view.answer(true)
  expect(recordedTitles()).toEqual(['Could not save the workspace.'])
  expect(view.host.querySelector('[role="status"]')!.textContent).toBe('')
})

test('Enter saves the name once and leaves the keyboard in the field', async () => {
  const { name, saves } = mount()
  name().focus()
  name().value = 'Atelier'
  name().dispatchEvent(new InputEvent('input', { bubbles: true }))
  name().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await settle()
  expect(document.activeElement === name()).toBe(true)
  name().blur()
  await settle()
  expect(saves.map((save) => save.name)).toEqual(['Atelier'])
})
