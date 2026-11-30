/**
 * M26.06 (#27): cross-view consistency and lifecycle qualification for Virtual view.
 *
 * Virtual view puts the familiar conversation list (the sidebar, `VirtualRoomControls`) beside the
 * spatial map (`VirtualSceneMap`). Both read one query cache, as the app does. A fake durable store
 * stands in for the server: writes land there, and the realtime path is replayed the way
 * `createWorkspaceEventSubscription` does it, by invalidating `queryKeysForEvent` (an event) or
 * `workspaceScopeKeys` (a resync). The tests then compare what the two surfaces show, and compare
 * a replayed or resynced state with a fresh load on a new cache.
 *
 * This is a fixture qualification in happy-dom. It proves the shared read paths, naming,
 * selection, convergence and teardown; frame time, GPU memory and the hosted engine's assets are
 * integrated measurements (PERF.md).
 */
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { queryKeysForEvent, workspaceScopeKeys } = await import('@adea-ai/data/events')
const { workspaceStore } = await import('@adea-ai/state')
const { VirtualRoomControls } = await import('../../src/virtual-room-controls')
const { sceneMapProfiler, SCENE_PROFILE_STORAGE_KEY, VirtualSceneMap } =
  await import('../../src/virtual-scene-map')
const { createSceneProfiler } = await import('@adea-ai/app-core/scene-graph')

type Wire = { workspaceId: string; entities: readonly { id: string }[] } | undefined

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')

/** Message text no scene state, wire payload or map node may ever hold. */
const CANARY = 'canary-7f3a-message-body-never-in-scene'

type Channel = Record<string, unknown> & { id: string; workspaceId: string; title: string }

const agent = (workspaceId: string, id: string, name: string, lead = false) => ({
  id,
  workspaceId,
  name,
  isWorkspaceLead: lead,
  lifecycleState: 'active',
  profile: { id: 'p', state: 'available', version: '1' },
})
const agents: Record<string, unknown[]> = {
  'ws-1': [agent('ws-1', 'a-octy', 'Octy', true), agent('ws-1', 'a-writer', 'Writer')],
  'ws-2': [agent('ws-2', 'b-octy', 'Octy', true)],
}
const direct = (workspaceId: string, id: string, agentId: string, title: string): Channel => ({
  id,
  workspaceId,
  kind: 'direct_agent',
  title,
  lifecycleState: 'active',
  sortOrder: 0,
  version: 1,
  agentId,
  participants: [{ kind: 'agent', agentId }],
})
const group = (workspaceId: string, id: string, title: string, agentId: string): Channel => ({
  id,
  workspaceId,
  kind: 'group',
  title,
  lifecycleState: 'active',
  sortOrder: 0,
  version: 1,
  participants: [{ kind: 'agent', agentId }],
})

