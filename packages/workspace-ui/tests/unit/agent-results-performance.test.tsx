import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentResults } = await import('../../src/agent-results')
const model = await import('../../src/agent-results-model')
const { externalAgentConversationRef } = await import('@adea-ai/types')
type ArtifactSummary = import('@adea-ai/types').ArtifactSummary
type TaskSummary = import('@adea-ai/types').TaskSummary
type ProjectSummary = import('@adea-ai/types').ProjectSummary
type Agent = import('../../src/agent-results-model').ResultsAgent
type AgentResult = import('../../src/agent-results-model').AgentResult
type Port = import('../../src/agent-results').AgentResultsPort

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const OTHER_WORKSPACE = '1c6d2a8f-3e4b-4c7d-9e0f-1a2b3c4d5e6f'
const CHANNEL = 'channel-octy'
const AGENT: Agent = { id: 'agent-octy', name: 'Octy' }
const REF = await externalAgentConversationRef(WORKSPACE, CHANNEL)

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
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
const waitFor = async (predicate: () => boolean, max = 600) => {
  for (let index = 0; index < max; index += 1) {
    if (predicate()) return
    if (index % 8 === 7) await new Promise((resolve) => setTimeout(resolve, 0))
    else await Promise.resolve()
  }
  if (!predicate()) throw new Error('condition was not met in time')
}

