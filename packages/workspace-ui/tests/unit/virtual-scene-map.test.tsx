import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { workspaceStore } = await import('@adea-ai/state')
const { coordinationCopy, VirtualSceneMap } = await import('../../src/virtual-scene-map')
const { ViewActiveProvider } = await import('../../src/view-active')
const { createSignal } = await import('solid-js')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const WS = 'ws-1'
const workspace = { id: WS, name: 'Home', scene: 'home' }
const work = { id: 'ws-2', name: 'Work', scene: 'work' }
const workAgents = [
  {
    id: 'a-work-lead',
    workspaceId: 'ws-2',
    name: 'Octy',
    isWorkspaceLead: true,
    lifecycleState: 'active',
    profile: { id: 'p', state: 'available', version: '1' },
  },
]
const agents = [
  {
    id: 'a-octy',
    workspaceId: WS,
    name: 'Octy',
    isWorkspaceLead: true,
    lifecycleState: 'active',
    profile: { id: 'p', state: 'available', version: '1' },
  },
  {
    id: 'a-writer',
    workspaceId: WS,
    name: 'Writer',
    lifecycleState: 'active',
    profile: { id: 'p', state: 'available', version: '1' },
  },
]
const channels = [
  {
    id: 'c-octy',
    workspaceId: WS,
    kind: 'direct_agent',
    title: 'Direct conversation',
    lifecycleState: 'active',
    sortOrder: 0,
    agentId: 'a-octy',
    participants: [{ kind: 'agent', agentId: 'a-octy' }],
  },
  {
    id: 'c-launch',
    workspaceId: WS,
    kind: 'group',
    title: 'Launch',
    lifecycleState: 'active',
    sortOrder: 0,
    participants: [{ kind: 'agent', agentId: 'a-writer' }],
  },
]
const effectDigest = `sha256:${'a'.repeat(64)}`

function fakeClient() {
  const reads: string[] = []
  const client = {
    hasLocalAgent: () => false,
    localAgentPort: () => undefined,
    bootstrapWorkspace: async () => ({
      workspaces: [workspace, work],
      activeWorkspace: workspace,
      principal: { userId: 'user-1' },
    }),
    listAgents: async (workspaceId: string) => (workspaceId === WS ? agents : workAgents),
    listChannels: async (workspaceId: string) => (workspaceId === WS ? channels : []),
    getReadState: async () => ({
      readState: [
        { channelId: 'c-launch', latestActivityAt: '2026-11-07T10:00:00.000Z' },
        { channelId: 'c-octy', latestActivityAt: '2026-11-01T10:00:00.000Z' },
      ],
    }),
    getChannelLeadTurns: async (_workspaceId: string, channelId: string) => {
      reads.push(channelId)
      return {
        leadTurns:
          channelId === 'c-octy'
            ? [
                {
                  intentId: 'int-live',
                  state: 'running',
                  availability: 'available',
                  dispatchId: 'dsp-1',
                  messageId: 'msg-1',
                },
              ]
            : [],
      }
    },
    getLeadTurnChildren: async () => ({
      childObservations: {
        availability: 'available',
        children: [
          { delegationId: 'dlg-1', role: 'research', state: 'running', awaitingInput: false },
        ],
        totalChildren: 1,
        complete: true,
      },
    }),
    leadTurnEvents: () => ({
      events: async () => ({
        events: [
          {
            seq: 1,
            kind: 'approval.requested',
            payload: {
              requestId: 'apr-1',
              prompt: 'Push to main?',
              effectDigest,
              eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
            },
          },
        ],
        nextSeq: 1,
        complete: true,
      }),
    }),
  }
  return { client, reads }
}

