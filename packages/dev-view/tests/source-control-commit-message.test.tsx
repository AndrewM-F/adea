// The commit message and an input method: the Enter that picks a candidate is the method's, never
// a commit. The DOM is registered before the components load because Solid's browser build decides
// what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const rootIdentity = { mtimeNs: '1', size: '1' }
const ok = (value: unknown) => ({ ok: true, value })

test('the Enter that ends an input method does not commit a half-written message', async () => {
  const commits: unknown[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }),
    execute: async (command: { operation: string; body: Record<string, unknown> }) => {
      if (command.operation === 'dev.worktree.list')
        return ok({
          items: [
            {
              id: 'wt-a',
              generation: 1,
              lifecycle: 'ready',
              archived: false,
              rootIdentity,
            },
          ],
        })
      if (command.operation === 'dev.git.status')
        return ok({
          worktreeId: 'wt-a',
          headRef: 'feat',
          headSha: 'a'.repeat(40),
          indexSha: 'b'.repeat(40),
          entries: [
            {
              path: { worktreeId: 'wt-a', rootIdentity, relativePath: 'a.ts' },
              staged: 'M',
              unstaged: '.',
              untracked: false,
            },
          ],
        })
      if (command.operation === 'dev.git.history') return ok({ items: [] })
      if (command.operation === 'dev.git.commit') commits.push(command.body)
      return { ok: false, error: { code: 'unsupported', message: command.operation } }
    },
  } as unknown as DevRuntimeService
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <SourceControlPane runtime={runtime} worktreeId="wt-a" />, host)
  const field = () => host.querySelector<HTMLInputElement>('input[aria-label="Commit message"]')
  await until(() => host.querySelector('[data-sc-row]') !== null, 'the staged file')
  field()!.value = 'にほん'
  field()!.dispatchEvent(new Event('input', { bubbles: true }))
  await promisesSettled()
  const enter = (init: KeyboardEventInit) =>
    field()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
    )
  enter({ isComposing: true })
  // WebKit ends the composition first, so only the key code says whose Enter it is.
  enter({ keyCode: 229 })
  await promisesSettled()
  expect(commits).toEqual([])

  enter({ keyCode: 13 })
  await until(() => commits.length > 0, 'the commit')
  expect(commits).toHaveLength(1)

  dispose()
  host.remove()
})
