import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { AgentResults } = await import('../../src/agent-results')
const model = await import('../../src/agent-results-model')
type ArtifactSummary = import('@adea-ai/types').ArtifactSummary
type TaskSummary = import('@adea-ai/types').TaskSummary
type Port = import('../../src/agent-results').AgentResultsPort
type Agent = import('../../src/agent-results-model').ResultsAgent

let dispose: (() => void) | undefined
afterEach(() => {
  clearRecordedToasts()
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})
const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const text = () => document.body.textContent ?? ''
const titles = () =>
  [...document.querySelectorAll('[data-result-title]')].map((node) => node.textContent)

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CHANNEL = 'channel-octy'
const OCTY: Agent = { id: 'agent-octy', name: 'Octy' }
const SCOUT: Agent = { id: 'agent-scout', name: 'Scout' }
const NOW = new Date('2026-12-19T15:00:00Z')

let ids = 0
const uuid = () => {
  ids += 1
  return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`
}

const task = (overrides: Partial<TaskSummary> = {}): TaskSummary => ({
  agentId: OCTY.id,
  artifactRefs: [],
  conversation: {},
  createdAt: '2026-12-18T10:00:00Z',
  creator: { kind: 'user', userId: 'user-1' },
  dependencyIds: [],
  id: uuid(),
  kind: 'agent',
  lifecycleState: 'completed',
  priority: 'normal',
  title: 'Research Stripe webhook migration',
  updatedAt: '2026-12-18T12:00:00Z',
  version: 1,
  workspaceId: WORKSPACE,
  ...overrides,
})

const artifact = (overrides: Partial<ArtifactSummary> = {}): ArtifactSummary => {
  const id = overrides.id ?? uuid()
  return {
    agentId: OCTY.id,
    availability: 'available',
    checksumSha256: 'a'.repeat(64),
    createdAt: '2026-12-18T11:00:00Z',
    deletionState: 'active',
    filename: 'Stripe webhook migration notes.md',
    id,
    location: { type: 'object_store', reference: `store/${id}` },
    mediaType: 'text/markdown',
    owner: { kind: 'user', userId: 'user-1' },
    provenance: {},
    retentionPolicy: 'standard',
    sensitivity: 'workspace',
    sizeBytes: 1200,
    sourceArtifactRef: `run:${id}`,
    sourcePrincipal: { kind: 'agent', agentId: OCTY.id },
    updatedAt: '2026-12-18T11:00:00Z',
    version: 1,
    workspaceId: WORKSPACE,
    ...overrides,
  }
}

const build = (
  artifacts: readonly ArtifactSummary[],
  tasks: readonly TaskSummary[],
  agent: Agent = OCTY
) =>
  model.buildAgentResults({ workspaceId: WORKSPACE, agent, channelId: CHANNEL, artifacts, tasks })

// ---- Scoping ------------------------------------------------------------------------------------

test('only the shown agent’s results in the shown workspace count', () => {
  const mine = task()
  const fromConversation = task({ agentId: undefined, conversation: { channelId: CHANNEL } })
  const scouts = task({ agentId: SCOUT.id, title: 'Scout work' })
  const elsewhere = task({ workspaceId: OTHER_WORKSPACE })
  const results = build(
    [
      artifact({ taskId: mine.id, filename: 'mine.md' }),
      artifact({ taskId: fromConversation.id, agentId: undefined, filename: 'spun-off.md' }),
      artifact({
        taskId: scouts.id,
        agentId: SCOUT.id,
        sourcePrincipal: { kind: 'agent', agentId: SCOUT.id },
        filename: 'scout.md',
      }),
      artifact({ workspaceId: OTHER_WORKSPACE, filename: 'other-workspace.md' }),
      artifact({ taskId: elsewhere.id, filename: 'other-workspace-task.md' }),
      artifact({ filename: 'chat.md' }),
    ],
    [mine, fromConversation, scouts, elsewhere]
  )
  expect(results.map((result) => result.title).toSorted()).toEqual([
    'chat.md',
    'mine.md',
    'spun-off.md',
  ])
  const chat = results.find((result) => result.title === 'chat.md')
  expect(chat?.source).toEqual({ kind: 'conversation', channelId: CHANNEL, title: 'Octy' })
  expect(results.find((result) => result.title === 'mine.md')?.source).toEqual({
    kind: 'task',
    taskId: mine.id,
    title: mine.title,
  })
  // The other agent sees its own and nothing of Octy's.
  expect(
    build([artifact({ filename: 'octy.md' })], [mine, scouts], SCOUT).map((r) => r.title)
  ).toEqual([])
})

test('a scope key changes with the workspace, agent and conversation', () => {
  const key = model.resultsScopeKey(WORKSPACE, OCTY, CHANNEL)
  expect(model.resultsScopeKey(OTHER_WORKSPACE, OCTY, CHANNEL)).not.toBe(key)
  expect(model.resultsScopeKey(WORKSPACE, SCOUT, CHANNEL)).not.toBe(key)
  expect(model.resultsScopeKey(WORKSPACE, OCTY, 'other')).not.toBe(key)
  expect(model.resultsScopeKey(WORKSPACE, undefined, CHANNEL)).toBeUndefined()
  expect(model.resultsScopeKey(undefined, OCTY, CHANNEL)).toBeUndefined()
})

// ---- Dedupe -------------------------------------------------------------------------------------

test('each result shows once: versions, repeated references and links', () => {
  const id = uuid()
  const firstTask = task({
    updatedAt: '2026-12-17T09:00:00Z',
    artifactRefs: [id, 'https://gitlab.com/adea-ai/ade/adea/-/merge_requests/1888/'],
  })
  const later = task({
    title: 'Fix flaky e2e on main',
    updatedAt: '2026-12-18T09:00:00Z',
    artifactRefs: [
      id,
      'https://gitlab.com/adea-ai/ade/adea/-/merge_requests/1888',
      'https://files.example.com/deck.pdf',
    ],
  })
  const results = build(
    [
      artifact({ id, version: 1, filename: 'notes v1.md' }),
      artifact({ id, version: 2, filename: 'notes v2.md' }),
      artifact({ id, version: 1, filename: 'notes v1.md' }),
      artifact({
        filename: 'deck.pdf',
        mediaType: 'application/pdf',
        location: { type: 'object_store', reference: 'https://files.example.com/deck.pdf' },
      }),
    ],
    [firstTask, later]
  )
  expect(results.map((result) => result.title).toSorted()).toEqual([
    'adea !1888',
    'deck.pdf',
    'notes v2.md',
  ])
  expect(new Set(results.map((result) => result.key)).size).toBe(results.length)
  const mergeRequest = results.find((result) => result.title === 'adea !1888')
  expect(mergeRequest?.kind.label).toBe('Merge request')
  // Listed by both Tasks: the newest one is its source.
  expect(mergeRequest?.source).toMatchObject({ kind: 'task', taskId: later.id })
  expect(results.find((result) => result.title === 'notes v2.md')?.source).toMatchObject({
    taskId: later.id,
  })
  const deck = results.find((result) => result.title === 'deck.pdf')
  expect(deck?.href).toBe('https://files.example.com/deck.pdf')
  expect(deck?.download).toBe('deck.pdf')
})

// ---- Authorization ------------------------------------------------------------------------------

test('only what the viewer may read: hidden Tasks, deleted and unavailable artifacts stay out', () => {
  const visible = task()
  const results = build(
    [
      // Its Task is not in the viewer's list (a hidden project's): hidden with it.
      artifact({ taskId: uuid(), filename: 'hidden-task.md' }),
      artifact({ deletionState: 'deleted', filename: 'deleted.md' }),
      artifact({ availability: 'quarantined', filename: 'quarantined.md' }),
      artifact({ availability: 'pending', filename: 'pending.md' }),
      // A person's own upload is not something the agent produced...
      artifact({
        taskId: visible.id,
        agentId: undefined,
        sourcePrincipal: { kind: 'user', userId: 'user-1' },
        filename: 'upload.png',
      }),
      artifact({ taskId: visible.id, filename: 'answer.md' }),
    ],
    [visible]
  )
  expect(results.map((result) => result.title)).toEqual(['answer.md'])
  // ...unless the Task lists it as its result.
  const listed = artifact({
    agentId: undefined,
    sourcePrincipal: { kind: 'user', userId: 'user-1' },
    filename: 'listed.png',
    mediaType: 'image/png',
  })
  expect(
    build([listed], [{ ...visible, artifactRefs: [listed.id] }]).map((result) => result.title)
  ).toEqual(['listed.png'])
  // Only https addresses open; anything else is not a link.
  const odd = task({ artifactRefs: ['javascript:alert(1)', 'http://plain.example.com/a', 'x'] })
  expect(build([], [odd])).toEqual([])
  expect(
    build(
      [artifact({ location: { type: 'object_store', reference: 'file:///etc/passwd' } })],
      []
    )[0]?.href
  ).toBeUndefined()
})

test('artifact ids a Task names but no page returned are read by id, for the agent’s Tasks only', () => {
  const named = uuid()
  const known = artifact()
  const mine = task({ artifactRefs: [named, known.id, 'https://example.com/x', 'not-an-id'] })
  const scouts = task({ agentId: SCOUT.id, artifactRefs: [uuid()] })
  expect(
    model.unresolvedArtifactRefs({
      workspaceId: WORKSPACE,
      agent: OCTY,
      channelId: CHANNEL,
      artifacts: [known],
      tasks: [mine, scouts],
      limit: 200,
    })
  ).toEqual([named])
})

// ---- Kinds, filters and dates -------------------------------------------------------------------

test('kinds come from the media type, then the name; links from their address', () => {
  const kind = (mediaType: string, filename = 'x') =>
    model.artifactKind({ mediaType, filename }).label
  expect(kind('image/png')).toBe('Image')
  expect(kind('text/csv')).toBe('Spreadsheet')
  expect(kind('application/vnd.openxmlformats-officedocument.presentationml.presentation')).toBe(
    'Slides'
  )
  expect(kind('application/pdf')).toBe('Document')
  expect(kind('text/plain', 'fix.ts')).toBe('Code')
  expect(kind('application/octet-stream', 'q4.xlsx')).toBe('Spreadsheet')
  expect(kind('application/octet-stream', 'blob')).toBe('File')
  expect(model.linkResult('https://github.com/acme/app/pull/12').title).toBe('app #12')
  expect(model.linkResult('https://docs.google.com/spreadsheets/d/1/edit').kind.label).toBe(
    'Spreadsheet'
  )
})

test('search, kind and project narrow the list; This week and Earlier split it', () => {
  const inProject = task({ projectId: 'project-a', title: 'Draft the launch deck' })
  const results = build(
    [
      artifact({
        filename: 'Adea launch deck.pptx',
        mediaType: 'application/vnd.ms-powerpoint',
        taskId: inProject.id,
        createdAt: '2026-12-11T10:00:00Z',
      }),
      artifact({
        filename: 'wireframes.png',
        mediaType: 'image/png',
        createdAt: '2026-12-19T14:58:00Z',
      }),
    ],
    [inProject]
  )
  const filter = (over: Partial<import('../../src/agent-results-model').ResultsFilter>) =>
    model
      .filterResults(results, { query: '', group: 'all', projectId: 'all', ...over })
      .map((result) => result.title)
  expect(filter({ query: 'LAUNCH' })).toEqual(['Adea launch deck.pptx'])
  expect(filter({ query: 'LÁUNCH' })).toEqual(['Adea launch deck.pptx'])
  expect(filter({ query: 'draft deck' })).toEqual(['Adea launch deck.pptx'])
  expect(filter({ group: 'designs' })).toEqual(['wireframes.png'])
  expect(filter({ projectId: 'project-a' })).toEqual(['Adea launch deck.pptx'])
  const week = model.groupResultsByWeek(results, NOW)
  expect(week.thisWeek.map((result) => result.title)).toEqual(['wireframes.png'])
  expect(week.earlier.map((result) => result.title)).toEqual(['Adea launch deck.pptx'])
  expect(model.resultAge('2026-12-19T14:58:00Z', NOW)).toBe('2m')
  expect(model.resultAge('2026-12-18T15:00:00Z', NOW)).toBe('1d')
  expect(model.resultAge('2026-12-11T10:00:00Z', NOW)).toBe('Dec 11')
  expect(model.presentGroups(results)).toEqual(['documents', 'designs'])
})

// ---- Panel --------------------------------------------------------------------------------------

function port(
  data: Readonly<{ artifacts?: ArtifactSummary[]; tasks?: TaskSummary[] }>,
  calls: string[] = []
): Port {
  return {
    listArtifactsPage: async (workspaceId) => {
      calls.push(`artifacts:${workspaceId}`)
      return {
        artifacts: (data.artifacts ?? []).filter((entry) => entry.workspaceId === workspaceId),
      }
    },
    listTasks: async (workspaceId) => {
      calls.push(`tasks:${workspaceId}`)
      return (data.tasks ?? []).filter((entry) => entry.workspaceId === workspaceId)
    },
    listProjects: async () => [],
  }
}

test('rows show the title, kind and source; they open, download and jump back', async () => {
  const research = task()
  const opened: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentResults
        port={port({
          tasks: [research],
          artifacts: [
            artifact({ taskId: research.id, filename: 'Stripe webhook migration notes.md' }),
            artifact({
              filename: 'Q4 usage by workspace.csv',
              mediaType: 'text/csv',
              location: { type: 'object_store', reference: 'https://files.example.com/q4.csv' },
            }),
          ],
        })}
        workspaceId={WORKSPACE}
        agent={OCTY}
        channelId={CHANNEL}
        onOpenTask={(id) => opened.push(`task:${id}`)}
        onOpenConversation={(id) => opened.push(`conversation:${id}`)}
      />
    ),
    root
  )
  await settle()
  expect(text()).toContain('Document · from Research Stripe webhook migration')
  expect(text()).toContain('Spreadsheet · from your conversation with Octy')
  const notes = document.querySelector<HTMLElement>(
    `[data-result-key^="artifact:"] button[title="Stripe webhook migration notes.md"]`
  )!
  notes.click()
  expect(opened).toEqual([`task:${research.id}`])
  const open = document.querySelector<HTMLAnchorElement>('[data-result-open]')!
  expect(open.getAttribute('href')).toBe('https://files.example.com/q4.csv')
  expect(open.getAttribute('target')).toBe('_blank')
  const download = document.querySelector<HTMLAnchorElement>('[data-result-download]')!
  expect(download.getAttribute('download')).toBe('Q4 usage by workspace.csv')
  const jump = document.querySelector<HTMLElement>('[data-result-jump]')!
  expect(jump.getAttribute('aria-label')).toBe('Go to conversation with Octy')
  jump.click()
  expect(opened.at(-1)).toBe(`conversation:${CHANNEL}`)
  // Titles never wrap.
  expect(document.querySelector('[data-result-title]')!.className).toContain('truncate')
})

test('switching agent or workspace never shows the other scope’s results', async () => {
  const octyTask = task({ title: 'Octy task' })
  const scoutTask = task({ agentId: SCOUT.id, title: 'Scout task' })
  const otherTask = task({ workspaceId: OTHER_WORKSPACE, title: 'Other workspace task' })
  const data = {
    tasks: [octyTask, scoutTask, otherTask],
    artifacts: [
      artifact({ taskId: octyTask.id, filename: 'octy.md' }),
      artifact({
        taskId: scoutTask.id,
        agentId: SCOUT.id,
        sourcePrincipal: { kind: 'agent', agentId: SCOUT.id },
        filename: 'scout.md',
      }),
      artifact({ workspaceId: OTHER_WORKSPACE, taskId: otherTask.id, filename: 'other.md' }),
    ],
  }
  // The first read for Octy answers late, after the switch to Scout.
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  const base = port(data)
  let first = true
  const slow: Port = {
    ...base,
    listArtifactsPage: async (workspaceId, options) => {
      const answer = await base.listArtifactsPage(workspaceId, options)
      if (first) {
        first = false
        await gate
      }
      return answer
    },
  }
  const [agent, setAgent] = createSignal<Agent | undefined>(OCTY)
  const [workspaceId, setWorkspaceId] = createSignal(WORKSPACE)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentResults port={slow} workspaceId={workspaceId()} agent={agent()} channelId={CHANNEL} />
    ),
    root
  )
  await settle()
  setAgent(SCOUT)
  await settle()
  expect(titles()).toEqual(['scout.md'])
  release()
  await settle()
  expect(titles()).toEqual(['scout.md'])
  setWorkspaceId(OTHER_WORKSPACE)
  setAgent(OCTY)
  await settle()
  expect(titles()).toEqual(['other.md'])
  setAgent(undefined)
  await settle()
  expect(titles()).toEqual([])
  expect(text()).toContain('Open a conversation to see its agent’s results.')
})

test('search and the kind chips narrow the shelf, with an empty state when nothing matches', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentResults
        port={port({
          artifacts: [
            artifact({ filename: 'wireframes.png', mediaType: 'image/png' }),
            artifact({ filename: 'notes.md' }),
          ],
        })}
        workspaceId={WORKSPACE}
        agent={OCTY}
        channelId={CHANNEL}
      />
    ),
    root
  )
  await settle()
  expect(titles().toSorted()).toEqual(['notes.md', 'wireframes.png'])
  const chips = [...document.querySelectorAll('[aria-label="Kind"] button')].map(
    (chip) => chip.textContent
  )
  expect(chips).toEqual(['All', 'Documents', 'Designs'])
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search results"]')!
  search.value = 'wire'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(titles()).toEqual(['wireframes.png'])
  const result = document.querySelector('[data-result-filter-result][role="status"]')!
  expect(result.textContent).toBe('1 of 2 results')
  search.value = 'nothing like it'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await settle()
  expect(text()).toContain('No results match.')
  expect(result.textContent).toBe('No results match')
})

test('an equal agent record re-reads nothing; a new conversation reads again', async () => {
  const calls: string[] = []
  const [agent, setAgent] = createSignal<Agent>(OCTY)
  const [channel, setChannel] = createSignal(CHANNEL)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentResults
        port={port({}, calls)}
        workspaceId={WORKSPACE}
        agent={agent()}
        channelId={channel()}
      />
    ),
    root
  )
  await settle()
  expect(calls.length).toBe(2)
  setAgent({ ...OCTY })
  await settle()
  expect(calls.length).toBe(2)
  setChannel('channel-other')
  await settle()
  expect(calls.length).toBe(4)
})

// ---- What Octy published (adea#447) -------------------------------------------------------------

const octyResult = (
  provenance: Record<string, unknown>,
  overrides: Partial<ArtifactSummary> = {}
): ArtifactSummary => {
  const { agentId: _agentId, ...rest } = artifact({
    sourcePrincipal: { kind: 'runtime_node', runtimeNodeId: 'node-host' },
    location: { type: 'runtime_node', runtimeNodeId: 'node-box', reference: 'octy-result/x' },
    mediaType: 'application/octet-stream',
    sizeBytes: 0,
    provenance: { kind: 'octy_result', ...provenance },
    ...overrides,
  })
  return rest
}

test('what Octy published in the shown conversation is a result there, and nowhere else', async () => {
  const ref = await (
    await import('@adea-ai/types')
  ).externalAgentConversationRef(WORKSPACE, CHANNEL)
  const file = octyResult(
    { conversationRef: ref, machineId: 'rnr_box', path: 'home/me/brief.md', name: 'brief.md' },
    { filename: 'Q3 pricing brief' }
  )
  const link = octyResult(
    { conversationRef: ref, url: 'https://gitlab.com/acme/app/-/merge_requests/12' },
    { filename: 'Pricing MR', mediaType: 'text/uri-list' }
  )
  const elsewhere = octyResult({ conversationRef: `conv_${'0'.repeat(64)}`, url: 'https://x.io' })
  const unpublished = octyResult({ url: 'https://y.io' }, { provenance: {} })
  const results = model.buildAgentResults({
    workspaceId: WORKSPACE,
    agent: OCTY,
    channelId: CHANNEL,
    conversationRef: ref,
    artifacts: [file, link, elsewhere, unpublished],
    tasks: [],
  })
  expect(
    results
      .map((result) => [result.title, result.kind.label, result.href])
      .toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
  ).toEqual([
    ['Pricing MR', 'Merge request', 'https://gitlab.com/acme/app/-/merge_requests/12'],
    ['Q3 pricing brief', 'Document', undefined],
  ])
  expect(results.every((result) => result.source.kind === 'conversation')).toBe(true)
  // Without the conversation's reference nothing Octy published shows.
  expect(build([file, link], [])).toEqual([])
})

test('the shelf shows what Octy published in the open conversation', async () => {
  const ref = await (
    await import('@adea-ai/types')
  ).externalAgentConversationRef(WORKSPACE, CHANNEL)
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentResults
        port={port({
          artifacts: [
            octyResult(
              {
                conversationRef: ref,
                machineId: 'rnr_box',
                path: 'home/me/notes.md',
                name: 'notes.md',
              },
              { filename: 'Meeting notes' }
            ),
          ],
        })}
        workspaceId={WORKSPACE}
        agent={OCTY}
        channelId={CHANNEL}
      />
    ),
    root
  )
  await settle()
  expect(titles()).toEqual(['Meeting notes'])
  expect(text()).toContain('Document · from your conversation with Octy')
  // A file on a machine has no address to open or download here.
  expect(document.querySelector('[data-result-download]')).toBeNull()
})

test('a result with nothing to open is a line to read; Show older leaves the keyboard here', async () => {
  const root = document.createElement('div')
  document.body.append(root)
  let answer: (() => void) | undefined
  const listArtifactsPage: Port['listArtifactsPage'] = async (_workspace, options) => {
    if (!options?.before) return { artifacts: [artifact({ filename: 'new.md' })], next: 'older' }
    await new Promise<void>((done) => (answer = done))
    return {
      artifacts: [
        artifact({
          filename: 'old.csv',
          mediaType: 'text/csv',
          location: { type: 'object_store', reference: 'https://files.example.com/old.csv' },
        }),
      ],
    }
  }
  dispose = render(
    () => (
      <AgentResults
        port={{ ...port({}), listArtifactsPage }}
        workspaceId={WORKSPACE}
        agent={OCTY}
        channelId={CHANNEL}
      />
    ),
    root
  )
  await settle()
  expect(titles()).toEqual(['new.md'])
  expect(document.querySelector('[data-result-key] button')).toBeNull()
  const older = document.querySelector<HTMLButtonElement>('[data-agent-results-older]')!
  older.focus()
  older.click()
  await settle()
  answer!()
  await settle()
  expect(document.querySelector('[data-agent-results-older]')).toBeNull()
  expect(document.activeElement?.getAttribute('title')).toBe('old.csv')
})

// ---- Refreshing what is shown -------------------------------------------------------------------

/** The shelf over a port, refreshed as when its window is shown again. */
function shelf(shelfPort: Port) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <AgentResults port={shelfPort} workspaceId={WORKSPACE} agent={OCTY} channelId={CHANNEL} />
    ),
    root
  )
  return {
    refresh: async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await settle()
    },
  }
}
const olderButton = () => document.querySelector<HTMLButtonElement>('[data-agent-results-older]')!
const chip = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[aria-label="Kind"] button')].find(
    (button) => button.textContent === label
  )

/** A workspace's artifacts read two at a time, newest first, as the server pages them. */
function pagedPort(stored: ArtifactSummary[], before?: () => Promise<void>): Port {
  return {
    ...port({}),
    listArtifactsPage: async (_workspaceId, options) => {
      const rows = stored.toSorted((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      const start = options?.before ? rows.findIndex((entry) => entry.id === options.before) + 1 : 0
      const page = rows.slice(start, start + 2)
      if (options?.before) await before?.()
      return {
        artifacts: page,
        ...(rows.length > start + 2 ? { next: page.at(-1)!.id } : {}),
      }
    },
  }
}
const dated = (filename: string, day: number) =>
  artifact({ filename, createdAt: `2026-12-${String(day).padStart(2, '0')}T11:00:00.000Z` })

test('a refresh keeps the results a new one pushed out of the newest page', async () => {
  const stored = [dated('a.md', 10), dated('b.md', 11), dated('c.md', 12)]
  const view = shelf(pagedPort(stored))
  await settle()
  olderButton().click()
  await settle()
  expect(titles()).toEqual(['c.md', 'b.md', 'a.md'])
  stored.push(dated('d.md', 13))
  await view.refresh()
  expect(titles()).toEqual(['d.md', 'c.md', 'b.md', 'a.md'])
  // One deleted since is gone from its page, and stays gone.
  stored.splice(
    stored.findIndex((entry) => entry.filename === 'c.md'),
    1
  )
  await view.refresh()
  expect(titles()).toEqual(['d.md', 'b.md', 'a.md'])
})

test('a refresh that lands while older results load leaves no gap between them', async () => {
  const stored = [dated('a.md', 10), dated('b.md', 11), dated('c.md', 12)]
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  const view = shelf(pagedPort(stored, () => gate))
  await settle()
  olderButton().click()
  await settle()
  stored.push(dated('d.md', 13))
  await view.refresh()
  release()
  await settle()
  expect(titles()).toEqual(['d.md', 'c.md', 'b.md', 'a.md'])
})

test('a kind chip whose last result went away no longer hides the others', async () => {
  const data = {
    artifacts: [
      artifact({ filename: 'wireframes.png', mediaType: 'image/png' }),
      artifact({ filename: 'notes.md' }),
    ],
  }
  const view = shelf(port(data))
  await settle()
  chip('Designs')!.click()
  await settle()
  expect(titles()).toEqual(['wireframes.png'])
  data.artifacts.shift()
  await view.refresh()
  // One kind left: there is no chip to press to get back to All.
  expect(document.querySelector('[aria-label="Kind"]')).toBeNull()
  expect(titles()).toEqual(['notes.md'])
})

const failures = () =>
  recordedTitles().filter((title) => title.startsWith('Older results could not be loaded'))

test('each failed Show older says so, and a later success takes the message down', async () => {
  const stored = [dated('a.md', 10), dated('b.md', 11), dated('c.md', 12)]
  let fails = true
  shelf(
    pagedPort(stored, async () => {
      if (fails) throw new Error('offline')
    })
  )
  await settle()
  olderButton().click()
  await settle()
  expect(failures()).toHaveLength(1)
  olderButton().click()
  await settle()
  expect(failures()).toHaveLength(2)
  fails = false
  olderButton().click()
  await settle()
  expect(titles()).toEqual(['c.md', 'b.md', 'a.md'])
  expect(text()).not.toContain('Older results could not be loaded')
})

test('a link opens the address the Task listed, with the part after #', () => {
  const sheet = 'https://docs.google.com/spreadsheets/d/1/edit#gid=42'
  const results = build(
    [],
    [
      task({
        artifactRefs: [
          sheet,
          'https://reports.example.com/#/weekly/7',
          'https://reports.example.com/#/weekly/8',
        ],
      }),
    ]
  )
  expect(results.map((result) => result.href).toSorted()).toEqual([
    sheet,
    'https://reports.example.com/#/weekly/7',
    'https://reports.example.com/#/weekly/8',
  ])
  // The same page listed twice is still one result.
  expect(
    build([], [task({ artifactRefs: ['https://example.com/a#one', 'https://example.com/a'] })])
  ).toHaveLength(1)
})

test('an older read that answers last does not replace what a newer one showed', async () => {
  const stored = [artifact({ filename: 'old.md' })]
  const base = port({ artifacts: stored })
  const { promise: gate, resolve: release } = Promise.withResolvers<void>()
  let reads = 0
  const view = shelf({
    ...base,
    listArtifactsPage: async (workspaceId, options) => {
      const read = (reads += 1)
      const answer = await base.listArtifactsPage(workspaceId, options)
      if (read === 2) await gate
      return answer
    },
  })
  await settle()
  await view.refresh()
  // The second read waits; the third sees the new result.
  stored.push(artifact({ filename: 'new.md' }))
  await view.refresh()
  expect(titles().toSorted()).toEqual(['new.md', 'old.md'])
  release()
  await settle()
  expect(reads).toBe(3)
  expect(titles().toSorted()).toEqual(['new.md', 'old.md'])
})

test('Download never opens the file in place of the app', async () => {
  shelf(
    port({
      artifacts: [
        artifact({
          filename: 'q4.pdf',
          location: { type: 'object_store', reference: 'https://files.example.com/q4.pdf' },
        }),
      ],
    })
  )
  await settle()
  const download = document.querySelector('[data-result-download]')
  // A browser ignores `download` for another site's file and navigates instead.
  expect(download?.getAttribute('target')).toBe('_blank')
})

test('a result a Task names stays when a refresh cannot read it again', async () => {
  const old = artifact({ filename: 'old report.md' })
  let offline = false
  const base = port({ tasks: [task({ artifactRefs: [old.id] })] })
  const view = shelf({
    ...base,
    listArtifactsByIds: async () => {
      if (offline) throw new Error('offline')
      return [old]
    },
  })
  await settle()
  expect(titles()).toEqual(['old report.md'])
  offline = true
  await view.refresh()
  expect(titles()).toEqual(['old report.md'])
})
