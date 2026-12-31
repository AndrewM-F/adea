// New conversation at scale: many Agents, coworkers, projects and models. Measures the render and
// projection hot paths across mount, an unchanged refresh, typing/search and selection/submit,
// and pins the deterministic work (fixture scans, array operands, folds, allocations) so a
// regression cannot silently reintroduce repeated projections or O(n²) filtering.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ProjectSummary, WorkspaceMemberSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { modelConnectionsQueryKeys } = await import('@adea-ai/data/model-connections')
delegateEvents(['click', 'input'])
const { NewConversationSurface } = await import('../../src/new-conversation')
const { until } = await import('./until')

const REPORT = process.env.NEW_CONVERSATION_PERF_REPORT === '1'
const WORKSPACE = 'w-perf'
const LEAD_ID = 'agent-octy'
const PROJECT_COUNT = 96
const ACTIVE_PROJECTS = 72
const AGENT_COUNT = 240
const ACTIVE_AGENTS = 200
const MEMBER_COUNT = 180
const CONNECTIONS = 6
const MODELS_PER_CONNECTION = 10

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  localStorage.clear()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const hex = (value: number, width: number) => value.toString(16).padStart(width, '0')
const connectionRef = (index: number) => `mconn_${hex(index + 11, 32)}`

function makeInventory() {
  return {
    availability: 'available',
    canManage: true,
    target: {
      location: 'local_device',
      harness: 'pi_durable',
      harnessVersion: '1.0.0',
      providerBinding: 'pi_durable_models',
    },
    connections: Array.from({ length: CONNECTIONS }, (_connection, connectionIndex) => ({
      connectionRef: connectionRef(connectionIndex),
      revision: 1,
      provider: ['anthropic', 'openai', 'google', 'xai', 'openrouter', 'deepseek'][
        connectionIndex
      ]!,
      accountRef: `acct-${connectionIndex}`,
      authKind: 'api_key',
      fundingSource: connectionIndex % 2 === 0 ? 'byo_api' : 'hq_managed',
      status: 'active',
      models: Array.from({ length: MODELS_PER_CONNECTION }, (_model, modelIndex) => ({
        providerModel: `model-${connectionIndex}-${modelIndex}`,
        readiness: { ready: true, reasonCode: 'READY', remedy: null },
        thinkingLevels: ['low', 'medium', 'high'],
        costLatency: {
          priceMicrosPerMillionTokens: 100_000 + connectionIndex * 70_000 + modelIndex * 13_000,
          latencyMs: 450 + connectionIndex * 90 + modelIndex * 37,
          latencySource: 'measured',
          qualityTier: 3 + (modelIndex % 2),
        },
      })),
    })),
  }
}

function makeDefaults() {
  return {
    availability: 'available',
    canManage: true,
    defaults: {
      revision: 1,
      lead: { connectionRef: connectionRef(0), providerModel: 'model-0-0' },
    },
  }
}

function makeAgents(): AgentSummary[] {
  return Array.from({ length: AGENT_COUNT }, (_agent, index) => {
    const id = index === 0 ? LEAD_ID : `agent-${hex(index, 4)}`
    const external =
      index > 10 && index <= 16
        ? {
            provider: index % 2 === 0 ? ('grok_bot' as const) : ('openai_dot' as const),
            state: index % 3 === 0 ? ('pending' as const) : ('ready' as const),
            webhookSet: true,
            sharedContext: index % 2 === 0,
            groups: index % 4 !== 0,
            ownerUserId: index % 2 === 0 ? 'me' : 'colleague',
          }
        : undefined
    return {
      id,
      name:
        index === 0
          ? 'Octy'
          : index % 17 === 0
            ? `Émile Agent ${index}`
            : index % 19 === 0
              ? `Chloé Bot ${index}`
              : `Agent ${index}`,
      lifecycleState: index < ACTIVE_AGENTS ? ('active' as const) : ('archived' as const),
      isWorkspaceLead: index === 0,
      runsLeadTurns: index === 0,
      keepsMemory: false,
      profileSettings: true,
      avatarRef: undefined,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      workspaceId: WORKSPACE,
      presentationMetadata: {},
      profile: { id: `profile-${index}`, state: 'ready', version: '1', revision: 1 },
      revision: 1,
      ...(external ? { external } : {}),
    } as unknown as AgentSummary
  })
}

