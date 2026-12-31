// A workspace sidebar refresh returns fresh read-state records; keyed rows must keep their DOM,
// focus and selection without reparsing timestamps, sorting or reprojecting the list. Selecting a
// conversation must not scan the channel lists now that the breadcrumb lookup is indexed.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import type { RoamHost } from '../../src/roam/session-host'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { delegateEvents, render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
delegateEvents(['click', 'focusin', 'pointerover'])
const { workspaceStore } = await import('@adea-ai/state')
const { AgentSidebar } = await import('../../src/agent-sidebar')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  workspaceStore.getState().setActiveSurface('agents')
  flush()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const DIRECT = 600
const GROUPS = 300
const LOCAL = 200
const AGENTS = 50
const TOTAL_ROWS = DIRECT + GROUPS + LOCAL
const base = Date.UTC(2026, 11, 1, 0, 0)
const isoAt = (minute: number) => new Date(base + minute * 60_000).toISOString()

const channel = (
  id: string,
  kind: 'direct_agent' | 'group',
  title: string,
  agentId?: string
): ChannelSummary =>
  ({
    id,
    kind,
    lifecycleState: 'active',
    participants: [],
    title,
    ...(agentId ? { agentId } : {}),
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
    workspaceId: 'w1',
  }) as unknown as ChannelSummary

const directChannels = Array.from({ length: DIRECT }, (_, index) =>
  channel(
    `d${index}`,
    'direct_agent',
    index % 3 === 0 ? 'Direct conversation' : `Topic ${index}`,
    `a${index % AGENTS}`
  )
)
const groupChannels = Array.from({ length: GROUPS }, (_, index) =>
  channel(`g${index}`, 'group', `Group ${index}`)
)
const agents = Array.from(
  { length: AGENTS },
  (_, index) =>
    ({
      id: `a${index}`,
      name: index === 0 ? 'Octy' : `Agent ${index}`,
      isWorkspaceLead: index === 0,
      lifecycleState: 'active',
    }) as unknown as AgentSummary
)
const readStateRows: ChannelReadStateSummary[] = [
  ...directChannels.map(
    (entry, index) =>
      ({
        channelId: entry.id,
        lastReadSequence: 0,
        latestActivityAt: isoAt(5000 - index * 7),
        latestTopLevelSequence: 0,
        manuallyUnread: false,
        threadUnreadCount: 0,
        threads: [],
        topLevelUnreadCount: index % 5 === 0 ? 2 : 0,
        unread: false,
        workspaceId: 'w1',
      }) as unknown as ChannelReadStateSummary
  ),
  ...groupChannels.map(
    (entry, index) =>
      ({
        channelId: entry.id,
        lastReadSequence: 0,
        latestActivityAt: isoAt(4000 - index * 9),
        latestTopLevelSequence: 0,
        manuallyUnread: false,
        threadUnreadCount: 0,
        threads: [],
        topLevelUnreadCount: 0,
        unread: false,
        workspaceId: 'w1',
      }) as unknown as ChannelReadStateSummary
  ),
]
const initialSessions: RoamSessionRow[] = Array.from(
  { length: LOCAL },
  (_, index) =>
    ({
      id: `s${index}`,
      name: `Local session ${index}`,
      parent: 'w1',
      path: [],
      role: index % 13 === 0 ? 'editor' : 'admin',
      main: 'main',
      status: index % 9 === 0 ? 'working' : index % 11 === 0 ? 'failed' : 'idle',
      busy: 0,
      answeredAt: 0,
      madeAt: base + index * 60_000,
      touchedAt: base + (3000 - index * 4) * 60_000,
    }) as unknown as RoamSessionRow
)

const cloneReadState = (rows: readonly ChannelReadStateSummary[]) =>
  rows.map((row) => ({ ...row, threads: [...row.threads] }))