function mount(options: { active?: () => boolean; onScene?: (scene: unknown) => void } = {}) {
  const { client, reads } = fakeClient()
  const opened: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  workspaceStore.getState().setSelectedWorkspaceId(WS)
  workspaceStore.getState().setSelectedChannelId('c-launch')
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <ViewActiveProvider value={options.active ?? (() => true)}>
          <VirtualSceneMap
            client={client as never}
            onOpenConversation={(id) => opened.push(id)}
            onOpenAgents={() => opened.push('agents')}
            onScene={options.onScene}
          />
        </ViewActiveProvider>
      </QueryClientProvider>
    ),
    root
  )
  return { opened, reads, queryClient }
}

const node = (id: string) => document.querySelector<SVGGElement>(`[data-scene-entity="${id}"]`)

test('renders Agent view data as a map and opens what it shows in Agent view', async () => {
  const { opened, reads } = mount()
  await settle()
  expect(node('workspace:ws-1')).not.toBeNull()
  expect(node('conversation:c-octy')).not.toBeNull()
  expect(node('conversation:c-launch')?.getAttribute('data-selected')).toBe('true')
  expect(node('agent:a-octy')?.dataset.role).toBe('lead')
  // Areas are named and ordered as the sidebar lists them: Octy's 1:1 reads as Octy, first.
  expect(node('conversation:c-octy')?.querySelector('[data-label]')?.textContent).toBe('Octy')
  // The map reads the open conversation and the lead's own, as Threads does.
  expect(reads.toSorted()).toEqual(['c-launch', 'c-octy'])
  expect(node('turn:int-live')?.dataset.status).toBe('working')
  expect(node('child_job:dlg-1')).not.toBeNull()
  expect(document.querySelector(`[data-route="${'turn:int-live'}"]`)).not.toBeNull()

  node('agent:a-octy')!.dispatchEvent(new MouseEvent('click'))
  node('agent:a-writer')!.dispatchEvent(new MouseEvent('click'))
  expect(opened).toEqual(['c-octy', 'agents'])
})

test('connects this browser to the workspace machine without Agent view having been opened', async () => {
  // The connection starts by reading this browser's pinned main machine from its relay store.
  const opened: string[] = []
  const previous = globalThis.indexedDB
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open: (name: string) => {
        opened.push(name)
        throw new Error('no storage in this test')
      },
    },
  })
  try {
    mount()
    // The relay modules load on first use, so give the connection time to reach the store.
    for (let waited = 0; waited < 2_000 && opened.length === 0; waited += 20)
      await new Promise((resolve) => setTimeout(resolve, 20))
    expect(opened).toContain('adea-relay-session')
  } finally {
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: previous })
  }
})

test('choosing an area selects it like the sidebar, marks it current and offers its actions', async () => {
  const { opened } = mount()
  await settle()
  node('conversation:c-octy')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  await settle()
  expect(workspaceStore.getState().selectedChannelId).toBe('c-octy')
  expect(node('conversation:c-octy')?.getAttribute('aria-current')).toBe('true')
  expect(node('conversation:c-octy')?.getAttribute('tabindex')).toBe('0')
  expect(
    node('conversation:c-octy')?.querySelector('[data-area]')?.getAttribute('class')
  ).toContain('stroke-ring')
  expect(node('conversation:c-launch')?.hasAttribute('aria-current')).toBe(false)
  const actions = document.querySelector('[role="group"][aria-label="Octy actions"]')!
  ;[...actions.querySelectorAll('button')]
    .find((b) => b.textContent === 'Open in Agent view')!
    .click()
  expect(opened).toEqual(['c-octy'])
})

test("shows the lead's coordination and sends a waiting decision to the lead's thread (#489)", async () => {
  const { opened } = mount()
  await settle()
  const status = document.querySelector('[data-virtual-scene-map] header [role="status"]')
  expect(status?.textContent).toBe('Octy is working in 1 conversation · 1 decision waits for you')
  const review = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Review')!
  review.click()
  expect(opened).toEqual(['c-octy'])
})