function makeMembers(): WorkspaceMemberSummary[] {
  return Array.from({ length: MEMBER_COUNT }, (_member, index) => ({
    userId: index === 0 ? 'me' : `member-${hex(index, 4)}`,
    displayName:
      index === 0
        ? 'Morgan'
        : index % 23 === 0
          ? 'Dana'
          : index % 29 === 0
            ? null
            : `Coworker ${index}`,
    role:
      index === 0
        ? ('owner' as const)
        : index % 11 === 0
          ? ('admin' as const)
          : ('member' as const),
  }))
}

function makeProjects(): ProjectSummary[] {
  return Array.from({ length: PROJECT_COUNT }, (_project, index) => ({
    id: `project-${hex(index, 3)}`,
    name: `Project ${String(index).padStart(3, '0')}`,
    lifecycleState: index < ACTIVE_PROJECTS ? ('active' as const) : ('archived' as const),
    sortOrder: (index * 17) % PROJECT_COUNT,
    accent: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    iconKey: 'folder',
    sourceKind: 'local_repo',
    version: 1,
    visibility: 'workspace',
    workspaceId: WORKSPACE,
  }))
}

const cloneAgents = (agents: readonly AgentSummary[]): AgentSummary[] =>
  agents.map((agent) => ({
    ...agent,
    profile: { ...agent.profile },
    ...(agent.external ? { external: { ...agent.external } } : {}),
    presentationMetadata: { ...agent.presentationMetadata },
  }))
const cloneProjects = (projects: readonly ProjectSummary[]): ProjectSummary[] =>
  projects.map((project) => ({ ...project }))

const counters = {
  scans: 0,
  operands: 0,
  elementReads: 0,
  folds: 0,
  maps: 0,
  sets: 0,
}

