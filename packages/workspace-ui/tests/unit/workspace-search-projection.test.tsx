// Workspace search projections: large lists are projected in one pass, unchanged refreshes keep
// rows and folded search text, and fast typing avoids the settings scan before the debounce.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  AgentSummary,
  ArtifactSummary,
  ChannelSummary,
  MessageSummary,
  ProjectSummary,
  TaskSummary,
  WorkspaceSearchResult,
} from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { messageQueryKeys } = await import('@adea-ai/data')
const { WorkspaceSearchDialog } = await import('../../src/workspace-utility-dialogs')
const { provideAppCommands } = await import('../../src/app-commands')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  provideAppCommands(() => [])
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const WORKSPACE = 'workspace-1'
const pad = (value: number, width = 5) => String(value).padStart(width, '0')

const project = (index: number): ProjectSummary =>
  ({
    id: `project-${pad(index)}`,
    name: `Project ${pad(index)}${index % 7 === 0 ? ' needle' : ''}`,
  }) as unknown as ProjectSummary
const agent = (index: number): AgentSummary =>
  ({
    id: `agent-${pad(index)}`,
    name: `Agent ${pad(index)}${index % 11 === 0 ? ' needle' : ''}`,
    roleSummary: index % 3 === 0 ? `Role ${index % 13}` : undefined,
  }) as unknown as AgentSummary
const channel = (index: number, agents: readonly AgentSummary[]): ChannelSummary => {
  const kind = index % 3 === 0 ? 'project' : index % 3 === 1 ? 'direct_agent' : 'group'
  return {
    id: `channel-${pad(index)}`,
    title:
      kind === 'direct_agent'
        ? index % 2 === 0
          ? 'Direct conversation'
          : `Chat with ${pad(index)}`
        : `Conversation ${pad(index)}${index % 13 === 0 ? ' needle' : ''}`,
    kind,
    ...(kind === 'direct_agent' ? { agentId: agents[index % agents.length]!.id } : {}),
  } as unknown as ChannelSummary
}
const task = (index: number): TaskSummary =>
  ({
    id: `task-${pad(index)}`,
    title: `Task ${pad(index)}${index % 17 === 0 ? ' needle' : ''}`,
    objective: index % 4 === 0 ? `Objective ${pad(index)}` : undefined,
    objectiveContentRefId: index % 9 === 0 ? `objective-${index}` : undefined,
  }) as unknown as TaskSummary
const artifact = (index: number): ArtifactSummary =>
  ({
    id: `artifact-${pad(index)}`,
    filename: `file-${pad(index)}${index % 19 === 0 ? '-needle' : ''}.md`,
    mediaType: index % 2 === 0 ? 'text/markdown' : 'application/pdf',
    taskId: `task-${pad(index % 80)}`,
  }) as unknown as ArtifactSummary