function createDurableStore() {
  const workspaces = [
    { id: 'ws-1', name: 'Home', scene: 'home' },
    { id: 'ws-2', name: 'Work', scene: 'work' },
  ]
  const channels: Record<string, Channel[]> = {
    'ws-1': [
      // The server's default title for an Agent's direct lane: both views must read "Octy".
      direct('ws-1', 'c-octy', 'a-octy', 'Direct conversation'),
      direct('ws-1', 'c-writer-topic', 'a-writer', 'Drafts'),
      group('ws-1', 'c-launch', 'Launch', 'a-writer'),
    ],
    'ws-2': [direct('ws-2', 'd-octy', 'b-octy', 'Direct conversation')],
  }
  const leadTurns: Record<string, Record<string, unknown>[]> = {}
  const messages: Record<string, { id: string; bodyText: string }[]> = {
    'c-octy': [{ id: 'm-1', bodyText: `${CANARY} first` }],
    'c-launch': [{ id: 'm-2', bodyText: `${CANARY} second` }],
  }
  const calls = { listChannels: 0, leadTurnReads: 0, messageReads: 0, eventSources: 0 }
  const client = {
    hasLocalAgent: () => false,
    localAgentPort: () => undefined,
    bootstrapWorkspace: async () => ({
      workspaces,
      activeWorkspace: workspaces[0],
      principal: { userId: 'user-1' },
    }),
    listAgents: async (workspaceId: string) => agents[workspaceId] ?? [],
    listChannels: async (workspaceId: string) => {
      calls.listChannels += 1
      return structuredClone(channels[workspaceId] ?? [])
    },
    getReadState: async () => ({ readState: [] }),
    listMessages: async (_workspaceId: string, channelId: string) => {
      calls.messageReads += 1
      return { messages: messages[channelId] ?? [], nextCursor: null }
    },
    getChannelLeadTurns: async (_workspaceId: string, channelId: string) => {
      calls.leadTurnReads += 1
      return { leadTurns: structuredClone(leadTurns[channelId] ?? []) }
    },
    getLeadTurnChildren: async () => ({
      childObservations: {
        availability: 'available',
        children: [],
        totalChildren: 0,
        complete: true,
      },
    }),
    leadTurnEvents: () => {
      calls.eventSources += 1
      return { events: async () => ({ events: [], nextSeq: 0, complete: true }) }
    },
  }
  return { client, channels, leadTurns, messages, calls }
}

type Store = ReturnType<typeof createDurableStore>

/** A durable write: the server bumps the record's version, as every list surface relies on. */
function write(channel: Channel, patch: Partial<Channel>) {
  Object.assign(channel, patch, { version: Number(channel.version ?? 1) + 1 })
}

function mountVirtualView(
  store: Store,
  queryClient = new QueryClient(),
  root?: HTMLElement,
  profiler?: ReturnType<typeof createSceneProfiler>
) {
  const host = root ?? document.body.appendChild(document.createElement('div'))
  const scenes: Wire[] = []
  const dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <VirtualRoomControls client={store.client as never} openAgent={() => {}} />
        <VirtualSceneMap
          client={store.client as never}
          onOpenConversation={() => {}}
          onOpenAgents={() => {}}
          onScene={(scene) => scenes.push(scene as Wire)}
          profiler={profiler}
        />
      </QueryClientProvider>
    ),
    host
  )
  mounted.push(dispose)
  return { host, queryClient, scenes, dispose }
}

/** What the list shows: its conversation rows' names. */
const listNames = (host: ParentNode) =>
  [...host.querySelectorAll('[data-conventional-nav-item]')]
    .map((row) => row.textContent?.trim() ?? '')
    .filter((name) => name && name !== 'Agents' && name !== 'Mark all read')
const AREA_PREFIX = 'conversation:'
/** One scene node on the map, by entity id. */
const sceneNode = (host: ParentNode, id: string) =>
  host.querySelector<SVGGElement>(`[data-scene-entity="${id}"]`)
/** What the map shows: its conversation areas, by backend id and by name. */
const mapAreas = (host: ParentNode) =>
  new Map(
    [...host.querySelectorAll<SVGGElement>(`[data-scene-entity^="${AREA_PREFIX}"]`)].map((node) => [
      node.dataset.sceneEntity!.slice(AREA_PREFIX.length),
      node.querySelector('[data-label]')?.textContent ?? '',
    ])
  )
/** Everything a person can see on the map, as a comparable digest. */
const mapDigest = (host: ParentNode) =>
  [...host.querySelectorAll<SVGGElement>('[data-scene-entity]')]
    .map((node) =>
      [
        node.dataset.sceneEntity,
        node.getAttribute('aria-label') ?? '',
        node.dataset.status ?? '',
      ].join('|')
    )
    .toSorted()

/** Waits until both surfaces list `count` conversations: the reads behind them chain several fetches. */
async function shown(host: ParentNode, count: number) {
  await until(
    () => mapAreas(host).size === count && listNames(host).length === count,
    `${count} conversations on the list and the map`
  )
}

