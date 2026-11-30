// Inbox rows survive a re-grouping that changed nothing for them. The groups
// were rebuilt as new objects on every recompute (each sync of any repository,
// each filter keystroke), so every row was torn down and drawn again. The DOM
// is registered before the components load because Solid's browser build
// decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { ProjectInbox } = await import('../src/source-control-app/components/inbox')
const { promisesSettled, until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const NOW = '2026-11-13T00:00:00.000Z'

function pr(number: number) {
  return {
    id: `gh:acme/widgets#${number}`,
    repoId: 'repo-1',
    number,
    title: `Change ${number}`,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: 'open',
    draft: false,
    author: { login: 'dana', kind: 'user' },
    headRef: `dana/change-${number}`,
    headSha: `sha-${number}`,
    baseRef: 'main',
    crossRepository: false,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commitCount: 1,
    labels: [],
    assignees: [],
    requestedReviewers: [],
    reviews: [],
    mergeable: 'mergeable',
    mergeState: 'clean',
    checks: { state: 'success', passing: 1, failing: 0, running: 0, skipped: 0, total: 1 },
    mergeMethods: ['merge'],
    autoMergeAllowed: true,
    viewerCanUpdateBranch: true,
    linkedIssues: [],
    createdAt: NOW,
    updatedAt: NOW,
    observedAt: NOW,
    authorIsAgent: false,
  }
}

test('a sync of another repository keeps the inbox rows', async () => {
  const open = [pr(1), pr(2)]
  const [pulls, setPulls] = createSignal(new Map([['repo-1', { items: open }]]))
  const state = {
    pulls,
    repoMeta: () => new Map(),
    // Read through pulls, as the real state does: any repository's sync is a change.
    openPulls: (repoId: string) => pulls().get(repoId)?.items ?? [],
    viewerFor: () => 'sam',
    tick: () => Date.parse(NOW),
    link: (value: unknown) => value,
    client: {},
    loadRepo: async () => {},
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <ProjectInbox
        project={{ key: 'repo-1', repoId: 'repo-1', owner: 'acme', name: 'widgets' } as never}
        state={state as never}
        actions={{} as never}
      />
    ),
    host
  )
  await until(() => host.querySelectorAll('[data-pr]').length === 2, 'both inbox rows')
  const before = [...host.querySelectorAll('[data-pr]')]

  setPulls(new Map([...pulls(), ['repo-2', { items: [] }]]))
  // Rows drawn again would be replaced in the same update or in work it queued.
  await promisesSettled()

  const after = [...host.querySelectorAll('[data-pr]')]
  expect(after).toHaveLength(2)
  expect(after[0]).toBe(before[0])
  expect(after[1]).toBe(before[1])

  dispose()
  host.remove()
})