test("switching workspace disposes the old workspace's scene before drawing the new one", async () => {
  mount()
  await settle()
  const before = [...document.querySelectorAll('[data-scene-entity]')]
  expect(before.length).toBeGreaterThan(3)
  workspaceStore.getState().setSelectedChannelId(null)
  workspaceStore.getState().setSelectedWorkspaceId('ws-2')
  await settle()
  // Nothing from Home stays: every old node is detached, and only Work's commons and lead remain.
  expect(before.every((element) => !element.isConnected)).toBe(true)
  expect(
    [...document.querySelectorAll<SVGGElement>('[data-scene-entity]')]
      .map((element) => element.dataset.sceneEntity)
      .toSorted()
  ).toEqual(['agent:a-work-lead', 'workspace:ws-2'])
  // Switching back rebuilds Home from its reads, not from anything the map kept.
  workspaceStore.getState().setSelectedWorkspaceId(WS)
  await settle()
  expect(node('agent:a-work-lead')).toBeNull()
  expect(node('conversation:c-launch')).not.toBeNull()
})

test('unmounting disposes every scene node', async () => {
  mount()
  await settle()
  expect(document.querySelectorAll('[data-scene-entity]').length).toBeGreaterThan(0)
  dispose?.()
  dispose = undefined
  expect(document.querySelectorAll('[data-scene-entity]')).toHaveLength(0)
})

test('a burst of conversation list refetches reads lead turns once', async () => {
  const { reads, queryClient } = mount()
  await settle()
  const before = reads.length
  for (let index = 0; index < 3; index += 1) {
    await queryClient.invalidateQueries({ queryKey: ['workspaces', WS, 'channels'] })
  }
  await new Promise((resolve) => setTimeout(resolve, 300))
  await settle()
  expect(reads.length - before).toBe(2)
})

test('a map kept behind another view does no work until it shows again', async () => {
  const [active, setActive] = createSignal(true)
  let scenes = 0
  const { reads, queryClient } = mount({ active, onScene: () => (scenes += 1) })
  await settle()
  const nodes = [...document.querySelectorAll('[data-scene-entity]')]
  expect(nodes.length).toBeGreaterThan(3)
  setActive(false)
  await settle()
  const readsBefore = reads.length
  const scenesBefore = scenes
  // Workspace events refetch the conversation list while another view shows.
  for (let index = 0; index < 3; index += 1) {
    await queryClient.invalidateQueries({ queryKey: ['workspaces', WS, 'channels'] })
  }
  await queryClient.invalidateQueries({ queryKey: ['workspaces', WS, 'agents'] })
  workspaceStore.getState().setSelectedChannelId('c-octy')
  await new Promise((resolve) => setTimeout(resolve, 400))
  await settle()
  // No lead-turn reads, no new scene for the sim, and the map's nodes are the same ones.
  expect(reads.length).toBe(readsBefore)
  expect(scenes).toBe(scenesBefore)
  expect([...document.querySelectorAll('[data-scene-entity]')]).toEqual(nodes)
  // Showing it again catches up at once, without waiting to coalesce a burst.
  setActive(true)
  await settle()
  expect(reads.length).toBeGreaterThan(readsBefore)
  const launch = nodes.find(
    (element) => element.getAttribute('data-scene-entity') === 'conversation:c-launch'
  )
  expect(launch?.isConnected).toBe(true)
})

test('coordination copy', () => {
  const base = { lead: 'Octy', working: 0, decisions: 0, runtime: 'online' as const }
  expect(coordinationCopy(base)).toBe('Octy is ready.')
  expect(coordinationCopy({ ...base, working: 2, decisions: 3 })).toBe(
    'Octy is working in 2 conversations · 3 decisions wait for you'
  )
  expect(coordinationCopy({ ...base, working: 2, runtime: 'offline' })).toBe(
    "Octy's machine is offline. Work waits there; nothing moves on its own."
  )
  expect(coordinationCopy({ ...base, lead: undefined })).toBe('The lead is ready.')
})