const sameSet = (a: Iterable<string>, b: Iterable<string>) =>
  expect([...a].toSorted()).toEqual([...b].toSorted())

function emit(queryClient: InstanceType<typeof QueryClient>, workspaceId: string, type: string) {
  for (const queryKey of queryKeysForEvent(workspaceId, type))
    void queryClient.invalidateQueries({ queryKey })
}
function resync(queryClient: InstanceType<typeof QueryClient>, workspaceId: string) {
  for (const queryKey of workspaceScopeKeys(workspaceId))
    void queryClient.invalidateQueries({ queryKey })
}

function selectWorkspace(id: string, channelId: string | null = null) {
  workspaceStore.getState().setSelectedWorkspaceId(id)
  workspaceStore.getState().setSelectedChannelId(channelId)
}

test('the list and the map show the same conversations under the same names', async () => {
  selectWorkspace('ws-1', 'c-launch')
  const store = createDurableStore()
  const { host } = mountVirtualView(store)
  await shown(host, 3)
  const areas = mapAreas(host)
  sameSet(areas.keys(), ['c-octy', 'c-writer-topic', 'c-launch'])
  sameSet(listNames(host), areas.values())
  // The default direct lane reads as its Agent in both; a named topic keeps its title.
  expect([...areas.values()]).toContain('Octy')
  expect([...areas.values()]).toContain('Writer · Drafts')
})

test('selection is one state: choosing in either surface marks it in the other', async () => {
  selectWorkspace('ws-1', 'c-launch')
  const store = createDurableStore()
  const { host } = mountVirtualView(store)
  await shown(host, 3)
  const area = (id: string) =>
    host.querySelector<SVGGElement>(`[data-scene-entity="conversation:${id}"]`)!
  const current = (id: string) => area(id).getAttribute('aria-current') === 'true'
  await until(() => current('c-launch'), 'the selected conversation marked on the map')

  // Map to list.
  area('c-octy').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  await until(() => current('c-octy'), 'the map choice marked')
  expect(workspaceStore.getState().selectedChannelId).toBe('c-octy')
  expect(area('c-octy').getAttribute('aria-current')).toBe('true')
  expect(area('c-launch').hasAttribute('aria-current')).toBe(false)

  // List to map.
  const row = [...host.querySelectorAll<HTMLElement>('[data-conventional-nav-item]')].find(
    (node) => node.textContent?.trim() === 'Launch'
  )!
  row.click()
  await until(() => current('c-launch'), 'the list choice marked on the map')
  expect(workspaceStore.getState().selectedChannelId).toBe('c-launch')
  expect(area('c-launch').getAttribute('aria-current')).toBe('true')
  expect(area('c-octy').hasAttribute('aria-current')).toBe(false)
})

test('a durable change reaches both surfaces through the realtime path', async () => {
  selectWorkspace('ws-1', 'c-octy')
  const store = createDurableStore()
  const { host, queryClient } = mountVirtualView(store)
  await shown(host, 3)

  // Rename, archive and create, each followed by its channel event.
  write(store.channels['ws-1']![2]!, { title: 'Launch v2' })
  emit(queryClient, 'ws-1', 'channel.updated')
  await until(
    () => mapAreas(host).get('c-launch') === 'Launch v2' && listNames(host).includes('Launch v2'),
    'the rename on both surfaces'
  )
  expect(listNames(host)).toContain('Launch v2')
  expect(mapAreas(host).get('c-launch')).toBe('Launch v2')

  write(store.channels['ws-1']![1]!, { lifecycleState: 'archived' })
  emit(queryClient, 'ws-1', 'channel.archived')
  await shown(host, 2)
  expect(listNames(host)).not.toContain('Writer · Drafts')
  expect(mapAreas(host).has('c-writer-topic')).toBe(false)

  store.channels['ws-1']!.push({
    ...store.channels['ws-1']![2]!,
    id: 'c-review',
    title: 'Review',
  })
  emit(queryClient, 'ws-1', 'channel.created')
  await shown(host, 3)
  sameSet(listNames(host), mapAreas(host).values())
  expect(mapAreas(host).get('c-review')).toBe('Review')

  // A lead turn started from Agent view posts a message; its message event alone, with no timer
  // tick, puts the turn on the map.
  store.leadTurns['c-octy'] = [{ intentId: 'int-1', state: 'running', availability: 'available' }]
  emit(queryClient, 'ws-1', 'message.created')
  await until(() => sceneNode(host, 'turn:int-1') !== null, 'the lead turn on the map')

  store.leadTurns['c-octy'] = [{ intentId: 'int-1', state: 'completed', availability: 'available' }]
  emit(queryClient, 'ws-1', 'message.updated')
  await until(
    () => sceneNode(host, 'turn:int-1')?.dataset.status !== 'working',
    'the finished lead turn'
  )
  expect(sceneNode(host, 'turn:int-1')?.dataset.status).not.toBe('working')
})