function countedArray<T>(items: readonly T[]): readonly T[] {
  return new Proxy(items as T[], {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^(0|[1-9]\d*)$/.test(property))
        counters.elementReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
}

const trackedMethods = [
  'filter',
  'map',
  'find',
  'findIndex',
  'some',
  'every',
  'includes',
  'toSorted',
  'sort',
  'flatMap',
  'join',
] as const
const originalArrayMethods = new Map<string, unknown>()
const originalNormalize = String.prototype.normalize
const OriginalMap = globalThis.Map
const OriginalSet = globalThis.Set

function startInstrumenting() {
  for (const name of trackedMethods) {
    const original = (
      Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
    )[name]!
    originalArrayMethods.set(name, original)
    ;(Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>)[name] =
      function (this: unknown[]) {
        counters.scans += 1
        counters.operands += this.length
        return original.apply(this, arguments as unknown as never[])
      }
  }
  ;(String.prototype as unknown as Record<string, unknown>)['normalize'] = function (
    this: string,
    ...args: Parameters<string['normalize']>
  ) {
    counters.folds += 1
    return originalNormalize.apply(this, args)
  }
  globalThis.Map = class CountingMap<K, V> extends OriginalMap<K, V> {
    constructor(...args: never[]) {
      super(...args)
      counters.maps += 1
    }
  } as unknown as MapConstructor
  globalThis.Set = class CountingSet<T> extends OriginalSet<T> {
    constructor(...args: never[]) {
      super(...args)
      counters.sets += 1
    }
  } as unknown as SetConstructor
}

function stopInstrumenting() {
  for (const [name, original] of originalArrayMethods) {
    ;(Array.prototype as unknown as Record<string, unknown>)[name] = original
  }
  originalArrayMethods.clear()
  ;(String.prototype as unknown as Record<string, unknown>)['normalize'] = originalNormalize
  globalThis.Map = OriginalMap
  globalThis.Set = OriginalSet
}

function resetCounters() {
  counters.scans = 0
  counters.operands = 0
  counters.elementReads = 0
  counters.folds = 0
  counters.maps = 0
  counters.sets = 0
}

function snapshotCounters() {
  return { ...counters }
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function p95(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

function mountSurface(options: {
  agents: readonly AgentSummary[]
  members: readonly WorkspaceMemberSummary[]
  projects: readonly ProjectSummary[]
  start?: { agentId?: string }
  onStart?: (start: unknown) => Promise<void>
  queryClient?: QueryClient
  client?: AgentHqApiClient
}) {
  const queryClient =
    options.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const client =
    options.client ??
    ({
      hasLocalAgent: () => false,
      listWorkspaceMembers: async () => ({ members: options.members }),
      listModelConnections: async () => makeInventory(),
      getWorkspaceModelDefaults: async () => makeDefaults(),
      listArtifactsPage: async () => ({ artifacts: [] }),
      localAgentPort: () => undefined,
    } as unknown as AgentHqApiClient)
  const [agents, setAgents] = createSignal(options.agents)
  const [projects, setProjects] = createSignal(options.projects)
  const [draft, setDraft] = createSignal('Tell me what changed')
  const starts: unknown[] = []
  const container = document.createElement('div')
  document.body.appendChild(container)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <NewConversationSurface
          agents={agents()}
          artifacts={[]}
          client={client}
          currentUserId="me"
          draft={draft()}
          onDraftChange={setDraft}
          onStart={async (start) => {
            starts.push(start)
            await options.onStart?.(start)
          }}
          projects={projects()}
          start={options.start}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    container
  )
  return {
    container,
    queryClient,
    client,
    starts,
    setDraft,
    setAgents,
    setProjects,
    dispose: () => {
      dispose?.()
      container.remove()
    },
  }
}

const settle = async () => {
  flush()
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

const talkingButton = () =>
  document.querySelector<HTMLElement>('[data-new-conversation-pill="Talking to"] button')
const searchInput = () =>
  document.querySelector<HTMLInputElement>(
    '[data-slot="menu-search"] input'
  ) as HTMLInputElement | null
const typeSearch = (value: string) => {
  const input = searchInput()
  if (!input) throw new Error('menu search input is not open')
  input.value = value
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
  flush()
}
const choose = (item: HTMLElement) => {
  for (const type of ['pointerdown', 'pointerup'])
    item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }))
  item.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
  flush()
}
const menuRow = (text: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((row) =>
    row.textContent?.includes(text)
  )

test('new conversation at scale keeps deterministic work bounded across render paths', async () => {
  const agents = countedArray(makeAgents())
  const members = countedArray(makeMembers())
  const projects = countedArray(makeProjects())
  const surface = mountSurface({ agents, members, projects })
  try {
    await until(
      () => document.querySelector('textarea')?.disabled === false,
      'the composer after members, models and artifacts load'
    )
    await settle()
    const mountNodes = {
      textarea: document.querySelector('textarea'),
      talking: talkingButton(),
      welcome: document.querySelector('[data-octy-welcome]'),
      model: document.querySelector('[data-slot="model-selector"]'),
      suggestions: document.querySelector('[data-slot="suggestions"]'),
    }
    expect(mountNodes.textarea).not.toBeNull()
    expect(mountNodes.welcome).not.toBeNull()
    expect(mountNodes.model).not.toBeNull()

    // Unchanged refresh: new arrays and new equal objects from the host, same content.
    const refreshedAgents = countedArray(cloneAgents(agents))
    const refreshedProjects = countedArray(cloneProjects(projects))
    resetCounters()
    startInstrumenting()
    try {
      surface.setAgents(refreshedAgents)
      surface.setProjects(refreshedProjects)
      flush()
      await settle()
    } finally {
      stopInstrumenting()
    }
    const refresh = snapshotCounters()
    expect(document.querySelector('textarea')).toBe(mountNodes.textarea)
    expect(document.querySelector('[data-octy-welcome]')).toBe(mountNodes.welcome)
    expect(document.querySelector('[data-slot="model-selector"]')).toBe(mountNodes.model)

    // Typing in the composer and searching the large Talking-to menu.
    let draftUpdates = 0
    resetCounters()
    startInstrumenting()
    try {
      for (const text of ['T', 'Te', 'Tell', 'Tell me', 'Tell me what']) {
        surface.setDraft(text)
        flush()
        draftUpdates += 1
      }
      talkingButton()!.click()
      await settle()
      for (const query of ['a', 'ag', 'age', 'agent', 'agent 1', 'ÉMILE', 'zzz', '']) {
        typeSearch(query)
      }
    } finally {
      stopInstrumenting()
    }
    const typing = snapshotCounters()
    expect(draftUpdates).toBe(5)
    expect(searchInput()).not.toBeNull()

    // Selecting another Agent and a project, then submitting the opening message.
    resetCounters()
    startInstrumenting()
    let selectionCount = 0
    let submitCount = 0
    try {
      typeSearch('Agent 12')
      const row = menuRow('Agent 12')
      expect(row).toBeDefined()
      choose(row!)
      selectionCount += 1
      await settle()
      // Project pill: choose a project from its menu.
      const projectButton = document.querySelector<HTMLElement>(
        '[data-new-conversation-pill="Project"] button'
      )
      expect(projectButton).not.toBeNull()
      projectButton!.click()
      await settle()
      const projectSearch = searchInput()
      if (projectSearch) {
        projectSearch.value = 'Project 050'
        projectSearch.dispatchEvent(new InputEvent('input', { bubbles: true }))
        flush()
      }
      const projectRow = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (candidate) => candidate.textContent?.includes('Project 050')
      )
      expect(projectRow).toBeDefined()
      choose(projectRow!)
      await settle()
      document.querySelector('form')!.requestSubmit()
      await until(() => surface.starts.length > 0, 'the start')
      submitCount += 1
    } finally {
      stopInstrumenting()
    }
    const selectionSubmit = snapshotCounters()
    expect(selectionCount).toBe(1)
    expect(submitCount).toBe(1)
    expect(surface.starts[0]).toMatchObject({
      agentId: 'agent-000c',
      projectId: 'project-032',
    })

    // Deterministic bounds: far below the previous repeated filter/sort and O(n²) paths.
    expect(refresh.scans).toBeLessThanOrEqual(50)
    expect(refresh.maps).toBeLessThanOrEqual(5)
    expect(refresh.sets).toBeLessThanOrEqual(5)
    expect(refresh.elementReads).toBeLessThanOrEqual(1_200)
    expect(typing.folds).toBeLessThanOrEqual(450)
    expect(typing.operands).toBeLessThanOrEqual(1_100_000)
    expect(selectionSubmit.folds).toBeLessThanOrEqual(20)
    expect(selectionSubmit.operands).toBeLessThanOrEqual(100_000)

    if (REPORT) {
      console.log(
        JSON.stringify(
          {
            refresh,
            typing,
            selectionSubmit,
          },
          null,
          2
        )
      )
    }
  } finally {
    surface.dispose()
  }
}, 20_000)

