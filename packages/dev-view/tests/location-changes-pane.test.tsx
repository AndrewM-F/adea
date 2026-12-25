// Source control of an approved folder on an SSH machine: what a click on each kind of change shows.
// The DOM is registered before Solid loads because its browser build decides what it is on import.
import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()
const { render } = await import('@solidjs/web')
const { toast } = await import('@adea-ai/ui/components/ui/toast')
const { LocationChangesPane, LocationFilesPane } = await import('../src/locations/folder-panel')
const { promisesSettled, until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const entries = [
  { index: '?', worktree: '?', path: 'new.ts' },
  { index: '?', worktree: '?', path: 'fresh/' },
  { index: 'M', worktree: 'M', path: 'both.ts' },
]

/** A machine that answers as git does: no diff at all for a file it does not track. */
const answer = (command: DevCommand): unknown => {
  const body = command.body as Record<string, unknown>
  switch (command.operation) {
    case 'dev.machine.gitStatus':
      return { branch: 'main', entries }
    case 'dev.machine.gitDiff':
      if (body.file !== 'both.ts') return { diff: '', truncated: false }
      return { diff: body.staged === true ? '+staged' : '+later', truncated: false }
    case 'dev.machine.fileRead':
      return { text: `text of ${String(body.path)}`, lines: 1 }
    default:
      return { items: [] }
  }
}

test('a new file shows its text, and a file staged and changed since shows both diffs', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const runtime = { execute: async (command: DevCommand) => ({ ok: true, value: answer(command) }) }
  const dispose = render(
    () => <LocationChangesPane runtime={runtime as never} scope={scope} rootId="r" label="app" />,
    container
  )
  const row = (path: string) =>
    [...container.querySelectorAll('button')].find((button) => button.textContent?.endsWith(path))
  const shown = () => container.querySelector('pre')
  try {
    await until(() => row('new.ts') !== undefined, 'the changes')
    row('new.ts')!.click()
    await until(() => shown()?.getAttribute('aria-label')?.startsWith('new.ts') === true, 'new.ts')
    expect(shown()!.textContent).toBe('text of new.ts')
    row('both.ts')!.click()
    await until(
      () => shown()?.getAttribute('aria-label')?.startsWith('both.ts') === true,
      'both.ts'
    )
    expect(shown()!.textContent).toBe('+staged\n+later')
    row('fresh/')!.click()
    await until(() => shown()?.getAttribute('aria-label')?.startsWith('fresh/') === true, 'fresh/')
    expect(container.textContent).toContain('New folder. Open it in Files.')
  } finally {
    dispose()
    container.remove()
  }
})

test('changes that cannot be read are said in Source control, and not in Files', async () => {
  const said: unknown[] = []
  const spy = spyOn(toast, 'error').mockImplementation((title) => said.push(title))
  const refused = 'The repository is outside the folder you approved.'
  const execute = async (command: DevCommand) =>
    command.operation === 'dev.machine.gitStatus'
      ? { ok: false, error: { code: 'gitdir_unproven', message: refused, retryable: false } }
      : { ok: true, value: answer(command) }
  const show = async (Pane: typeof LocationChangesPane) => {
    const container = document.createElement('div')
    document.body.append(container)
    const dispose = render(
      () => <Pane runtime={{ execute } as never} scope={scope} rootId="r" label="app" />,
      container
    )
    await promisesSettled()
    dispose()
    container.remove()
  }
  try {
    await show(LocationFilesPane)
    expect(said).toEqual([])
    await show(LocationChangesPane)
    expect(said).toEqual([refused])
  } finally {
    spy.mockRestore()
  }
})
