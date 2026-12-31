import { describe, expect, test } from 'bun:test'

import {
  createDevSelectionCatalog,
  createDevSessionIndex,
  resolveDevSelection,
  resolveDevSelectionFromCatalog,
  type DevSelectionInput,
  type DevSelectionProject,
} from '../src/selection'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const otherScope = { accountId: 'a', workspaceId: 'other', runtimeNodeId: 'n' }

const projects: DevSelectionProject[] = [
  {
    id: 'project-a',
    sessions: [
      { id: 'session-a1', archived: false, generation: 2 },
      { id: 'session-a2', archived: true, generation: 2 },
    ],
  },
  {
    id: 'project-b',
    sessions: [
      { id: 'session-b1', archived: false, generation: 3 },
      { id: 'session-b2', archived: false, generation: 4 },
    ],
  },
  { id: 'project-empty', sessions: [{ id: 'session-e1', archived: true }] },
]

function both(input: DevSelectionInput) {
  const { projects: listed, revokedRuntimeSessionIds, ...resolution } = input
  return {
    oneShot: resolveDevSelection(input),
    catalog: resolveDevSelectionFromCatalog(
      createDevSelectionCatalog(listed, revokedRuntimeSessionIds),
      resolution
    ),
  }
}

function countIndexedReads<T>(values: readonly T[]) {
  let indexedReads = 0
  const proxy = new Proxy(values, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^(?:0|[1-9]\d*)$/.test(property)) indexedReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  return {
    proxy,
    indexedReads: () => indexedReads,
    reset: () => {
      indexedReads = 0
    },
  }
}

describe('prebuilt selection catalog', () => {
  test('resolves every recovery path exactly like the one-shot resolver', () => {
    const cases: DevSelectionInput[] = [
      { projects },
      { projects: [] },
      { projects, requestedProjectId: 'project-b', requestedSessionId: 'session-b2' },
      { projects, requestedProjectId: 'project-b' },
      { projects, requestedProjectId: 'ghost', requestedSessionId: 'session-b1' },
      { projects, requestedProjectId: 'project-a', requestedSessionId: 'session-a2' },
      { projects, requestedProjectId: 'project-empty' },
      { projects, requestedProjectId: 'project-b', requestedSessionId: 'missing' },
      {
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        revokedRuntimeSessionIds: ['session-b1'],
      },
      {
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        revokedRuntimeSessionIds: ['session-b1', 'session-b2'],
      },
      {
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        requestedGeneration: 2,
      },
      {
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        requestedGeneration: 3,
      },
      {
        projects,
        scope,
        requestedScope: otherScope,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
      },
      {
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        observedAt: '2026-09-19T10:00:00.000Z',
        staleAfterMs: 30_000,
        now: '2026-09-19T10:01:00.000Z',
      },
      {
        projects,
        requestedProjectId: 'project-b',
        requestedSessionId: 'session-b1',
        observedAt: '2026-09-19T10:00:00.000Z',
        staleAfterMs: 30_000,
        now: '2026-09-19T10:00:20.000Z',
      },
    ]
    for (const input of cases) {
      const { oneShot, catalog } = both(input)
      expect(catalog).toEqual(oneShot)
    }
  })

  test('keeps the first ordered occurrence for duplicate ids, as scans did', () => {
    const duplicate: DevSelectionProject[] = [
      {
        id: 'duplicate',
        sessions: [{ id: 'same', archived: false, generation: 1 }],
      },
      {
        id: 'duplicate',
        sessions: [{ id: 'same', archived: false, generation: 9 }],
      },
    ]
    const { oneShot, catalog } = both({
      projects: duplicate,
      requestedProjectId: 'duplicate',
      requestedSessionId: 'same',
    })
    expect(catalog).toEqual(oneShot)
    expect(catalog).toMatchObject({ status: 'resolved', runtimeSessionId: 'same' })
  })

  test('a warm switch does not revisit the project or session arrays', () => {
    const projectArrays = projects.map((project) => countIndexedReads(project.sessions))
    const countedProjects = projects.map((project, index): DevSelectionProject => ({
      ...project,
      sessions: projectArrays[index]!.proxy as DevSelectionProject['sessions'],
    }))
    const countedProjectList = countIndexedReads(countedProjects)
    const catalog = createDevSelectionCatalog(countedProjectList.proxy as DevSelectionProject[])
    countedProjectList.reset()
    for (const reads of projectArrays) reads.reset()

    const targets = [
      ['project-a', 'session-a1'],
      ['project-b', 'session-b2'],
      ['project-empty', 'session-e1'],
      ['project-b', 'session-b1'],
      ['ghost', 'session-b1'],
    ] as const
    for (let index = 0; index < 500; index += 1) {
      const [projectId, sessionId] = targets[index % targets.length]!
      const result = resolveDevSelectionFromCatalog(catalog, {
        requestedProjectId: projectId,
        requestedSessionId: sessionId,
      })
      expect(result.status === 'empty' ? '' : result.projectId).not.toBe('')
    }

    // Missing-project recovery may read projects[0] once, but never rescans the session lists.
    expect(countedProjectList.indexedReads()).toBeLessThanOrEqual(Math.ceil(500 / targets.length))
    expect(projectArrays.reduce((sum, reads) => sum + reads.indexedReads(), 0)).toBe(0)
  })

  test('prebuilt selection results stay structurally equal across rapid switches', () => {
    const catalog = createDevSelectionCatalog(projects)
    let previous = resolveDevSelectionFromCatalog(catalog, {
      requestedProjectId: 'project-a',
      requestedSessionId: 'session-a1',
    })
    for (let index = 0; index < 1000; index += 1) {
      const next = resolveDevSelectionFromCatalog(catalog, {
        requestedProjectId: index % 2 === 0 ? 'project-a' : 'project-b',
        requestedSessionId: index % 2 === 0 ? 'session-a1' : 'session-b2',
      })
      expect(next).toEqual(
        resolveDevSelection({
          projects,
          requestedProjectId: index % 2 === 0 ? 'project-a' : 'project-b',
          requestedSessionId: index % 2 === 0 ? 'session-a1' : 'session-b2',
        })
      )
      previous = next
    }
    expect(previous).toMatchObject({ status: 'resolved', runtimeSessionId: 'session-b2' })
  })
})

