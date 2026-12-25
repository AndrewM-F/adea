// Settings › Archived sessions over a fake runtime: groups by project, the search and project
// filter narrow the list, Unarchive and Delete call the runtime, and each Delete all asks first.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { DevCommand, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Toasts go to the shared recorder: a module mock is process-wide, so a mock of this file's own
// would take the toasts of every test file that runs after it.
const { clearRecordedToasts, recordedToasts } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { ArchivedSessionsSettings } = await import('../../src/archived-sessions-settings')
const { until } = await import('./until')

afterAll(() => GlobalRegistrator.unregister())

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const row = (id: string, projectId: string, displayName: string, archivedAt: string) => ({
  id,
  scope,
  projectId,
  worktreeId: `w-${id}`,
  displayName,
  archived: true,
  archivedAt,
  generation: 1,
})

function fakeRuntime(work: Readonly<Record<string, unknown>> = {}) {
  const rows = [
    row('s1', 'p-adea', 'Fix toasts', '2026-11-10T10:00:00Z'),
    row('s2', 'p-adea', 'Sidebar split', '2026-11-12T10:00:00Z'),
    row('s3', 'p-cloud', 'Relay pin', '2026-11-11T10:00:00Z'),
  ]
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => scope,
    capabilitySnapshot: async () => ({}),
    projection: async () => ({ projects: [{ id: 'p-cloud', localName: 'adea-cloud' }] }),
    execute: async (command: DevCommand) => {
      commands.push(command)
      const body = command.body as { runtimeSessionId?: string }
      const found = rows.find((entry) => entry.id === body.runtimeSessionId)
      switch (command.operation) {
        case 'dev.session.list':
          return { ok: true, value: { items: [...rows] } }
        case 'dev.session.get':
          // `includeWork`: a Sandbox session's unsaved guest work, for the delete confirmation.
          return {
            ok: true,
            value:
              (body as { includeWork?: boolean }).includeWork && found && work[found.id]
                ? { ...found, work: work[found.id] }
                : found,
          }
        case 'dev.session.unarchive':
          rows.splice(rows.indexOf(found!), 1)
          return {
            ok: true,
            value: {
              runtimeSessionId: found!.id,
              worktreeId: found!.worktreeId,
              generation: 1,
              state: 'restored',
              scope,
            },
          }
        case 'dev.session.delete':
          rows.splice(rows.indexOf(found!), 1)
          return { ok: true, value: { ...found, version: 2 } }
        case 'dev.worktree.list':
          return {
            ok: true,
            value: {
              items: [
                { id: 'w-s1', branchRef: 'refs/heads/fix/toasts' },
                { id: 'w-s3', headRef: 'relay-pin' },
              ],
            },
          }
        default:
          throw new Error(command.operation)
      }
    },
  }
  return { runtime, commands, rows }
}

/** The list has read the archived sessions: `count` rows are shown. */
const listed = (host: HTMLElement, count: number) =>
  until(() => sessionIds(host).length === count, `${count} archived sessions`)
const dialogAsks = (question: string) =>
  until(() => document.body.textContent?.includes(question) === true, `the question "${question}"`)
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  clearRecordedToasts()
})

function mount(runtime: unknown) {
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ArchivedSessionsSettings
          runtime={runtime as never}
          projectNames={new Map([['p-adea', 'adea']])}
        />
      ),
      host
    )
  )
  return host
}

const groupTitles = (host: HTMLElement) =>
  [...host.querySelectorAll('[data-archived-project] h2')].map((node) => node.textContent)
const sessionIds = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLElement>('[data-archived-session]')].map(
    (node) => node.dataset.archivedSession
  )
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.getAttribute('aria-label') === label || node.textContent?.trim() === label
  )

test('a keystroke keeps the sections and rows its search leaves unchanged', async () => {
  const { runtime } = fakeRuntime()
  const host = mount(runtime)
  await listed(host, 3)
  const adea = host.querySelector<HTMLElement>('[data-archived-project="p-adea"]')
  const cloud = host.querySelector<HTMLElement>('[data-archived-project="p-cloud"]')
  const relay = host.querySelector<HTMLElement>('[data-archived-session="s3"]')
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
  // "p" keeps "Relay pin" and "Sidebar split" and drops "Fix toasts": the cloud group is unchanged.
  search.value = 'p'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await listed(host, 2)
  expect(sessionIds(host)).toEqual(['s2', 's3'])
  expect(host.querySelector('[data-archived-project="p-adea"]')).toBe(adea)
  expect(host.querySelector('[data-archived-project="p-cloud"]')).toBe(cloud)
  expect(host.querySelector('[data-archived-session="s3"]')).toBe(relay)
})

