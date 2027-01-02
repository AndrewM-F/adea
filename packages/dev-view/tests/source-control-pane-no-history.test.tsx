// A machine or sandbox may answer the history read without a commit list. The pane then shows its
// changes and no commits, rather than failing as a whole.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevRuntimeService } from '../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { SourceControlPane } = await import('../src/source-control/source-control-pane')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const worktreeId = 'worktree-1'
const rootIdentity = { mtimeNs: '1', size: '1' }

test('a history answer without a commit list leaves the changes in place', async () => {
  const asked: string[] = []
  const answers: Readonly<Record<string, unknown>> = {
    'dev.worktree.list': {
      items: [{ id: worktreeId, generation: 1, lifecycle: 'ready', rootIdentity }],
    },
    'dev.git.status': {
      worktreeId,
      headRef: 'feat',
      headSha: 'a'.repeat(40),
      indexSha: 'b'.repeat(64),
      entries: [
        {
          path: { worktreeId, rootIdentity, relativePath: 'changed.txt' },
          staged: '.',
          unstaged: 'M',
          untracked: false,
        },
      ],
    },
    'dev.git.history': {},
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    ready: Promise.resolve(),
    preferenceScope: () => scope,
    execute: async ({ operation }: { operation: string }) => {
      asked.push(operation)
      return { ok: true, value: answers[operation] ?? { items: [] } }
    },
  } as unknown as DevRuntimeService
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SourceControlPane runtime={runtime} worktreeId={worktreeId} sessionScoped />,
    host
  )
  try {
    await until(() => asked.includes('dev.git.history'), 'the history read')
    await until(() => host.textContent?.includes('changed.txt') ?? false, 'the changed file')
    await promisesSettled()
    expect(host.textContent).toContain('changed.txt')
    expect(host.querySelectorAll('.dev-sc__commit-row')).toHaveLength(0)
  } finally {
    dispose()
    host.remove()
  }
})