test('missed events recover on resync to exactly what a fresh load shows', async () => {
  selectWorkspace('ws-1', 'c-octy')
  const store = createDurableStore()
  const live = mountVirtualView(store)
  await shown(live.host, 3)

  // Several changes whose events never arrive (a dropped stream, lost transient deltas).
  write(store.channels['ws-1']![0]!, { title: 'Daily' })
  write(store.channels['ws-1']![2]!, { lifecycleState: 'archived' })
  store.channels['ws-1']!.push({ ...store.channels['ws-1']![1]!, id: 'c-new', title: 'Notes' })
  store.leadTurns['c-octy'] = [
    { intentId: 'int-2', state: 'awaiting_input', availability: 'available' },
    { intentId: 'int-1', state: 'completed', availability: 'available' },
  ]
  // No event announced them, so nothing reads again: the check needs no wait.
  // Stale, but stale together: neither surface shows a change the other does not.
  sameSet(listNames(live.host), mapAreas(live.host).values())
  expect(mapAreas(live.host).has('c-new')).toBe(false)

  resync(live.queryClient, 'ws-1')
  await until(() => sceneNode(live.host, 'turn:int-2') !== null, 'the resynced lead turn')

  const freshRoot = document.body.appendChild(document.createElement('div'))
  mountVirtualView(store, new QueryClient(), freshRoot)
  await until(() => sceneNode(freshRoot, 'turn:int-2') !== null, 'the fresh load')
  await shown(freshRoot, 3)
  expect(listNames(live.host)).toEqual(listNames(freshRoot))
  expect(mapDigest(live.host)).toEqual(mapDigest(freshRoot))
  expect(mapAreas(live.host).get('c-octy')).toBe('Octy · Daily')
  expect(mapAreas(live.host).has('c-launch')).toBe(false)
  expect(sceneNode(live.host, 'turn:int-2')).not.toBeNull()
})

test('no message content or history lives in scene state', async () => {
  selectWorkspace('ws-1', 'c-octy')
  const store = createDurableStore()
  store.leadTurns['c-octy'] = [
    { intentId: 'int-1', state: 'running', availability: 'available', messageId: 'm-1' },
  ]
  const { host, scenes } = mountVirtualView(store)
  await until(() => sceneNode(host, 'turn:int-1') !== null, 'the running lead turn on the map')
  const sent = scenes.filter((scene) => scene !== undefined)
  expect(sent.length).toBeGreaterThan(0)
  expect(JSON.stringify(sent)).not.toContain(CANARY)
  const map = host.querySelector('[data-virtual-scene-map]')!
  expect(map.innerHTML).not.toContain(CANARY)
  // The map reads conversations and lead turns, never a transcript of its own.
  for (const scene of sent)
    for (const entity of scene!.entities) expect(entity.id).not.toMatch(/^message:/)
})