function makeFixture(conversationRef: string) {
  const now = Date.now()
  let sequence = 0
  const uuid = () => {
    sequence += 1
    const head = ((sequence * 2654435761) >>> 0).toString(16).padStart(8, '0')
    return `${head}-0000-4000-8000-${String(sequence).padStart(12, '0')}`
  }
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
  const words = [
    'Pricing',
    'Launch',
    'Roadmap',
    'Billing',
    'Onboarding',
    'Retrospective',
    'Research',
    'Design',
  ]
  const accents = ['Résumé', 'Café', 'Über', 'Naïve']
  const projects: ProjectSummary[] = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'].map(
    (name, index) => ({
      accent: null,
      createdAt: iso(90 * 86400000),
      iconKey: 'folder',
      id: `project-${name.toLowerCase()}`,
      lifecycleState: 'active',
      name,
      sortOrder: index,
      sourceKind: 'none',
      updatedAt: iso(90 * 86400000),
      version: 1,
      visibility: 'workspace',
      workspaceId: WORKSPACE,
    })
  )
  const tasks: TaskSummary[] = []
  for (let i = 0; i < 80; i += 1) {
    tasks.push({
      agentId: i % 13 === 0 ? undefined : AGENT.id,
      artifactRefs: [],
      conversation: i % 13 === 0 ? { channelId: CHANNEL } : {},
      createdAt: iso(60 * 86400000 + i * 17 * 60000),
      creator: { kind: 'user', userId: 'user-1' },
      dependencyIds: [],
      id: uuid(),
      kind: 'agent',
      lifecycleState: i % 7 === 0 ? 'running' : 'completed',
      priority: 'normal',
      projectId: projects[i % projects.length]!.id,
      title: `${words[i % words.length]} task ${i} for ${projects[i % projects.length]!.name}`,
      updatedAt: iso(((i * 11) % 50) * 86400000 + i * 3600000),
      version: 1,
      workspaceId: WORKSPACE,
    })
  }
  const docExt = ['md', 'pdf', 'docx', 'txt']
  const designExt = ['png', 'fig', 'svg', 'jpg']
  const dataExt = ['csv', 'xlsx', 'json', 'parquet']
  const codeExt = ['ts', 'tsx', 'py', 'go', 'sql']
  const otherExt = ['zip', 'tar.gz', 'bin']
  const mediaByExt: Record<string, string> = {
    md: 'text/markdown; charset=utf-8',
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    txt: 'text/plain',
    png: 'image/png',
    fig: 'application/octet-stream',
    svg: 'image/svg+xml',
    jpg: 'image/jpeg',
    csv: 'text/csv',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    json: 'application/json',
    parquet: 'application/octet-stream',
    ts: 'application/typescript',
    tsx: 'text/plain',
    py: 'text/x-python',
    go: 'text/x-go',
    sql: 'application/sql',
    zip: 'application/zip',
    'tar.gz': 'application/gzip',
    bin: 'application/octet-stream',
  }
  const artifacts: ArtifactSummary[] = []
  const makeArtifact = (i: number, overrides: Partial<ArtifactSummary> = {}): ArtifactSummary => {
    const id = uuid()
    const group = i % 10
    const ext =
      group < 4
        ? docExt[i % docExt.length]!
        : group < 6
          ? designExt[i % designExt.length]!
          : group < 8
            ? dataExt[i % dataExt.length]!
            : group < 9
              ? codeExt[i % codeExt.length]!
              : otherExt[i % otherExt.length]!
    const baseWord = i % 23 === 0 ? accents[i % accents.length]! : words[i % words.length]!
    const filename = `${baseWord} ${words[(i + 3) % words.length]} ${i}.${ext}`
    const task = i % 5 === 0 ? tasks[i % tasks.length]! : undefined
    const createdAt = iso(((i * 37) % 400) * 86400000 + (i % 24) * 3600000)
    return {
      agentId: AGENT.id,
      availability: 'available',
      checksumSha256: 'a'.repeat(64),
      createdAt,
      deletionState: 'active',
      filename,
      id,
      location:
        i % 11 === 0
          ? {
              type: 'object_store',
              reference: `https://files.example.com/${id}/${encodeURIComponent(filename).replaceAll('%20', '-')}`,
            }
          : { type: 'object_store', reference: `store/${id}` },
      mediaType:
        i % 17 === 0 ? 'application/octet-stream' : (mediaByExt[ext] ?? 'application/octet-stream'),
      owner: { kind: 'user', userId: 'user-1' },
      provenance: {},
      retentionPolicy: 'standard',
      sensitivity: 'workspace',
      sizeBytes: 1200 + i,
      sourceArtifactRef: `run:${id}`,
      sourcePrincipal: { kind: 'agent', agentId: AGENT.id },
      ...(task ? { taskId: task.id } : {}),
      updatedAt: createdAt,
      version: 1,
      workspaceId: WORKSPACE,
      ...overrides,
    }
  }
  for (let i = 0; i < 940; i += 1) {
    if (i % 118 === 0) {
      const id = uuid()
      const asLink = (i / 118) % 2 === 0
      artifacts.push({
        availability: 'available',
        checksumSha256: 'b'.repeat(64),
        createdAt: iso(((i * 37) % 400) * 86400000),
        deletionState: 'active',
        filename: asLink ? `Published result ${i}` : `${words[i % words.length]} brief ${i}.md`,
        id,
        location: {
          type: 'runtime_node',
          runtimeNodeId: 'node-box',
          reference: `octy-result/${i}`,
        },
        mediaType: asLink ? 'text/uri-list' : 'text/markdown',
        owner: { kind: 'user', userId: 'user-1' },
        provenance: {
          kind: 'octy_result',
          conversationRef,
          ...(asLink
            ? { url: `https://gitlab.com/adea-ai/ade/adea/-/merge_requests/${100 + i}` }
            : { name: `${words[i % words.length]} brief ${i}.md` }),
        },
        retentionPolicy: 'standard',
        sensitivity: 'workspace',
        sizeBytes: 0,
        sourceArtifactRef: `octy:${id}`,
        sourcePrincipal: { kind: 'runtime_node', runtimeNodeId: 'node-host' },
        updatedAt: iso(((i * 37) % 400) * 86400000),
        version: 1,
        workspaceId: WORKSPACE,
      })
    } else {
      artifacts.push(makeArtifact(i))
    }
  }
  for (let i = 0; i < 20; i += 1) {
    const target = artifacts[i * 3]!
    artifacts.push({
      ...target,
      version: 0,
      filename: `old version ${i} ${target.filename}`,
      updatedAt: iso(500 * 86400000),
    })
  }
  for (let i = 0; i < 10; i += 1) {
    artifacts.push(makeArtifact(2000 + i, { deletionState: 'deleted' }))
  }
  for (let i = 0; i < 5; i += 1) {
    artifacts.push(makeArtifact(2100 + i, { availability: i % 2 ? 'quarantined' : 'pending' }))
  }
  for (let i = 0; i < 5; i += 1) {
    artifacts.push(makeArtifact(2200 + i, { workspaceId: OTHER_WORKSPACE }))
  }
  for (let i = 0; i < 4; i += 1) {
    artifacts.push(makeArtifact(2300 + i, { taskId: uuid() }))
  }
  for (let i = 0; i < 5; i += 1) {
    artifacts.push(
      makeArtifact(2400 + i, {
        agentId: undefined,
        sourcePrincipal: { kind: 'user', userId: 'user-1' },
      })
    )
  }
  for (let i = 0; i < 60; i += 1) {
    const task = tasks[i % tasks.length]!
    let link: string
    if (i % 6 === 0) link = `https://gitlab.com/adea-ai/ade/adea/-/merge_requests/${1800 + i}`
    else if (i % 6 === 1) link = `https://github.com/acme/app/pull/${300 + i}`
    else if (i % 6 === 2) link = `https://docs.google.com/spreadsheets/d/${1000 + i}/edit#gid=${i}`
    else if (i % 6 === 3) link = `https://docs.google.com/document/d/${1000 + i}/edit`
    else if (i % 6 === 4) link = `https://www.figma.com/file/${1000 + i}/Launch-Design`
    else
      link = `https://reports.example.com/${words[i % words.length]!.toLowerCase()}/report-${i}.pdf`
    task.artifactRefs = [...task.artifactRefs, link]
  }
  for (let i = 0; i < 20; i += 1) {
    tasks[i]!.artifactRefs = [...tasks[i]!.artifactRefs, artifacts[i * 7]!.id]
  }
  return { now, projects, tasks, artifacts }
}