function countingList<T extends object>(list: readonly T[]) {
  let indexReads = 0
  let scanCalls = 0
  const proxy = new Proxy(list as T[], {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1
      if (
        prop === 'map' ||
        prop === 'filter' ||
        prop === 'flatMap' ||
        prop === 'toSorted' ||
        prop === 'sort' ||
        prop === 'slice' ||
        prop === 'find' ||
        prop === 'findIndex'
      )
        scanCalls += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  return {
    proxy,
    reset: () => {
      indexReads = 0
      scanCalls = 0
    },
    indexReads: () => indexReads,
    scanCalls: () => scanCalls,
  }
}

const rows = () => [...document.querySelectorAll<HTMLElement>('.conventional-conversation-row')]
const item = (row: HTMLElement) => row.querySelector<HTMLElement>('[data-conventional-nav-item]')!
const rowOf = (text: string) => rows().find((row) => item(row).textContent?.includes(text))!

function createHost(sessions: () => readonly RoamSessionRow[]) {
  const [opened, setOpened] = createSignal<{ kind: 'new' } | { kind: 'session'; session: string }>()
  const host: RoamHost = {
    roam: () => undefined,
    sessions: {
      value: () => ({ sessions: sessions() }),
      ended: () => undefined,
      retry: () => undefined,
    },
    needsYou: () => new Set(),
    hasUnread: () => false,
    markAllRead: async () => undefined,
    reopening: () => false,
    opened,
    open: (next) => setOpened(next),
  }
  return host
}

test('a 1,100-row unchanged refresh parses, sorts and mutates nothing while keeping rows in place', async () => {
  workspaceStore.getState().setActiveSurface('conversation')
  flush()
  const [readState, setReadState] = createSignal<readonly ChannelReadStateSummary[]>(
    cloneReadState(readStateRows)
  )
  const [selected, setSelected] = createSignal<string | null>(null)
  const host = createHost(() => initialSessions)
  let crumbs: (() => readonly { label?: { text: string } }[]) | undefined
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={{ id: 'w1', name: 'Workspace' } as never}
        host={
          {
            registerBreadcrumbs: (accessor: () => readonly { label?: { text: string } }[]) => {
              crumbs = accessor
              return () => undefined
            },
          } as never
        }
        agents={agents}
        channelBusy={false}
        mobileOpen
        navigation={{
          directAgentChannels: directChannels,
          groupChannels,
          projects: [],
        }}
        readState={readState()}
        selectedChannelId={selected()}
        roamConversations={{ host, onOpen: host.open, offerLocalStart: false }}
        deleteUndoMs={60_000}
        onArchiveChannel={async () => undefined}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => undefined}
        onMarkChannelUnread={async () => undefined}
        onOpenAgents={() => undefined}
        onRenameChannel={async () => undefined}
        onSelectChannel={(id) => setSelected(id)}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
  await until(() => rows().length === TOTAL_ROWS, 'the rows', 10_000)
  // Let the lazy archive action settle too: only the refresh is measured below.
  await until(
    () => document.querySelector('button[aria-label="Archived conversations"]') !== null,
    'the archive action',
    10_000
  )
  setSelected('g299')
  flush()
  const pinnedRow = rowOf('Group 299')!
  const pinnedItem = item(pinnedRow)
  pinnedItem.focus()
  // Focus mounts that row's real controls; let that settle before measuring a refresh.
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(pinnedItem.getAttribute('aria-current')).toBe('page')
  expect(crumbs?.()?.[0]?.label?.text).toBe('Group 299')

  const parse = spyOn(Date, 'parse')
  const toSorted = spyOn(Array.prototype, 'toSorted')
  const sort = spyOn(Array.prototype, 'sort')
  try {
    const next = countingList(cloneReadState(readStateRows))
    const mutations: MutationRecord[] = []
    const observer = new MutationObserver((records) => mutations.push(...records))
    observer.observe(document.body, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    })
    setReadState(next.proxy)
    flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
    observer.disconnect()

    // One pass over the fresh records, and nothing downstream: no timestamp parse, no sort,
    // no list rebuild and no DOM work.
    expect(next.indexReads()).toBe(readStateRows.length)
    expect(next.scanCalls()).toBe(0)
    expect(parse.mock.calls).toHaveLength(0)
    expect(
      toSorted.mock.calls.filter((_, index) => toSorted.mock.contexts[index]!.length > 50)
    ).toHaveLength(0)
    expect(
      sort.mock.calls.filter((_, index) => sort.mock.contexts[index]!.length > 50)
    ).toHaveLength(0)
    expect(mutations).toHaveLength(0)
    expect(rowOf('Group 299')).toBe(pinnedRow)
    expect(item(rowOf('Group 299'))).toBe(pinnedItem)
    expect(document.activeElement).toBe(pinnedItem)
    expect(pinnedItem.getAttribute('aria-current')).toBe('page')
    expect(rows()).toHaveLength(TOTAL_ROWS)
    expect(crumbs?.()?.[0]?.label?.text).toBe('Group 299')
    expect(
      [...pinnedRow.querySelectorAll<HTMLElement>('[data-row-action]')].map((button) =>
        button.getAttribute('aria-label')
      )
    ).toEqual(['Conversation options for Group 299', 'Delete conversation Group 299'])

    // One moved activity timestamp reparses only that record and moves its row.
    parse.mockClear()
    const moved = cloneReadState(readStateRows)
    moved.find((entry) => entry.channelId === 'g100')!.latestActivityAt = isoAt(9999)
    setReadState(moved)
    flush()
    expect(parse.mock.calls).toHaveLength(1)
    const groupNames = rows()
      .map((row) => item(row).textContent ?? '')
      .filter((name) => name.startsWith('Group '))
    expect(groupNames[0]).toBe('Group 100')
    expect(rows()).toHaveLength(TOTAL_ROWS)

    // One changed unread count updates the same row node in place.
    const rowBefore = rows().find((row) => item(row).textContent === 'Agent 1 · Topic 1')!
    const changed = cloneReadState(readStateRows)
    changed.find((entry) => entry.channelId === 'd1')!.topLevelUnreadCount = 9
    setReadState(changed)
    flush()
    expect(rows().find((row) => item(row).textContent?.startsWith('Agent 1 · Topic 1'))).toBe(
      rowBefore
    )
    expect(rowBefore.textContent).toContain('9 unread')
  } finally {
    parse.mockRestore()
    toSorted.mockRestore()
    sort.mockRestore()
  }
}, 20_000)