test('repeated workspace switches and remounts leave no timers, listeners, observers or nodes', async () => {
  const store = createDurableStore()
  const timers = new Set<unknown>()
  const listeners = new Map<string, number>()
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const realAdd = window.addEventListener.bind(window)
  const realRemove = window.removeEventListener.bind(window)
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    timers.add(timer)
    return timer
  }) as typeof setInterval
  globalThis.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
    timers.delete(timer)
    realClearInterval(timer)
  }) as typeof clearInterval
  window.addEventListener = ((type: string, ...rest: unknown[]) => {
    listeners.set(type, (listeners.get(type) ?? 0) + 1)
    return (realAdd as (...args: unknown[]) => void)(type, ...rest)
  }) as typeof window.addEventListener
  window.removeEventListener = ((type: string, ...rest: unknown[]) => {
    listeners.set(type, (listeners.get(type) ?? 0) - 1)
    return (realRemove as (...args: unknown[]) => void)(type, ...rest)
  }) as typeof window.removeEventListener
  try {
    const queryClient = new QueryClient()
    const nodeCounts: number[] = []
    for (let round = 0; round < 12; round++) {
      selectWorkspace(round % 2 === 0 ? 'ws-1' : 'ws-2')
      const view = mountVirtualView(store, queryClient)
      const [from, to] = round % 2 === 0 ? [3, 1] : [1, 3]
      await shown(view.host, from)
      // Switch workspaces while mounted too: the old workspace's nodes go before the new one's.
      selectWorkspace(round % 2 === 0 ? 'ws-2' : 'ws-1')
      await until(() => mapAreas(view.host).size === to, `the other workspace in round ${round}`)
      nodeCounts.push(view.host.querySelectorAll('[data-scene-entity]').length)
      view.dispose()
      mounted.splice(mounted.indexOf(view.dispose), 1)
      view.host.remove()
      expect(document.querySelectorAll('[data-scene-entity]')).toHaveLength(0)
    }
    // The scene is the size of the workspace on screen, every round.
    expect(new Set(nodeCounts).size).toBeLessThanOrEqual(2)
    expect(Math.max(...nodeCounts)).toBeLessThan(20)
    expect(timers.size).toBe(0)
    for (const [type, count] of listeners) expect([type, count]).toEqual([type, 0])
    const observed = queryClient
      .getQueryCache()
      .getAll()
      .filter((query) => query.getObserversCount() > 0)
    expect(observed.map((query) => query.queryKey)).toEqual([])
    // The map's last word on unmount is "no scene".
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    window.addEventListener = realAdd
    window.removeEventListener = realRemove
  }
})

test('the map reports where its time goes when profiling is on, and costs nothing when off', async () => {
  expect(sceneMapProfiler({ getItem: () => null })).toBeUndefined()
  expect(
    sceneMapProfiler({
      getItem: () => {
        throw new Error('blocked')
      },
    })
  ).toBeUndefined()
  const optedIn = sceneMapProfiler({
    getItem: (key) => (key === SCENE_PROFILE_STORAGE_KEY ? '1' : null),
  })
  expect(optedIn).toBeDefined()
  expect((globalThis as { adeaSceneProfile?: unknown }).adeaSceneProfile).toBe(optedIn)
  delete (globalThis as { adeaSceneProfile?: unknown }).adeaSceneProfile

  selectWorkspace('ws-1', 'c-octy')
  const store = createDurableStore()
  const profiler = createSceneProfiler()
  const { host } = mountVirtualView(store, new QueryClient(), undefined, profiler)
  await shown(host, 3)
  const phases = profiler.report().phases.map(({ phase }) => phase)
  for (const phase of [
    'conversation_list.project',
    'update.build',
    'update.layout',
    'update.apply',
    'update.create:conversation',
    'update.create:agent',
  ])
    expect(phases).toContain(phase)
  // Phase names and durations only: no workspace content.
  expect(JSON.stringify(profiler.report())).not.toContain('Launch')
})
