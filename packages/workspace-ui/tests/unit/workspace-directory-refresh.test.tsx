// The workspace directory keys its rows by workspace id: a refresh that returns fresh
// workspace objects keeps rows, focus and buttons, updates only changed rows in place, and
// still hands the latest workspace object to Open and Customize.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { WorkspaceSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { WorkspaceSettingsPanel } = await import('../../src/workspace-settings')
const { promisesSettled } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const ACCENTS = ['violet', 'blue', 'green', 'amber', 'cyan', 'pink', null] as const

function workspace(index: number, overrides: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return {
    id: `ws-${index}`,
    name: `Workspace ${String(index).padStart(3, '0')}`,
    accent: ACCENTS[index % ACCENTS.length]!,
    logo:
      index % 3 === 0
        ? { kind: 'monogram' }
        : index % 3 === 1
          ? { kind: 'icon', value: `icon-${index % 11}` }
          : { kind: 'box' },
    scene: 'home',
    sortOrder: index,
    updatedAt: `2026-12-${String(1 + (index % 28)).padStart(2, '0')}T00:00:00.000Z`,
    version: 1,
    isPersonal: index === 0,
    canDelete: index !== 0,
    canArchive: index !== 0,
    canEdit: index % 5 !== 0,
    ...overrides,
  }
}

const makeWorkspaces = (count = 240) =>
  Array.from({ length: count }, (_, index) => workspace(index))
// A server refresh projects every workspace to a fresh object, including its nested logo.
const refreshed = (
  list: readonly WorkspaceSummary[],
  change?: (item: WorkspaceSummary, index: number) => Partial<WorkspaceSummary>
): WorkspaceSummary[] =>
  list.map((item, index) => {
    const logo = { ...item.logo }
    const changes = change?.(item, index)
    return changes ? { ...item, ...changes, logo: changes.logo ?? logo } : { ...item, logo }
  })

function mountDirectory(initial = makeWorkspaces()) {
  const [workspaces, setWorkspaces] = createSignal<readonly WorkspaceSummary[]>(initial)
  const [current, setCurrent] = createSignal(initial[0]!)
  const switched: WorkspaceSummary[] = []
  const sections: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <WorkspaceSettingsPanel
        section="workspaces"
        accountAuthenticated
        accountLabel="Ada"
        agents={[]}
        busy={false}
        onClose={() => {}}
        onSelectSection={(next) => sections.push(next)}
        onOpenAgents={() => {}}
        onSignIn={() => {}}
        onSignOut={() => {}}
        onSwitchWorkspace={(next) => {
          switched.push(next)
          return true
        }}
        workspace={current()}
        workspaces={workspaces()}
      />
    ),
    host
  )
  flush()
  return { host, workspaces, setWorkspaces, current, setCurrent, switched, sections }
}

const directoryRows = (host: ParentNode) => [
  ...host.querySelectorAll<HTMLLIElement>('li[data-workspace-id]'),
]
const rowFor = (host: ParentNode, id: string) =>
  host.querySelector<HTMLLIElement>(`li[data-workspace-id="${id}"]`)!
const rowDescription = (row: HTMLLIElement) => row.querySelector('p')?.textContent ?? ''
const button = (row: ParentNode, name: string) =>
  [...row.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name
  )

test('an unchanged workspaces refresh keeps every row and focus, with bounded reads and no formatting', () => {
  const initial = makeWorkspaces()
  const { host, setWorkspaces } = mountDirectory(initial)
  const rows = directoryRows(host)
  expect(rows).toHaveLength(initial.length)
  const focused = button(rowFor(host, 'ws-17'), 'Open Workspace 017')!
  focused.focus()
  expect(document.activeElement).toBe(focused)

  const reads = { count: 0 }
  const keys = new Set([
    'id',
    'name',
    'accent',
    'logo',
    'scene',
    'sortOrder',
    'updatedAt',
    'version',
    'isPersonal',
    'canDelete',
    'canArchive',
    'canEdit',
    'deletionPending',
    'tasksReadOnly',
  ])
  const next = refreshed(initial).map(
    (item) =>
      new Proxy(item, {
        get(target, key, receiver) {
          if (typeof key === 'string' && keys.has(key)) reads.count += 1
          return Reflect.get(target, key, receiver)
        },
      })
  )
  const list = host.querySelector('ul')!
  const mutations = new MutationObserver(() => {})
  mutations.observe(list, { childList: true, characterData: true, subtree: true })
  const filterSpy = spyOn(Array.prototype, 'filter')
  const joinSpy = spyOn(Array.prototype, 'join')
  try {
    setWorkspaces(next)
    flush()
  } finally {
    filterSpy.mockRestore()
    joinSpy.mockRestore()
  }
  const records = mutations.takeRecords()
  mutations.disconnect()

  expect(records).toHaveLength(0)
  expect(directoryRows(host)).toEqual(rows)
  for (const row of rows) expect(row.isConnected).toBe(true)
  expect(directoryRows(host).every((row, index) => row === rows[index])).toBe(true)
  expect(document.activeElement).toBe(focused)
  // One key read and one field comparison per workspace; rows never re-render.
  expect(reads.count).toBeLessThanOrEqual(initial.length * 15)
  expect(filterSpy).not.toHaveBeenCalled()
  expect(joinSpy).not.toHaveBeenCalled()
})