test('selecting a conversation looks up its breadcrumb without scanning either channel list', async () => {
  workspaceStore.getState().setActiveSurface('conversation')
  flush()
  const direct = countingList(directChannels)
  const groups = countingList(groupChannels)
  const [selected, setSelected] = createSignal<string | null>(null)
  const host = createHost(() => [])
  let crumbs: (() => readonly { label?: { text: string } }[]) | undefined
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={{ id: 'w1', name: 'Workspace' } as never}
        host={
          {
            registerBreadcrumbs: (accessor: () => readonly { label?: { text: string } }[]) => {
              crumbs = accessor
              return () => undefined
            },
          } as never
        }
        agents={agents}
        channelBusy={false}
        mobileOpen
        navigation={{
          directAgentChannels: direct.proxy,
          groupChannels: groups.proxy,
          projects: [],
        }}
        readState={readStateRows}
        selectedChannelId={selected()}
        roamConversations={{ host, onOpen: host.open, offerLocalStart: false }}
        deleteUndoMs={60_000}
        onArchiveChannel={async () => undefined}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => undefined}
        onMarkChannelUnread={async () => undefined}
        onOpenAgents={() => undefined}
        onRenameChannel={async () => undefined}
        onSelectChannel={(id) => setSelected(id)}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
  await until(() => rows().length === DIRECT + GROUPS, 'the rows', 10_000)

  // The first selection builds the index once; later selections reuse it.
  setSelected('g0')
  flush()
  expect(crumbs?.()?.[0]?.label?.text).toBe('Group 0')
  const pinned = rowOf('Group 0')!
  item(pinned).focus()
  direct.reset()
  groups.reset()

  setSelected('g299')
  flush()
  expect(crumbs?.()?.[0]?.label?.text).toBe('Group 299')
  expect(direct.indexReads()).toBe(0)
  expect(groups.indexReads()).toBe(0)
  expect(direct.scanCalls()).toBe(0)
  expect(groups.scanCalls()).toBe(0)
  expect(item(rowOf('Group 0')!).getAttribute('aria-current')).toBeNull()
  expect(item(rowOf('Group 299')!).getAttribute('aria-current')).toBe('page')
  expect(document.activeElement).toBe(item(pinned))
  expect(rows()).toHaveLength(DIRECT + GROUPS)
}, 20_000)