describe('project/session index', () => {
  test('keeps ordered first occurrence and answers every lookup without array scans', () => {
    const sessionArrays = projects.map((project) => countIndexedReads(project.sessions))
    const countedProjects = projects.map((project, index): DevSelectionProject => ({
      ...project,
      sessions: sessionArrays[index]!.proxy as DevSelectionProject['sessions'],
    }))
    const countedProjectList = countIndexedReads(countedProjects)
    const index = createDevSessionIndex(countedProjectList.proxy as DevSelectionProject[])
    countedProjectList.reset()
    for (const reads of sessionArrays) reads.reset()

    expect(index.projectsById.get('project-a')).toBe(countedProjects[0])
    expect(index.sessionById.get('session-b2')).toMatchObject({ generation: 4 })
    expect(index.projectIdBySessionId.get('session-b2')).toBe('project-b')
    expect([...index.sessionIds].toSorted()).toEqual([
      'session-a1',
      'session-a2',
      'session-b1',
      'session-b2',
      'session-e1',
    ])

    for (let indexRun = 0; indexRun < 200; indexRun += 1) {
      expect(index.sessionById.get(indexRun % 2 === 0 ? 'session-a1' : 'session-b2')).toBeDefined()
      expect(index.projectIdBySessionId.get(indexRun % 2 === 0 ? 'session-a1' : 'session-b2')).toBe(
        indexRun % 2 === 0 ? 'project-a' : 'project-b'
      )
      expect(index.projectsById.get(indexRun % 2 === 0 ? 'project-a' : 'project-b')).toBeDefined()
    }
    expect(countedProjectList.indexedReads()).toBe(0)
    expect(sessionArrays.reduce((sum, reads) => sum + reads.indexedReads(), 0)).toBe(0)
  })
})