test('the model keeps order and caches parsing and search across a 1,000-result projection', () => {
  const fixture = makeFixture(REF)
  const input = {
    workspaceId: WORKSPACE,
    agent: AGENT,
    channelId: CHANNEL,
    conversationRef: REF,
    artifacts: fixture.artifacts,
    tasks: fixture.tasks,
  }
  const results = model.buildAgentResults(input)
  expect(results).toHaveLength(1000)
  expect(new Set(results.map((result) => result.key)).size).toBe(1000)
  expect(model.presentGroups(results)).toEqual(['documents', 'code', 'designs', 'data', 'other'])
  const ordered = results.every((result, index) => {
    if (index === 0) return true
    const previous = results[index - 1]!
    const delta = (Date.parse(previous.at) || 0) - (Date.parse(result.at) || 0)
    return delta > 0 || (delta === 0 && previous.key.localeCompare(result.key) <= 0)
  })
  expect(ordered).toBe(true)

  let urlCalls = 0
  let dateParseCalls = 0
  const RealURL = globalThis.URL
  const realDateParse = Date.parse
  try {
    globalThis.URL = class CountingURL extends RealURL {
      constructor(...args: ConstructorParameters<typeof URL>) {
        urlCalls += 1
        super(...args)
      }
    } as typeof URL
    Date.parse = (value: string) => {
      dateParseCalls += 1
      return realDateParse(value)
    }
    expect(model.buildAgentResults(input)).toHaveLength(1000)
  } finally {
    globalThis.URL = RealURL
    Date.parse = realDateParse
  }
  expect(urlCalls).toBeLessThan(300)
  expect(dateParseCalls).toBeLessThan(1500)

  const fresh = model.buildAgentResults(input)
  expect(fresh[0]).not.toBe(results[0])
  const reconciled = model.reconcileAgentResults(results, fresh)
  expect(reconciled).toBe(results)
  expect(reconciled.every((result, index) => result === results[index])).toBe(true)

  const target = fixture.artifacts[1]!
  const targetKey = `artifact:${target.id}`
  expect(results.some((result) => result.key === targetKey)).toBe(true)
  const updated = fixture.artifacts.map((artifact) =>
    artifact.id === target.id ? { ...artifact, filename: 'Renamed result.md' } : artifact
  )
  const changed = model.reconcileAgentResults(
    results,
    model.buildAgentResults({ ...input, artifacts: updated })
  )
  expect(changed).not.toBe(results)
  expect(changed.filter((result, index) => result !== results[index])).toHaveLength(1)
  expect(changed.find((result) => result.key === targetKey)?.title).toBe('Renamed result.md')

  let titleReads = 0
  let sourceReads = 0
  const counted: AgentResult[] = [
    {
      key: 'link:counted',
      get title() {
        titleReads += 1
        return 'Pricing brief'
      },
      kind: { label: 'Document', group: 'documents', icon: 'file' },
      get source() {
        sourceReads += 1
        return { kind: 'task', taskId: 'task-1', title: 'Launch task' }
      },
      at: new Date(fixture.now).toISOString(),
    },
  ]
  const byPricing = model.filterResults(counted, {
    query: 'pricing',
    group: 'all',
    projectId: 'all',
  })
  expect(byPricing).toHaveLength(1)
  expect(titleReads).toBe(1)
  expect(sourceReads).toBe(0)
  const byLaunch = model.filterResults(counted, {
    query: 'launch',
    group: 'all',
    projectId: 'all',
  })
  expect(byLaunch).toHaveLength(1)
  expect(titleReads).toBe(1)
  expect(sourceReads).toBe(1)
  const repeatedLaunch = model.filterResults(counted, {
    query: 'launch',
    group: 'all',
    projectId: 'all',
  })
  expect(repeatedLaunch.map((result) => result.key)).toEqual(byLaunch.map((result) => result.key))
  expect(titleReads).toBe(1)
  expect(sourceReads).toBe(1)
  const first = model.filterResults(results, {
    query: 'pricing',
    group: 'all',
    projectId: 'all',
  })
  const pricing = model.filterResults(results, {
    query: 'pricing',
    group: 'all',
    projectId: 'all',
  })
  const accented = model.filterResults(results, {
    query: 'RESUME',
    group: 'all',
    projectId: 'all',
  })
  expect(first.map((result) => result.key)).toEqual(pricing.map((result) => result.key))
  expect(first.length).toBeGreaterThan(0)
  expect(accented.length).toBeGreaterThan(0)
  expect(model.filterResults(results, { query: '', group: 'all', projectId: 'all' })).toBe(results)
  expect(model.filterResults(results, { query: '   ', group: 'all', projectId: 'all' })).toBe(
    results
  )
  expect(model.filterResults(results, { query: '\u0301', group: 'all', projectId: 'all' })).toBe(
    results
  )

  let weekParses = 0
  try {
    Date.parse = (value: string) => {
      weekParses += 1
      return realDateParse(value)
    }
    const week = model.groupResultsByWeek(results, new Date(fixture.now))
    expect(weekParses).toBe(0)
    expect(week.thisWeek.length + week.earlier.length).toBe(1000)
  } finally {
    Date.parse = realDateParse
  }
  const now = new Date(fixture.now)
  expect(model.resultAge('not-a-date', now)).toBe('')
  const sampleDates = ['2026-12-11T10:00:00Z', '2025-12-19T15:00:00Z', '2020-02-29T12:00:00Z']
  for (const iso of sampleDates) {
    const date = new Date(iso)
    const expected = date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    })
    expect(model.resultAge(iso, now)).toBe(expected)
  }
  expect(
    results.every((result) => model.resultAgeOf(result, now) === model.resultAge(result.at, now))
  ).toBe(true)
})

