// Keyboard focus in the file tree across the row changes that remove the focused control: a rename
// field, a name row, an armed delete's buttons, and the deleted row itself. Losing it sends a
// keyboard or screen-reader user back to the top of the page. Git state is also said in words, not
// only in the name's colour. The DOM is registered before the components load because Solid's
// browser build decides what it is when imported.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { FilesPane } = await import('../src/files/files-pane')
const { promisesSettled, until } = await import('./until')

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const rootIdentity = { mtimeNs: '1', size: '1' }
type Entry = { name: string; kind: 'file' | 'directory' }
type Command = { operation: string; body: Record<string, unknown> }

const nameOf = (body: Record<string, unknown>, key: string) =>
  (body[key] as { relativePath: string }).relativePath

const ok = (value: unknown) => ({ ok: true, value })

/** A worktree whose root listing changes as the host's would. */
function fakeRuntime(names: readonly string[]) {
  let root: Entry[] = names.map((name) => ({ name, kind: 'file' }))
  return {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    execute: async ({ operation, body }: Command) => {
      switch (operation) {
        case 'dev.worktree.list':
          return ok({
            items: [
              {
                id: 'wt',
                generation: 1,
                lifecycle: 'ready',
                archived: false,
                rootIdentity,
                headRef: 'refs/heads/main',
              },
            ],
          })
        case 'dev.files.list':
          return ok({
            items: (nameOf(body, 'path') === '.' ? root : []).map((entry) => ({
              path: { worktreeId: 'wt', rootIdentity, relativePath: entry.name },
              identity: { mtimeNs: '1', size: '1' },
              kind: entry.kind,
              size: '1',
              observedAt: '2026-11-12T00:00:00.000Z',
            })),
          })
        case 'dev.files.create':
          root = [...root, { name: nameOf(body, 'path'), kind: body.kind as Entry['kind'] }]
          return ok({})
        case 'dev.files.rename':
          root = root.map((entry) =>
            entry.name === nameOf(body, 'from') ? { ...entry, name: nameOf(body, 'to') } : entry
          )
          return ok({})
        case 'dev.files.delete':
          root = root.filter((entry) => entry.name !== nameOf(body, 'path'))
          return ok({})
        case 'dev.git.status':
          return ok({
            worktreeId: 'wt',
            headRef: 'refs/heads/main',
            indexSha: 'b'.repeat(40),
            entries: [
              {
                path: { worktreeId: 'wt', rootIdentity, relativePath: 'b.txt' },
                staged: '.',
                unstaged: 'M',
                untracked: false,
              },
            ],
          })
        default:
          return { ok: false, error: { code: 'unsupported', message: operation } }
      }
    },
  } as unknown as DevRuntimeService
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function mount(names: readonly string[] = ['a.txt', 'b.txt', 'c.txt']) {
  const host = document.createElement('div')
  document.body.append(host)
  const runtime = fakeRuntime(names)
  disposers.push(render(() => <FilesPane runtime={runtime} worktreeId="wt" />, host))
  const row = (name: string) => host.querySelector<HTMLElement>(`[data-tree-id="${name}"]`)
  if (names.length > 0) await until(() => row(names.at(-1)!) !== null, 'the listed files')
  return { host, row }
}

/** Presses a key where focus is, once the pane has taken in what came before, as real keys do. */
async function press(key: string) {
  await promisesSettled()
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  )
}
const focusedLabel = () => document.activeElement?.getAttribute('aria-label')
const focusedRow = () => document.activeElement?.getAttribute('data-tree-id')

function type(text: string) {
  const field = document.activeElement as HTMLInputElement
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

test('F2 opens the rename field focused; Enter and Escape return to the file', async () => {
  const { row } = await mount()
  row('b.txt')!.focus()
  await press('F2')
  await until(() => focusedLabel() === 'Rename b.txt', 'focus in the rename field')
  await press('Escape')
  await until(() => focusedRow() === 'b.txt', 'focus back on the file')

  await press('F2')
  await until(() => focusedLabel() === 'Rename b.txt', 'focus in the rename field again')
  type('z.txt')
  await press('Enter')
  await until(() => focusedRow() === 'z.txt', 'focus on the renamed file')
})

test('Delete arms onto its Confirm button, Escape disarms, and a delete moves to the next file', async () => {
  const { row } = await mount()
  row('b.txt')!.focus()
  await press('Delete')
  await until(() => focusedLabel() === 'Confirm delete b.txt', 'focus on Confirm')
  await press('Escape')
  await until(() => focusedRow() === 'b.txt', 'focus back on the file')

  await press('Delete')
  await until(() => focusedLabel() === 'Confirm delete b.txt', 'focus on Confirm again')
  ;(document.activeElement as HTMLElement).click()
  await until(() => row('b.txt') === null, 'the file to go')
  await until(() => focusedRow() === 'c.txt', 'focus on the next file')
})

test('the new-entry row hands focus to the new entry, or back to its button on Escape', async () => {
  const { host } = await mount()
  const newFolder = host.querySelector<HTMLElement>('[aria-label="New folder"]')!
  newFolder.focus()
  newFolder.click()
  await until(() => document.activeElement?.tagName === 'INPUT', 'focus in the name field')
  await press('Escape')
  await until(() => document.activeElement === newFolder, 'focus back on New folder')

  newFolder.click()
  await until(() => document.activeElement?.tagName === 'INPUT', 'focus in the name field again')
  type('docs')
  await press('Enter')
  await until(() => focusedRow() === 'docs', 'focus on the new folder')
})

test("a changed file's row says so in its name", async () => {
  const { row } = await mount()
  await until(() => row('b.txt')!.textContent!.includes('b.txt, modified'), 'the git state')
  expect(row('a.txt')!.textContent).not.toContain('modified')
})

test('an empty folder says so until something is made in it', async () => {
  const { host } = await mount([])
  const empty = () => host.textContent!.includes('This folder is empty.')
  await until(empty, 'the empty note')
  host.querySelector<HTMLElement>('[aria-label="New file"]')!.click()
  await until(() => document.activeElement?.tagName === 'INPUT', 'focus in the name field')
  expect(empty()).toBe(false)
})