test('groups by project, newest first, and the search narrows the list', async () => {
  const { runtime } = fakeRuntime()
  const host = mount(runtime)
  await listed(host, 3)
  expect(groupTitles(host)).toEqual(['adea', 'adea-cloud'])
  expect(sessionIds(host)).toEqual(['s2', 's1', 's3'])
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'relay'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await listed(host, 1)
  expect(sessionIds(host)).toEqual(['s3'])
  search.value = 'nothing like it'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => host.textContent?.includes('No matches.') === true, 'the empty search')
  expect(sessionIds(host)).toEqual([])
})

test('each row names its branch and how it ended, and the search finds a branch', async () => {
  const { runtime, rows } = fakeRuntime()
  ;(rows[0] as { lifecycle?: string }).lifecycle = 'failed'
  // A Sandbox session names its own branch; its worktree is the main checkout.
  ;(rows[1] as { branch?: string }).branch = 'sandbox/split'
  const host = mount(runtime)
  await listed(host, 3)
  const detail = (id: string) =>
    host
      .querySelector(`[data-archived-session="${id}"] [data-archived-session-detail]`)
      ?.textContent?.trim()
  expect(detail('s1')).toBe('fix/toastsFailed')
  expect(detail('s3')).toBe('relay-pin')
  expect(detail('s2')).toBe('sandbox/split')
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'fix/'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await listed(host, 1)
  expect(sessionIds(host)).toEqual(['s1'])
  search.value = 'sandbox/'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await until(() => sessionIds(host)[0] === 's2', 'the session on its own branch')
  expect(sessionIds(host)).toEqual(['s2'])
})

test('Unarchive restores a session and Delete asks before removing it', async () => {
  const { runtime, commands } = fakeRuntime()
  const host = mount(runtime)
  await listed(host, 3)
  const first = host.querySelector('[data-archived-session="s2"]')!
  button(first, 'Unarchive ' + first.querySelector('[title]')!.getAttribute('title'))!.click()
  await listed(host, 2)
  expect(commands.some((command) => command.operation === 'dev.session.unarchive')).toBe(true)
  expect(sessionIds(host)).toEqual(['s1', 's3'])

  button(host.querySelector('[data-archived-session="s1"]')!, 'Delete Fix toasts')!.click()
  await dialogAsks('Delete Fix toasts?')
  await dialogAsks("This can't be undone.")
  expect(commands.some((command) => command.operation === 'dev.session.delete')).toBe(false)
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await listed(host, 1)
  expect(commands.filter((command) => command.operation === 'dev.session.delete')).toHaveLength(1)
  expect(sessionIds(host)).toEqual(['s3'])
})

// #336 Q18 (omarchy): deleting an archived Sandbox session said only "This can't be undone", and
// an untracked guest file was lost. The guest's work is read first and named in the question.
test("Delete names a sandbox's unsaved work before it can be confirmed", async () => {
  const { runtime, commands } = fakeRuntime({
    s1: { state: 'read', uncommitted: 2, untracked: 1, commits: 0 },
  })
  const host = mount(runtime)
  await listed(host, 3)
  button(host.querySelector('[data-archived-session="s1"]')!, 'Delete Fix toasts')!.click()
  await dialogAsks(
    'Removes 2 uncommitted files and 1 untracked file from the sandbox. ADEA saves them to its handoff folder first.'
  )
  const read = commands.find((command) => command.operation === 'dev.session.get')
  expect(read?.body).toEqual({ runtimeSessionId: 's1', includeWork: true })
  expect(commands.some((command) => command.operation === 'dev.session.delete')).toBe(false)
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await listed(host, 2)
  expect(commands.filter((command) => command.operation === 'dev.session.delete')).toHaveLength(1)
})