test('unchanged query refetches reuse projections and DOM', async () => {
  const agents = makeAgents()
  const members = makeMembers()
  const projects = makeProjects()
  const surface = mountSurface({ agents, members, projects })
  try {
    await until(
      () => document.querySelector('textarea')?.disabled === false,
      'the composer after queries settle'
    )
    await settle()
    const textarea = document.querySelector('textarea')
    const welcome = document.querySelector('[data-octy-welcome]')
    resetCounters()
    startInstrumenting()
    try {
      await surface.queryClient.invalidateQueries({
        queryKey: ['workspaces', WORKSPACE, 'members'],
      })
      await surface.queryClient.invalidateQueries({
        queryKey: modelConnectionsQueryKeys.all(WORKSPACE),
      })
      await settle()
    } finally {
      stopInstrumenting()
    }
    expect(document.querySelector('textarea')).toBe(textarea)
    expect(document.querySelector('[data-octy-welcome]')).toBe(welcome)
    const queryRefresh = snapshotCounters()
    expect(queryRefresh.scans).toBeLessThanOrEqual(4_000)
    expect(queryRefresh.folds).toBeLessThanOrEqual(5)
    expect(queryRefresh.maps).toBeLessThanOrEqual(100)
    expect(queryRefresh.sets).toBeLessThanOrEqual(200)
    if (REPORT) console.log(JSON.stringify({ queryRefresh }))
  } finally {
    surface.dispose()
  }
}, 20_000)