test('the 1,000-result shelf skips unchanged refreshes, updates one row and keeps filters/focus', async () => {
  const fixture = makeFixture(REF)
  let artifacts = fixture.artifacts
  let tasks = fixture.tasks
  let artifactsSnapshot: readonly ArtifactSummary[] = structuredClone(artifacts)
  let tasksSnapshot: readonly TaskSummary[] = structuredClone(tasks)
  let pageReads = 0
  const port: Port = {
    listArtifactsPage: async () => {
      pageReads += 1
      return { artifacts: artifactsSnapshot }
    },
    listTasks: async () => tasksSnapshot,
    listProjects: async () => fixture.projects,
  }
  const root = document.createElement('div')
  document.body.append(root)
  const opened: string[] = []
  dispose = render(
    () => (
      <AgentResults
        port={port}
        workspaceId={WORKSPACE}
        agent={AGENT}
        channelId={CHANNEL}
        onOpenTask={(taskId) => opened.push(taskId)}
      />
    ),
    root
  )
  const titles = () =>
    [...root.querySelectorAll('[data-result-title]')].map((node) => node.textContent)
  await waitFor(() => titles().length === 1000)
  const firstButton = root.querySelector<HTMLElement>('[data-result-key] button')!
  firstButton.focus()
  expect(document.activeElement).toBe(firstButton)

  artifactsSnapshot = structuredClone(artifacts)
  tasksSnapshot = structuredClone(tasks)
  let parses = 0
  const realDateParse = Date.parse
  Date.parse = (value: string) => {
    parses += 1
    return realDateParse(value)
  }
  const readsBefore = pageReads
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => pageReads > readsBefore)
    await settle()
  } finally {
    Date.parse = realDateParse
  }
  expect(parses).toBe(0)
  expect(titles()).toHaveLength(1000)
  expect(document.activeElement).toBe(firstButton)

  const latest = artifacts[0]!
  const id = `00000000-0000-4000-9000-${String(artifacts.length).padStart(12, '0')}`
  artifacts = [
    {
      ...latest,
      agentId: AGENT.id,
      availability: 'available',
      createdAt: new Date().toISOString(),
      deletionState: 'active',
      filename: 'Latest update.md',
      id,
      location: { type: 'object_store', reference: `store/${id}` },
      mediaType: 'text/markdown',
      provenance: {},
      sourceArtifactRef: `run:${id}`,
      sourcePrincipal: { kind: 'agent', agentId: AGENT.id },
      taskId: undefined,
      updatedAt: new Date().toISOString(),
      version: 1,
      workspaceId: WORKSPACE,
    },
    ...artifacts,
  ]
  artifactsSnapshot = structuredClone(artifacts)
  tasksSnapshot = structuredClone(tasks)
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => titles().length === 1001 && titles()[0] === 'Latest update.md')
  expect(titles()[0]).toBe('Latest update.md')
  expect(document.activeElement).toBe(firstButton)

  const liveResults = model.buildAgentResults({
    workspaceId: WORKSPACE,
    agent: AGENT,
    channelId: CHANNEL,
    conversationRef: REF,
    artifacts,
    tasks,
  })
  expect(liveResults).toHaveLength(1001)
  const chip = (label: string) =>
    [...root.querySelectorAll<HTMLElement>('[aria-label="Kind"] button')].find(
      (button) => button.textContent === label
    )!
  const documents = model.filterResults(liveResults, {
    query: '',
    group: 'documents',
    projectId: 'all',
  })
  chip('Documents').click()
  await waitFor(() => titles().length === documents.length)
  expect(titles()).toEqual(documents.map((result) => result.title))
  expect(root.querySelector('[data-result-filter-result]')?.textContent).toBe(
    `${documents.length} of 1001 results`
  )
  chip('All').click()
  await waitFor(() => titles().length === 1001)

  const pricing = model.filterResults(liveResults, {
    query: 'pricing',
    group: 'all',
    projectId: 'all',
  })
  const search = root.querySelector<HTMLInputElement>('input[aria-label="Search results"]')!
  search.value = 'pricing'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await waitFor(() => titles().length === pricing.length)
  expect(titles()).toEqual(pricing.map((result) => result.title))
  expect(root.querySelector('[data-result-filter-result]')?.textContent).toBe(
    `${pricing.length} of 1001 results`
  )
  search.value = ''
  search.dispatchEvent(new Event('input', { bubbles: true }))
  await waitFor(() => titles().length === 1001)
})