const message = (channelId: string, index: number): MessageSummary =>
  ({
    artifactIds: [],
    bodyText:
      index === 0
        ? `The needle launch plan in ${channelId}`
        : `Ordinary message ${channelId}-${index}`,
    channelId,
    createdAt: `2026-12-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    deleted: false,
    id: `message-${channelId}-${index}`,
    mentions: [],
    sender: { kind: 'user', userId: 'user-1' },
    sequence: index + 1,
    updatedAt: '2026-12-01T00:00:00.000Z',
    version: 1,
    workspaceId: WORKSPACE,
  }) as unknown as MessageSummary

function makeFixture() {
  const agents = Array.from({ length: 30 }, (_, index) => agent(index))
  const channels = Array.from({ length: 90 }, (_, index) => channel(index, agents))
  return {
    agents,
    channels,
    projects: Array.from({ length: 40 }, (_, index) => project(index)),
    tasks: Array.from({ length: 80 }, (_, index) => task(index)),
    artifacts: Array.from({ length: 50 }, (_, index) => artifact(index)),
  }
}
type Fixture = ReturnType<typeof makeFixture>

const cloneAll = (fixture: Fixture, overrides?: (kind: string, index: number) => object) => ({
  agents: fixture.agents.map((item, index) => ({
    ...item,
    ...overrides?.('agent', index),
  })) as AgentSummary[],
  channels: fixture.channels.map((item, index) => ({
    ...item,
    ...overrides?.('channel', index),
  })) as ChannelSummary[],
  projects: fixture.projects.map((item, index) => ({
    ...item,
    ...overrides?.('project', index),
  })) as ProjectSummary[],
  tasks: fixture.tasks.map((item, index) => ({
    ...item,
    ...overrides?.('task', index),
  })) as TaskSummary[],
  artifacts: fixture.artifacts.map((item, index) => ({
    ...item,
    ...overrides?.('artifact', index),
  })) as ArtifactSummary[],
})

function countingList<T extends object>(items: readonly T[]) {
  let indexReads = 0
  let scanCalls = 0
  const list = new Proxy(items.slice() as T[], {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        if (/^\d+$/.test(property)) indexReads += 1
        else if (
          ['map', 'filter', 'flatMap', 'slice', 'forEach', 'find', 'findIndex'].includes(property)
        )
          scanCalls += 1
      }
      return Reflect.get(target, property, receiver)
    },
  })
  return { list, reads: () => indexReads, scans: () => scanCalls }
}

const remoteResults: readonly WorkspaceSearchResult[] = Array.from({ length: 12 }, (_, index) => ({
  id: index % 2 === 0 ? `channel-${pad(index)}` : `remote-${pad(index)}`,
  kind: index % 2 === 0 ? ('channel' as const) : ('artifact' as const),
  label: index % 2 === 0 ? 'Conversation' : `Remote needle ${pad(index)}`,
  secondary: index % 2 === 0 ? 'Conversation' : 'text/plain',
  workspaceId: WORKSPACE,
}))

const client = {
  searchWorkspace: async () => ({ results: remoteResults }),
} as unknown as AgentHqApiClient

function makeQueryClient() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  for (let channelIndex = 0; channelIndex < 10; channelIndex += 1) {
    const channelId = `channel-${pad(channelIndex)}`
    queryClient.setQueryData(messageQueryKeys.list(WORKSPACE, channelId), {
      messages: [message(channelId, 0), message(channelId, 1)],
    })
  }
  return queryClient
}

function mountWith(
  fixture: Fixture,
  queryClient: QueryClient,
  picked: string[] = [],
  channels: readonly ChannelSummary[] = fixture.channels,
  onClose: () => void = () => undefined
) {
  const [projects] = createSignal<readonly ProjectSummary[]>(fixture.projects)
  const [agents] = createSignal<readonly AgentSummary[]>(fixture.agents)
  const [tasks] = createSignal<readonly TaskSummary[]>(fixture.tasks)
  const [artifacts] = createSignal<readonly ArtifactSummary[]>(fixture.artifacts)
  const [shownChannels] = createSignal<readonly ChannelSummary[]>(channels)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={agents()}
          artifacts={artifacts()}
          channels={shownChannels()}
          client={client}
          onClose={onClose}
          online
          onSelect={(result) => picked.push(`${result.kind}:${result.id}`)}
          open
          projects={projects()}
          tasks={tasks()}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    host
  )
  flush()
  return host
}

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const optionTexts = () => options().map((option) => option.textContent ?? '')
const input = () => document.querySelector<HTMLInputElement>('input')!
const type = (value: string) => {
  const field = input()
  field.value = value
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
  flush()
}
const press = (key: string) => {
  input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  flush()
}
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 230))
  await new Promise((resolve) => setTimeout(resolve, 0))
  flush()
}

test('an unchanged refresh with fresh records reads lists once and keeps rows and selection', async () => {
  const fixture = makeFixture()
  const queryClient = makeQueryClient()
  const [projects, setProjects] = createSignal<readonly ProjectSummary[]>(fixture.projects)
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>(fixture.agents)
  const [channels, setChannels] = createSignal<readonly ChannelSummary[]>(fixture.channels)
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>(fixture.tasks)
  const [artifacts, setArtifacts] = createSignal<readonly ArtifactSummary[]>(fixture.artifacts)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={agents()}
          artifacts={artifacts()}
          channels={channels()}
          client={client}
          onClose={() => undefined}
          online
          onSelect={() => undefined}
          open
          projects={projects()}
          tasks={tasks()}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    host
  )
  flush()

  // The first screen is shown before anything is typed.
  expect(options()).toHaveLength(30)
  expect(optionTexts()[0]).toContain('Project 00000')
  press('ArrowDown')
  const selectedBefore = options().find((option) => option.getAttribute('aria-selected') === 'true')
  expect(selectedBefore?.textContent).toContain('Project 00001')
  const rowsBefore = options()
  const firstRow = rowsBefore[0]!

  const refreshed = cloneAll(fixture)
  const counted = {
    projects: countingList(refreshed.projects),
    agents: countingList(refreshed.agents),
    channels: countingList(refreshed.channels),
    tasks: countingList(refreshed.tasks),
    artifacts: countingList(refreshed.artifacts),
  }
  const totalItems =
    fixture.projects.length +
    fixture.agents.length +
    fixture.channels.length +
    fixture.tasks.length +
    fixture.artifacts.length
  const encode = spyOn(globalThis, 'encodeURIComponent')
  const fold = spyOn(String.prototype, 'normalize')
  try {
    setProjects(counted.projects.list)
    setAgents(counted.agents.list)
    setChannels(counted.channels.list)
    setTasks(counted.tasks.list)
    setArtifacts(counted.artifacts.list)
    flush()
  } finally {
    encode.mockRestore()
    fold.mockRestore()
  }

  // Every list is read once, without array scan helpers, key rebuilds or text folding.
  const reads =
    counted.projects.reads() +
    counted.agents.reads() +
    counted.channels.reads() +
    counted.tasks.reads() +
    counted.artifacts.reads()
  expect(reads).toBeLessThanOrEqual(totalItems + fixture.channels.length + fixture.agents.length)
  expect(
    counted.projects.scans() +
      counted.agents.scans() +
      counted.channels.scans() +
      counted.tasks.scans() +
      counted.artifacts.scans()
  ).toBe(0)
  expect(encode).not.toHaveBeenCalled()
  expect(fold).not.toHaveBeenCalled()
  expect(options()[0]).toBe(firstRow)
  for (const row of rowsBefore) expect(row.isConnected).toBe(true)
  expect(
    options().find((option) => option.getAttribute('aria-selected') === 'true')?.textContent
  ).toBe(selectedBefore?.textContent)
})

test('a changed record updates its label and match without remounting its row', async () => {
  const fixture = makeFixture()
  const queryClient = makeQueryClient()
  const [projects, setProjects] = createSignal<readonly ProjectSummary[]>(fixture.projects)
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>(fixture.agents)
  const [channels, setChannels] = createSignal<readonly ChannelSummary[]>(fixture.channels)
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>(fixture.tasks)
  const [artifacts, setArtifacts] = createSignal<readonly ArtifactSummary[]>(fixture.artifacts)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={agents()}
          artifacts={artifacts()}
          channels={channels()}
          client={client}
          onClose={() => undefined}
          online
          onSelect={() => undefined}
          open
          projects={projects()}
          tasks={tasks()}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    host
  )
  flush()
  type('Task 00005')
  const rowBefore = options().find((option) => option.textContent?.includes('Task 00005'))
  expect(rowBefore).toBeTruthy()

  const refreshed = cloneAll(fixture, (kind, index) =>
    kind === 'task' && index === 5 ? { title: 'Task 00005 renamed' } : {}
  )
  setProjects(refreshed.projects)
  setAgents(refreshed.agents)
  setChannels(refreshed.channels)
  setTasks(refreshed.tasks)
  setArtifacts(refreshed.artifacts)
  flush()

  const rowAfter = options().find((option) => option.textContent?.includes('Task 00005 renamed'))
  expect(rowAfter).toBeTruthy()
  expect(rowAfter).toBe(rowBefore)
  expect(rowAfter?.textContent).not.toContain('Task 00005Objective')
})

test('fast typing avoids the settings scan and a command folds once across keystrokes', async () => {
  const queryClient = makeQueryClient()
  const empty = {
    agents: [] as AgentSummary[],
    channels: [] as ChannelSummary[],
    projects: [] as ProjectSummary[],
    tasks: [] as TaskSummary[],
    artifacts: [] as ArtifactSummary[],
  }
  provideAppCommands(() => [
    {
      id: 'fixture.notes',
      name: 'Notes',
      origin: 'installed',
      commands: [{ id: 'export', title: 'Export notes', run: () => undefined }],
    } as never,
  ])
  mountWith(empty, queryClient)

  const lower = spyOn(String.prototype, 'toLowerCase')
  try {
    type('w')
  } finally {
    lower.mockRestore()
  }
  // Before the debounce matures, the settings table is not scanned for the one-letter query.
  expect(lower.mock.calls.length).toBeLessThan(100)

  type('expo')
  expect(optionTexts()[0]).toContain('Export notes')
  const fold = spyOn(String.prototype, 'normalize')
  try {
    type('expor')
  } finally {
    fold.mockRestore()
  }
  expect(optionTexts()[0]).toContain('Export notes')
  // Only the query itself is folded; the command's cached match text is reused.
  expect(fold.mock.calls.length).toBeLessThanOrEqual(1)
})

test('selection survives a refresh and Enter submits the highlighted result', async () => {
  const fixture = makeFixture()
  const queryClient = makeQueryClient()
  const picked: string[] = []
  let closed = 0
  const [projects, setProjects] = createSignal<readonly ProjectSummary[]>(fixture.projects)
  const [agents, setAgents] = createSignal<readonly AgentSummary[]>(fixture.agents)
  const [channels, setChannels] = createSignal<readonly ChannelSummary[]>(fixture.channels)
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>(fixture.tasks)
  const [artifacts, setArtifacts] = createSignal<readonly ArtifactSummary[]>(fixture.artifacts)
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={agents()}
          artifacts={artifacts()}
          channels={channels()}
          client={client}
          onClose={() => {
            closed += 1
          }}
          online
          onSelect={(result) => picked.push(`${result.kind}:${result.id}`)}
          open
          projects={projects()}
          tasks={tasks()}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    host
  )
  flush()
  type('needle')
  await settle()
  expect(options().length).toBeGreaterThan(2)
  press('ArrowDown')
  const selected = options().find((option) => option.getAttribute('aria-selected') === 'true')
  expect(selected?.textContent).toContain('Project 00000 needle')
  const selectedText = selected!.textContent

  const refreshed = cloneAll(fixture)
  setProjects(refreshed.projects)
  setAgents(refreshed.agents)
  setChannels(refreshed.channels)
  setTasks(refreshed.tasks)
  setArtifacts(refreshed.artifacts)
  flush()
  expect(
    options().find((option) => option.getAttribute('aria-selected') === 'true')?.textContent
  ).toBe(selectedText)
  press('Enter')
  expect(picked).toEqual(['project:project-00000'])
  expect(closed).toBe(1)
})

test('an artifact keeps its row while a refreshed association selects the new task', async () => {
  const original = artifact(1)
  const [artifacts, setArtifacts] = createSignal<readonly ArtifactSummary[]>([original])
  const picked: Array<{ id: string; taskId: string | undefined }> = []
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <QueryClientProvider client={makeQueryClient()}>
        <WorkspaceSearchDialog
          agents={[]}
          artifacts={artifacts()}
          channels={[]}
          client={client}
          onClose={() => undefined}
          online={false}
          onSelect={(result) => {
            if (result.kind === 'artifact') picked.push({ id: result.id, taskId: result.taskId })
          }}
          open
          projects={[]}
          tasks={[]}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    host
  )
  flush()
  type(original.filename)
  await settle()
  const row = options().find((option) => option.textContent?.includes(original.filename))!
  expect(row).toBeDefined()
  setArtifacts([{ ...original, taskId: 'task-after-refresh' }])
  flush()
  expect(options().find((option) => option.textContent?.includes(original.filename))).toBe(row)
  press('Enter')
  expect(picked).toEqual([{ id: original.id, taskId: 'task-after-refresh' }])
})
