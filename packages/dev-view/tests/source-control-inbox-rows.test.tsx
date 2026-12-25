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
const { emptyInboxFilter } = await import('../src/source-control-app/model/inbox')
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

/** The list's scope and filter as the app's state keeps them. */
function inboxViews() {
  const [views, setViews] = createSignal<ReadonlyMap<string, object>>(new Map())
  const inboxView = (repoId: string) =>
    views().get(repoId) ?? { scope: 'inbox', filter: emptyInboxFilter, historyPages: 1 }
  return {
    inboxView,
    setInboxView: (repoId: string, change: object) =>
      setViews(new Map(views()).set(repoId, { ...inboxView(repoId), ...change })),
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
    ...inboxViews(),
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

/** The menu item for one person in the open filter menu. */
const person = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (item) => item.textContent?.trim() === 'kim'
  )

test('the merged and closed lists filter by their own people and show their own state', async () => {
  const closed = { ...pr(3), state: 'closed', draft: true, author: { login: 'kim', kind: 'user' } }
  const state = {
    pulls: () => new Map([['repo-1', { items: [] }]]),
    repoMeta: () => new Map(),
    openPulls: () => [],
    viewerFor: () => 'sam',
    tick: () => Date.parse(NOW),
    link: (value: unknown) => value,
    client: { summaries: async () => ({ items: [closed] }) },
    loadRepo: async () => {},
    ...inboxViews(),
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
  const control = (name: string) =>
    [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)
  // Nothing is open, so there is nobody to filter by.
  expect(control('Author')?.disabled).toBe(true)
  control('Closed')!.click()
  await until(() => host.querySelectorAll('[data-pr]').length === 1, 'the closed row')
  expect(control('Author')?.disabled).toBe(false)
  // A filter whose list no longer holds anybody can still be taken off.
  control('Author')!.click()
  await until(() => person() !== undefined, 'the author menu')
  person()!.click()
  await until(() => control('Author: kim') !== undefined, 'the author filter')
  control('Inbox')!.click()
  await until(() => host.querySelectorAll('[data-pr]').length === 0, 'the empty inbox')
  expect(control('Author: kim')?.disabled).toBe(false)
  control('Closed')!.click()
  await until(() => host.querySelectorAll('[data-pr]').length === 1, 'the closed row again')
  // A draft closed without merging is closed, not still being worked on.
  expect(host.querySelector('[data-pr] svg')?.getAttribute('aria-label')).toBe('Closed')

  dispose()
  host.remove()
})

const menuRows = () => document.querySelectorAll('[role="menuitemradio"]')

test('a long label filter has a search field', async () => {
  const open = [{ ...pr(1), labels: Array.from({ length: 12 }, (_, i) => `label ${i}`) }]
  const state = {
    pulls: () => new Map([['repo-1', { items: open }]]),
    repoMeta: () => new Map(),
    openPulls: () => open,
    viewerFor: () => 'sam',
    tick: () => Date.parse(NOW),
    link: (value: unknown) => value,
    client: {},
    loadRepo: async () => {},
    ...inboxViews(),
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
  const label = () =>
    [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Label')
  await until(() => label() !== undefined, 'the Label filter')
  label()!.click()
  await until(() => menuRows().length === 13, 'every label and Any label')
  const field = document.querySelector<HTMLInputElement>('[data-slot="menu-search"] input')!
  field.value = 'LABEL 11'
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await until(() => menuRows().length === 1, 'the match')
  expect(menuRows()[0]!.textContent).toContain('label 11')
  dispose()
  host.remove()
})

const closed = (number: number) => ({ ...pr(number), state: 'closed' })

test('going back from a closed request keeps the list, and older ones can be shown', async () => {
  const state = {
    pulls: () => new Map([['repo-1', { items: [] }]]),
    repoMeta: () => new Map(),
    openPulls: () => [],
    viewerFor: () => 'sam',
    tick: () => Date.parse(NOW),
    link: (value: unknown) => value,
    client: {
      summaries: async (_repo: string, _state: string, cursor?: string) =>
        cursor ? { items: [closed(3)] } : { items: [closed(4)], nextCursor: 'older' },
    },
    loadRepo: async () => {},
    ...inboxViews(),
  }
  const host = document.createElement('div')
  document.body.append(host)
  const open = () =>
    render(
      () => (
        <ProjectInbox
          project={{ key: 'repo-1', repoId: 'repo-1', owner: 'acme', name: 'widgets' } as never}
          state={state as never}
          actions={{} as never}
        />
      ),
      host
    )
  const older = () =>
    [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.trim().startsWith('Show older')
    )
  const rows = () =>
    [...host.querySelectorAll('[data-pr]')].map((row) => row.getAttribute('data-pr'))
  state.setInboxView('repo-1', { scope: 'closed' })
  let dispose = open()
  await until(() => rows().length === 1 && older() !== undefined, 'the first page')
  older()!.click()
  await until(() => rows().length === 2, 'the older page')
  expect(older()).toBeUndefined()

  // Opening one takes the list off the screen; going back draws it anew.
  dispose()
  dispose = open()
  await until(() => rows().length === 2, 'the same list')
  expect(rows()).toEqual(['4', '3'])
  dispose()
  host.remove()
})