test('a changed workspace updates its row in place and actions receive the refreshed workspace', async () => {
  const initial = makeWorkspaces(120)
  const { host, setWorkspaces, switched, sections } = mountDirectory(initial)
  const rows = directoryRows(host)
  const changedRow = rowFor(host, 'ws-7')
  const untouchedRow = rowFor(host, 'ws-8')
  const changedOpen = button(changedRow, 'Open Workspace 007')!

  const next = refreshed(initial, (item, index) =>
    index === 7
      ? {
          name: 'Renamed Workspace',
          accent: 'pink',
          logo: { kind: 'emoji', value: '🛠️' },
          isPersonal: true,
          version: item.version + 1,
          updatedAt: '2026-12-30T00:00:00.000Z',
        }
      : {}
  )
  setWorkspaces(next)
  flush()

  expect(directoryRows(host)).toEqual(rows)
  for (const row of rows) expect(row.isConnected).toBe(true)
  expect(changedRow.textContent).toContain('Renamed Workspace')
  expect(changedRow.textContent).not.toContain('Workspace 007')
  expect(rowDescription(changedRow)).toBe('Home')
  expect(changedRow.querySelector('button[aria-label="Open Renamed Workspace"]')).toBe(changedOpen)
  expect(changedRow.querySelector('button[aria-label="Customize Renamed Workspace"]')).toBeTruthy()
  expect(untouchedRow.textContent).toContain('Workspace 008')
  expect(untouchedRow.textContent).not.toContain('Renamed Workspace')
  expect(rowDescription(untouchedRow)).toBe('')

  changedOpen.click()
  expect(switched).toHaveLength(1)
  expect(switched[0]).toBe(next[7])
  expect(switched[0]!.version).toBe(2)

  const customize = button(changedRow, 'Customize Renamed Workspace')!
  customize.click()
  await promisesSettled()
  expect(switched[1]).toBe(next[7])
  expect(sections).toEqual(['workspace-general'])

  // Even a refresh that changes only unrendered metadata hands the fresh object to actions.
  const metadataOnly = refreshed(next, (item, index) =>
    index === 7 ? { version: 5, updatedAt: '2026-12-31T00:00:00.000Z' } : {}
  )
  setWorkspaces(metadataOnly)
  flush()
  expect(directoryRows(host)).toEqual(rows)
  button(changedRow, 'Open Renamed Workspace')!.click()
  expect(switched[2]).toBe(metadataOnly[7])
  expect(switched[2]!.version).toBe(5)
})

test('switching the current workspace updates descriptions and Open actions without replacing rows', () => {
  const initial = makeWorkspaces(120)
  const { host, setCurrent, setWorkspaces } = mountDirectory(initial)
  const rows = directoryRows(host)
  const personalRow = rowFor(host, 'ws-0')
  // Add a non-current personal workspace to cover both bits of the description.
  const withPersonal = refreshed([...initial, workspace(120, { isPersonal: true })])
  setWorkspaces(withPersonal)
  flush()
  const otherPersonal = rowFor(host, 'ws-120')
  const rowsAfterAdd = directoryRows(host)
  expect(rowsAfterAdd).toHaveLength(initial.length + 1)
  expect(rowsAfterAdd.slice(0, initial.length)).toEqual(rows)
  expect(rowDescription(personalRow)).toBe('Current workspace · Home')
  expect(rowDescription(rowFor(host, 'ws-1'))).toBe('')
  expect(rowDescription(otherPersonal)).toBe('Home')
  expect(button(otherPersonal, 'Open Workspace 120')).toBeTruthy()

  const filterSpy = spyOn(Array.prototype, 'filter')
  const joinSpy = spyOn(Array.prototype, 'join')
  try {
    setCurrent(withPersonal[3]!)
    flush()
  } finally {
    filterSpy.mockRestore()
    joinSpy.mockRestore()
  }

  expect(directoryRows(host)).toEqual(rowsAfterAdd)
  for (const row of rowsAfterAdd) expect(row.isConnected).toBe(true)
  expect(rowDescription(personalRow)).toBe('Home')
  expect(rowDescription(rowFor(host, 'ws-3'))).toBe('Current workspace')
  expect(rowDescription(otherPersonal)).toBe('Home')
  expect(button(personalRow, 'Open Workspace 000')).toBeTruthy()
  expect(button(rowFor(host, 'ws-3'), 'Open Workspace 003')).toBeUndefined()
  expect(button(rowFor(host, 'ws-3'), 'Customize Workspace 003')).toBeTruthy()
  expect(filterSpy).not.toHaveBeenCalled()
  expect(joinSpy).not.toHaveBeenCalled()
})

test('reordering or removing workspaces moves or drops rows without recreating survivors', () => {
  const initial = makeWorkspaces(40)
  const { host, setWorkspaces } = mountDirectory(initial)
  const rows = directoryRows(host)
  const byId = new Map(rows.map((row) => [row.dataset.workspaceId!, row]))
  const reordered = [
    initial[5]!,
    initial[2]!,
    ...initial.filter((_, index) => index !== 5 && index !== 2),
  ]
  const next = refreshed(reordered)
  setWorkspaces(next)
  flush()
  expect(directoryRows(host).map((row) => row.dataset.workspaceId)).toEqual(
    next.map((item) => item.id)
  )
  for (const row of directoryRows(host)) expect(row).toBe(byId.get(row.dataset.workspaceId!))

  const removedId = 'ws-3'
  const survivors = next.filter((item) => item.id !== removedId)
  setWorkspaces(survivors)
  flush()
  expect(rowFor(host, removedId)).toBeNull()
  expect(directoryRows(host)).toHaveLength(survivors.length)
  for (const row of directoryRows(host)) expect(row).toBe(byId.get(row.dataset.workspaceId!))
})