// #336 Q18/Q32 recheck: the question and the outcome name the folder the work was saved to.
test("Delete names a worktree's handoff folder, and says where the work went", async () => {
  const savedTo = '/data/dev-runtime/worktrees/handoff/w-s1'
  const { runtime } = fakeRuntime({
    s1: {
      state: 'read',
      uncommitted: 1,
      untracked: 1,
      commits: 0,
      environment: 'worktree',
      savedTo,
    },
  })
  const host = mount(runtime)
  await listed(host, 3)
  button(host.querySelector('[data-archived-session="s1"]')!, 'Delete Fix toasts')!.click()
  await dialogAsks(
    `Removes 1 uncommitted file and 1 untracked file from the worktree. ADEA saves them to ${savedTo} first. The branch and its commits stay.`
  )
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await listed(host, 2)
  await until(
    () => recordedToasts.some((entry) => entry.description === `Work saved to ${savedTo}`),
    'the saved folder'
  )
  expect(
    recordedToasts.find((entry) => entry.description === `Work saved to ${savedTo}`)?.title
  ).toBe('Deleted Fix toasts')
})

test('Delete all with a search on deletes only the sessions it shows', async () => {
  const { runtime, rows } = fakeRuntime()
  const host = mount(runtime)
  await listed(host, 3)
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
  search.value = 'sidebar'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await listed(host, 1)
  const [all] = [...host.querySelectorAll('button')].filter(
    (item) => item.textContent?.trim() === 'Delete all'
  )
  all!.click()
  await dialogAsks('Delete 1 archived session?')
  const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!
  await until(() => !button(dialog, 'Delete')!.disabled, 'Delete enabled')
  button(dialog, 'Delete')!.click()
  await until(() => rows.length === 2, 'the delete')
  search.value = ''
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await listed(host, 2)
  expect(rows.map((entry) => entry.id)).toEqual(['s1', 's3'])
})

test('a project Delete all removes only that group; the top Delete all clears the rest', async () => {
  const { runtime, rows } = fakeRuntime()
  const host = mount(runtime)
  await listed(host, 3)
  const adea = host.querySelector('[data-archived-project="p-adea"]')!
  button(adea, 'Delete all')!.click()
  await dialogAsks('Delete 2 archived sessions in adea?')
  await dialogAsks("This can't be undone.")
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await listed(host, 1)
  expect(groupTitles(host)).toEqual(['adea-cloud'])

  const top = host.querySelector('[data-slot="settings-section"]')!
  button(top, 'Delete all')!.click()
  await dialogAsks('Delete 1 archived session?')
  await dialogAsks("This can't be undone.")
  button(document.querySelector('[role="alertdialog"]')!, 'Delete')!.click()
  await until(() => host.textContent?.includes('No archived sessions.') === true, 'the empty list')
  expect(rows).toEqual([])
  expect(host.textContent).toContain('No archived sessions.')
})

test('a session that was never renamed reads as the sidebar names it', async () => {
  const { runtime, rows } = fakeRuntime()
  ;(rows[2] as { displayName?: string }).displayName = undefined
  const host = document.createElement('div')
  document.body.append(host)
  disposers.push(
    render(
      () => (
        <ArchivedSessionsSettings runtime={runtime as never} sessionTitle={(id) => `Named ${id}`} />
      ),
      host
    )
  )
  await listed(host, 3)
  expect(host.querySelector('[data-archived-session="s3"]')?.textContent).toContain('Named s3')
})

test('the web, with no runtime, says where archived sessions live', async () => {
  const host = mount(undefined)
  expect(host.textContent).toContain('Archived sessions live in ADEA Desktop.')
})

test('row actions say which session, and focus moves to the next session as one leaves', async () => {
  const { runtime } = fakeRuntime()
  const host = mount(runtime)
  await listed(host, 3)
  const names = [...host.querySelectorAll('[data-archived-session] button')].map((node) =>
    node.getAttribute('aria-label')
  )
  expect(new Set(names).size).toBe(6)
  expect(button(host, 'Delete all in adea')).toBeDefined()
  const first = host.querySelector<HTMLElement>('[data-archived-session]')!
  const second = host.querySelectorAll<HTMLElement>('[data-archived-session]')[1]!
  const unarchive = first.querySelector<HTMLButtonElement>('button')!
  unarchive.focus()
  unarchive.click()
  await listed(host, 2)
  expect(document.activeElement === second.querySelector('button')).toBe(true)
})
