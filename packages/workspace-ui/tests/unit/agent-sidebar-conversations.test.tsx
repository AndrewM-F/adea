// Agent view's one Conversations list: the workspace's conversations and the ones that run on this
// machine (Pi Roam) are the same rows, in one order, with the same buttons.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import type { RoamAgentOps } from '../../src/roam/areas'
import type { RoamHost, RoamOpened } from '../../src/roam/session-host'

GlobalRegistrator.register({ url: 'http://localhost/' })

const { delegateEvents, render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
delegateEvents(['click', 'focusin', 'pointerover'])
const { AgentSidebar } = await import('../../src/agent-sidebar')
const { fakeRoam } = await import('./roam-fake')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const at = (minute: number) => Date.UTC(2026, 11, 29, 8, minute)
const session = (name: string, minute: number, over: Partial<RoamSessionRow> = {}) =>
  ({
    id: name,
    name,
    parent: 'w1',
    path: [],
    role: 'admin',
    main: 'main',
    status: 'idle',
    busy: 0,
    answeredAt: 0,
    madeAt: at(0),
    touchedAt: at(minute),
    ...over,
  }) as RoamSessionRow
const agent = (id: string, name: string, isWorkspaceLead = false) =>
  ({ id, name, isWorkspaceLead, lifecycleState: 'active' }) as unknown as AgentSummary
const channel = (id: string, title: string, agentId?: string) =>
  ({
    id,
    kind: agentId ? 'direct_agent' : 'group',
    agentId,
    lifecycleState: 'active',
    participants: [],
    title,
    updatedAt: '2026-12-29T08:00:00.000Z',
    version: 1,
    workspaceId: 'w1',
  }) as unknown as ChannelSummary
const read = (channelId: string, minute: number, count = 0) =>
  ({
    channelId,
    latestActivityAt: new Date(at(minute)).toISOString(),
    manuallyUnread: false,
    threadUnreadCount: 0,
    topLevelUnreadCount: count,
  }) as unknown as ChannelReadStateSummary

function show(
  initial: readonly RoamSessionRow[],
  options: Readonly<{ needsYou?: readonly string[]; withChannels?: boolean }> = {}
) {
  const [sessions, setSessions] = createSignal(initial)
  const [opened, setOpened] = createSignal<RoamOpened>()
  const { roam } = fakeRoam<RoamAgentOps>({})
  const host: RoamHost = {
    roam: () => roam,
    sessions: {
      value: () => ({ sessions: sessions() }),
      ended: () => undefined,
      retry: () => undefined,
    },
    needsYou: () => new Set(options.needsYou),
    hasUnread: () => false,
    markAllRead: async () => undefined,
    reopening: () => false,
    opened,
    open: (next) => void setOpened(next),
  }
  const channels = options.withChannels !== false
  dispose = render(
    () => (
      <AgentSidebar
        view="agent"
        activeWorkspace={undefined}
        host={{} as never}
        agents={[agent('octy', 'Octy', true), agent('grok', 'Grok Bot')]}
        channelBusy={false}
        mobileOpen
        navigation={{
          directAgentChannels: channels
            ? [
                channel('c-grok', 'Direct conversation', 'grok'),
                channel('c-topic', 'Billing copy', 'grok'),
                channel('c-octy', 'Direct conversation', 'octy'),
              ]
            : [],
          groupChannels: channels ? [channel('c-group', 'Design review')] : [],
          projects: [],
        }}
        readState={[
          read('c-grok', 4, 2),
          read('c-topic', 2),
          read('c-octy', 1),
          read('c-group', 9),
        ]}
        selectedChannelId={null}
        roamConversations={{ host, onOpen: host.open, offerLocalStart: false }}
        onArchiveChannel={async () => undefined}
        onCreateConversation={() => undefined}
        onMarkAllRead={() => undefined}
        onMarkChannelUnread={async () => undefined}
        onOpenAgents={() => undefined}
        onRenameChannel={async () => undefined}
        onSelectChannel={() => undefined}
        onToggleMobile={() => undefined}
      />
    ),
    document.body
  )
  return { opened, setSessions }
}

const rows = () => [...document.querySelectorAll<HTMLElement>('.conventional-conversation-row')]
const item = (row: HTMLElement) => row.querySelector<HTMLElement>('[data-conventional-nav-item]')!
const names = () => rows().map((row) => item(row).textContent)
const rowOf = (name: string) => rows().find((row) => item(row).textContent?.includes(name))!

test('every conversation is in one list: Octy’s own first, then by last activity, then groups', async () => {
  show([session('Fix the test', 5), session('Release notes', 3)])
  await until(() => rows().length === 6, 'the rows')
  expect(names()).toEqual([
    'Octy',
    'Fix the test',
    'Grok Bot2 unread',
    'Release notes',
    'Grok Bot · Billing copy',
    'Design review',
  ])
  // The icon says whose topic it is; its Agent's name is there for a screen reader only.
  expect(rowOf('Billing copy').querySelector('.visually-hidden')?.textContent).toBe('Grok Bot · ')
})

test('every row has the same buttons, whoever the conversation is with', async () => {
  show([session('Fix the test', 5)])
  await until(() => rows().length === 5, 'the rows')
  for (const row of rows())
    expect(
      [...row.querySelectorAll<HTMLElement>('[data-row-action]')].map(
        (button) => button.dataset['rowAction']
      )
    ).toEqual(['options', 'delete'])
  const labels = [...rowOf('Fix the test').querySelectorAll('[data-row-action]')].map((button) =>
    button.getAttribute('aria-label')
  )
  expect(labels).toEqual([
    'Conversation options for Fix the test',
    'Delete conversation Fix the test',
  ])
})

test('a conversation someone may only follow has nothing to press but itself', async () => {
  show([session('Theirs', 5, { role: 'viewer' })], { withChannels: false })
  await until(() => rows().length === 1, 'the row')
  expect(rowOf('Theirs').querySelector('[data-row-action]')).toBeNull()
})

test('a row says what its agent is doing, and marks unread with the same dot as the others', async () => {
  show(
    [
      session('Asks', 9, { status: 'working' }),
      session('Works', 8, { status: 'working' }),
      session('Broke', 7, { status: 'failed' }),
      session('New', 6, { status: 'unread' }),
      session('Quiet', 5),
    ],
    { needsYou: ['Asks'], withChannels: false }
  )
  await until(() => rows().length === 5, 'the rows')
  expect(names()).toEqual(['AsksNeeds you', 'WorksWorking', 'BrokeFailed', 'NewUnread', 'Quiet'])
  expect(rowOf('New').querySelector('[data-slot="status-chip"]')).toBeNull()
})

test('pressing a row opens it', async () => {
  const { opened } = show([session('Fix the test', 5)])
  await until(() => rows().length === 5, 'the rows')
  item(rowOf('Fix the test')).click()
  await until(() => item(rowOf('Fix the test')).getAttribute('aria-current') === 'page', 'open')
  expect(opened()).toEqual({ kind: 'session', session: 'Fix the test' })
})

test('× takes the open conversation away at once and goes on with a new one', async () => {
  const { opened } = show([session('A', 5), session('B', 4)], { withChannels: false })
  await until(() => rows().length === 2, 'the rows')
  item(rowOf('A')).click()
  flush()
  rowOf('A').querySelector<HTMLElement>('[data-row-action="delete"]')!.click()
  await until(() => rows().length === 1, 'the row gone')
  expect(names()).toEqual(['B'])
  expect(opened()).toEqual({ kind: 'new' })
})

test('a conversation that leaves the list leaves the keyboard on the next one', async () => {
  const { setSessions } = show([session('A', 3), session('B', 2), session('C', 1)], {
    withChannels: false,
  })
  await until(() => rows().length === 3, 'the rows')
  item(rowOf('B')).focus()
  setSessions((all) => all.filter(({ id }) => id !== 'B'))
  await until(() => rows().length === 2, 'the row gone')
  await until(() => document.activeElement === item(rowOf('C')), 'the focus')
})

test('a fresh snapshot keeps unchanged local rows mounted, focused and selected', async () => {
  const { setSessions } = show(
    [
      session('Working', 5, { status: 'working' }),
      session('Broken', 4, { status: 'failed' }),
      session('Quiet', 3),
    ],
    { withChannels: false }
  )
  await until(() => rows().length === 3, 'the rows')
  const workingRow = rowOf('Working')
  const workingItem = item(workingRow)
  workingItem.focus()
  workingItem.click()
  await until(() => workingItem.getAttribute('aria-current') === 'page', 'the selection')
  expect(names()).toEqual(['WorkingWorking', 'BrokenFailed', 'Quiet'])

  // A refetched snapshot with fresh objects but the same displayed fields must not touch the rows.
  const mutations: MutationRecord[] = []
  const observer = new MutationObserver((records) => mutations.push(...records))
  observer.observe(document.body, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  })
  setSessions((all) =>
    all.map((row) => ({
      ...row,
      busy: 3,
      answeredAt: 42,
      reason: 'not-shown',
    }))
  )
  flush()
  await new Promise((resolve) => setTimeout(resolve, 0))
  observer.disconnect()
  expect(mutations).toHaveLength(0)
  expect(rowOf('Working')).toBe(workingRow)
  expect(item(rowOf('Working'))).toBe(workingItem)
  expect(document.activeElement).toBe(workingItem)
  expect(item(rowOf('Working')).getAttribute('aria-current')).toBe('page')
  expect(names()).toEqual(['WorkingWorking', 'BrokenFailed', 'Quiet'])

  // A displayed field changing updates the same row node in place.
  setSessions((all) =>
    all.map((row) => (row.id === 'Working' ? { ...row, name: 'Renamed', status: 'unread' } : row))
  )
  await until(() => names().includes('RenamedUnread'), 'the renamed row')
  expect(item(rowOf('Renamed'))).toBe(workingItem)
  expect(document.activeElement).toBe(workingItem)
  expect(item(rowOf('Renamed')).getAttribute('aria-current')).toBe('page')
})