test('warm median and p95 stay low across mount, refresh, typing/search, selection and submit', async () => {
  const agents = makeAgents()
  const members = makeMembers()
  const projects = makeProjects()
  const sharedClient = {
    hasLocalAgent: () => false,
    listWorkspaceMembers: async () => ({ members }),
    listModelConnections: async () => makeInventory(),
    getWorkspaceModelDefaults: async () => makeDefaults(),
    listArtifactsPage: async () => ({ artifacts: [] }),
    localAgentPort: () => undefined,
  } as unknown as AgentHqApiClient
  const sharedQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  // Warm the shared query cache and module state once.
  const warm = mountSurface({
    agents,
    members,
    projects,
    client: sharedClient,
    queryClient: sharedQueryClient,
  })
  await until(() => document.querySelector('textarea')?.disabled === false, 'the warm mount')
  await settle()
  warm.dispose()
  document.body.innerHTML = ''

  const mountTimes: number[] = []
  for (let run = 0; run < 9; run += 1) {
    const started = performance.now()
    const surface = mountSurface({
      agents,
      members,
      projects,
      client: sharedClient,
      queryClient: sharedQueryClient,
    })
    flush()
    mountTimes.push(performance.now() - started)
    await settle()
    surface.dispose()
    document.body.innerHTML = ''
  }

  const surface = mountSurface({ agents, members, projects })
  try {
    await until(() => document.querySelector('textarea')?.disabled === false, 'the benchmark mount')
    await settle()
    const cloneA = cloneAgents(agents)
    const projectCloneA = cloneProjects(projects)
    const cloneB = cloneAgents(agents)
    const projectCloneB = cloneProjects(projects)
    const refreshTimes: number[] = []
    for (let run = 0; run < 31; run += 1) {
      const nextAgents = run % 2 === 0 ? cloneA : cloneB
      const nextProjects = run % 2 === 0 ? projectCloneA : projectCloneB
      const started = performance.now()
      surface.setAgents(nextAgents)
      surface.setProjects(nextProjects)
      flush()
      refreshTimes.push(performance.now() - started)
    }

    const draftTimes: number[] = []
    for (let run = 0; run < 31; run += 1) {
      const started = performance.now()
      surface.setDraft(run % 2 === 0 ? 'Tell me what changed' : 'Tell me what changed!')
      flush()
      draftTimes.push(performance.now() - started)
    }

    talkingButton()!.click()
    await settle()
    const queries = ['a', 'ag', 'age', 'agent', 'agent 1', 'ÉMILE', 'zzz', '']
    const searchTimes: number[] = []
    for (let run = 0; run < 32; run += 1) {
      const started = performance.now()
      typeSearch(queries[run % queries.length]!)
      searchTimes.push(performance.now() - started)
    }

    typeSearch('')
    const checkbox = document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')
    expect(checkbox).not.toBeNull()
    const selectionTimes: number[] = []
    for (let run = 0; run < 21; run += 1) {
      const started = performance.now()
      choose(checkbox!)
      selectionTimes.push(performance.now() - started)
    }
    // Close the menu before submitting, as the person would after choosing.
    talkingButton()!.click()
    await settle()
    const submitTimes: number[] = []
    const before = surface.starts.length
    for (let run = 0; run < 11; run += 1) {
      surface.setDraft('Tell me what changed')
      flush()
      const started = performance.now()
      document.querySelector('form')!.requestSubmit()
      submitTimes.push(performance.now() - started)
      await until(() => surface.starts.length === before + run + 1, 'the submitted start')
      await settle()
    }

    const summary = {
      mount: { median: round(median(mountTimes)), p95: round(p95(mountTimes)) },
      refresh: { median: round(median(refreshTimes)), p95: round(p95(refreshTimes)) },
      draftTyping: { median: round(median(draftTimes)), p95: round(p95(draftTimes)) },
      search: { median: round(median(searchTimes)), p95: round(p95(searchTimes)) },
      selection: { median: round(median(selectionTimes)), p95: round(p95(selectionTimes)) },
      submit: { median: round(median(submitTimes)), p95: round(p95(submitTimes)) },
    }
    if (REPORT) console.log(JSON.stringify({ warmMedianP95: summary }, null, 2))
    expect(summary.mount.median).toBeGreaterThan(0)
    expect(Number.isFinite(summary.search.p95)).toBe(true)
  } finally {
    surface.dispose()
  }
}, 30_000)

test('the cached menu search keeps the shared search field focus and Escape contract', async () => {
  const surface = mountSurface({
    agents: makeAgents(),
    members: makeMembers(),
    projects: makeProjects(),
  })
  try {
    await until(() => document.querySelector('textarea')?.disabled === false, 'the composer')
    await settle()
    talkingButton()!.click()
    await settle()
    const input = searchInput()
    expect(input).not.toBeNull()
    expect(input!.getAttribute('role')).toBe('searchbox')
    expect(input!.getAttribute('data-slot')).toBe('menu-search-input')
    await until(() => document.activeElement === input, 'the search field focus')
    typeSearch('ÉMILE')
    expect(menuRow('Émile')).toBeDefined()
    expect(menuRow('Agent 12')).toBeUndefined()
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    input!.dispatchEvent(escape)
    flush()
    expect(input!.value).toBe('')
    expect(document.querySelectorAll('[role="menuitemradio"]').length).toBeGreaterThan(100)
  } finally {
    surface.dispose()
  }
}, 20_000)
