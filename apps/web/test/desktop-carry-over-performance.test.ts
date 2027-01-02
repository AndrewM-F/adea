// Hermetic correctness, security and operation-bound contract for desktop carry-over settlement:
// storage moves preserve the canonical helper's fresh reads, while every write, removal, error and
// project action keeps its exact order and outcome. No browser, account or service is involved.
import { afterEach, describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { ProjectSummary } from '@adea-ai/types'
import { moveDevScopeStorage } from '@adea-ai/workspace-ui/account-storage'

import { settleCarriedProjects } from '../src/lib/desktop-carry-over'

const WORKSPACE = '00000000-0000-4000-8000-0000000000a1'
const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const DESTINATION = '22222222-2222-4222-8222-222222222222'

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

afterEach(() => {
  if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

const uuid = (prefix: string, index: number) =>
  `${prefix}${String(index).padStart(4, '0')}-0000-4000-8000-000000000000`.slice(0, 36)

class RecordingStorage {
  items = new Map<string, string>()
  keys: string[] = []
  lengthReads = 0
  keyReads = 0
  getItemReads = 0
  setItemWrites = 0
  removeItemWrites = 0

  constructor(entries: ReadonlyArray<readonly [string, string]> = []) {
    for (const [key, value] of entries) this.setItem(key, value)
    this.zeroCounters()
  }

  get length() {
    this.lengthReads += 1
    return this.keys.length
  }

  key(index: number) {
    this.keyReads += 1
    return this.keys[index] ?? null
  }

  getItem(key: string) {
    this.getItemReads += 1
    return this.items.get(key) ?? null
  }

  setItem(key: string, value: string) {
    this.setItemWrites += 1
    if (!this.items.has(key)) this.keys.push(key)
    this.items.set(key, value)
  }

  removeItem(key: string) {
    this.removeItemWrites += 1
    if (!this.items.delete(key)) return
    const index = this.keys.indexOf(key)
    if (index >= 0) this.keys.splice(index, 1)
  }

  snapshot() {
    return Object.fromEntries(this.items)
  }

  zeroCounters() {
    this.lengthReads = 0
    this.keyReads = 0
    this.getItemReads = 0
    this.setItemWrites = 0
    this.removeItemWrites = 0
  }
}

type Move = Readonly<{
  from: Readonly<{ workspaceId: string }>
  to: Readonly<{ workspaceId: string }>
  ids: Readonly<Record<string, string>>
}>

const prefixes = [
  'adea.dev-layout.v2:',
  'adea:dev-chat-draft:v1:',
  'adea.dev-review-notes.v1:',
  'adea.dev.worktree-mode.v1.',
  'adea.dev-attribution-saves.v1:',
  'adea:source-control:v1:',
]

function fixture(moveCount: number, keysPerMove: number) {
  const entries: Array<[string, string]> = []
  const moves: Move[] = []
  const selection: Record<string, unknown> = {}
  for (let moveIndex = 0; moveIndex < moveCount; moveIndex += 1) {
    const from = uuid('33333333-3333-4333-8333-', moveIndex)
    const ids: Record<string, string> = {}
    for (let keyIndex = 0; keyIndex < keysPerMove; keyIndex += 1) {
      const slot = moveIndex * keysPerMove + keyIndex
      const projectId = uuid('44444444-4444-4444-8444-', slot)
      const targetProject = uuid('55555555-5555-4555-8555-', slot)
      const sessionId = uuid('66666666-6666-4666-8666-', slot)
      if (keyIndex < 6) ids[projectId] = targetProject
      const prefix = prefixes[keyIndex % prefixes.length]!
      switch (keyIndex % prefixes.length) {
        case 0:
          entries.push([
            `${prefix}${ACCOUNT}:${from}:node:${projectId}:${sessionId}`,
            JSON.stringify({ projectId, sessionId, workspaceId: from }),
          ])
          break
        case 1:
          entries.push([
            `${prefix}${ACCOUNT}/${from}/node/${sessionId}`,
            JSON.stringify({ projectId, sessionId, workspaceId: from }),
          ])
          break
        case 2:
          entries.push([
            `${prefix}${from}:${projectId}:${sessionId}`,
            JSON.stringify({ projectId, sessionId, workspaceId: from }),
          ])
          break
        case 3:
          entries.push([
            `${prefix}${from}/node/${projectId}`,
            JSON.stringify({ projectId, sessionId, workspaceId: from }),
          ])
          break
        case 4:
          entries.push([
            `${prefix}${from}:${projectId}`,
            JSON.stringify({ projectId, sessionId, workspaceId: from }),
          ])
          break
        default:
          entries.push([
            `${prefix}${from}:${projectId}:${sessionId}`,
            JSON.stringify({ projectId, sessionId, workspaceId: from }),
          ])
      }
    }
    moves.push({ from: { workspaceId: from }, to: { workspaceId: DESTINATION }, ids })
    selection[from] = { projectId: ids[Object.keys(ids)[0]!] ?? 'project', sessionId: 'session' }
  }
  for (let index = 0; index < 60; index += 1)
    entries.push([`adea:rail-preference-${index}:v1`, JSON.stringify({ index, mode: 'wide' })])
  entries.push(['adea.dev.last-selection.v1', JSON.stringify(selection)])
  return { entries, moves }
}

function project(projectId: string, more: Record<string, unknown> = {}) {
  return {
    projectId,
    name: `Project ${projectId}`,
    iconKey: 'folder',
    sourceKind: 'repository' as const,
    accent: null,
    archived: false,
    ...more,
  }
}

function settle(
  carried: Readonly<{ moves: readonly Move[]; projects: readonly object[] }>,
  more: {
    client?: () => unknown
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
    waitMs?: number
  } = {}
) {
  const settled: unknown[] = []
  const invoked: string[] = []
  return {
    settled,
    invoked,
    run: () =>
      settleCarriedProjects({
        workspaceId: WORKSPACE,
        waitMs: more.waitMs ?? 500,
        invoke: (async (cmd: string, args?: Record<string, unknown>) => {
          invoked.push(cmd)
          if (cmd === 'desktop_identity_carried') return carried
          if (cmd === 'desktop_identity_carried_settle') {
            settled.push(args)
            return null
          }
          return more.invoke ? more.invoke(cmd, args) : null
        }) as never,
        client: () =>
          (more.client?.() ?? {
            createProject: async () => {
              throw new Error('unexpected project client call')
            },
            updateProject: async () => {
              throw new Error('unexpected project client call')
            },
            archiveProject: async () => {
              throw new Error('unexpected project client call')
            },
          }) as never,
      }),
  }
}

const directMoves = (storage: RecordingStorage, moves: readonly Move[]) => {
  for (const move of moves) moveDevScopeStorage(move as never, storage as never)
}

describe('desktop carry-over performance contract', () => {
  test('storage moves match the canonical fresh key listings and reads', async () => {
    const { entries, moves } = fixture(10, 24)
    const expected = new RecordingStorage(entries)
    directMoves(expected, moves)
    const baseline = {
      keyReads: expected.keyReads,
      lengthReads: expected.lengthReads,
      getItemReads: expected.getItemReads,
      setItemWrites: expected.setItemWrites,
      removeItemWrites: expected.removeItemWrites,
      snapshot: expected.snapshot(),
    }

    const storage = new RecordingStorage(entries)
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    const rig = settle({ moves, projects: [] })
    await rig.run()

    expect(rig.invoked).toEqual(['desktop_identity_carried', 'desktop_identity_carried_settle'])
    expect(rig.settled).toEqual([{ workspaceId: WORKSPACE, projectIds: [] }])
    expect(storage.snapshot()).toEqual(baseline.snapshot)
    expect(storage.setItemWrites).toBe(baseline.setItemWrites)
    expect(storage.removeItemWrites).toBe(baseline.removeItemWrites)
    expect(storage.keyReads).toBe(baseline.keyReads)
    expect(storage.lengthReads).toBe(baseline.lengthReads)
    expect(storage.getItemReads).toBe(baseline.getItemReads)
    for (let index = 0; index < 60; index += 1)
      expect(storage.items.get(`adea:rail-preference-${index}:v1`)).toBe(
        JSON.stringify({ index, mode: 'wide' })
      )
  })

  test('chained moves see keys written by earlier moves and still match direct execution', async () => {
    const a = uuid('33333333-3333-4333-8333-', 100)
    const b = uuid('33333333-3333-4333-8333-', 101)
    const c = uuid('33333333-3333-4333-8333-', 102)
    const projectA = uuid('44444444-4444-4444-8444-', 100)
    const projectB = uuid('55555555-5555-4555-8555-', 100)
    const session = uuid('66666666-6666-4666-8666-', 100)
    const entries: Array<[string, string]> = [
      [
        `adea.dev-layout.v2:${ACCOUNT}:${a}:node:${projectA}:${session}`,
        JSON.stringify({ projectId: projectA, sessionId: session, workspaceId: a }),
      ],
      [
        `adea:dev-chat-draft:v1:${ACCOUNT}/${a}/node/${session}`,
        JSON.stringify({ projectId: projectA, workspaceId: a }),
      ],
      ['adea.dev.last-selection.v1', JSON.stringify({ [a]: { projectId: projectA } })],
    ]
    const moves: Move[] = [
      {
        from: { workspaceId: a },
        to: { workspaceId: b },
        ids: { [projectA]: projectB },
      },
      { from: { workspaceId: b }, to: { workspaceId: c }, ids: { [projectB]: 'final-project' } },
    ]

    const expected = new RecordingStorage(entries)
    directMoves(expected, moves)
    const storage = new RecordingStorage(entries)
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    await settle({ moves, projects: [] }).run()
    expect(storage.snapshot()).toEqual(expected.snapshot())
    expect([...storage.items.values()].join('\n')).not.toContain(a)
    expect([...storage.items.values()].join('\n')).not.toContain(b)
  })

  test('a single move verifies its destination without changing keys, writes or removal errors', async () => {
    const { entries, moves } = fixture(1, 18)
    const single = moves[0]!
    const expected = new RecordingStorage(entries)
    directMoves(expected, [single])

    const storage = new RecordingStorage(entries)
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    await settle({ moves: [single], projects: [] }).run()
    expect(storage.snapshot()).toEqual(expected.snapshot())
    expect(storage.keyReads).toBe(expected.keyReads)
    expect(storage.setItemWrites).toBe(expected.setItemWrites)
    expect(storage.removeItemWrites).toBe(expected.removeItemWrites)
    expect(storage.getItemReads).toBe(expected.getItemReads)
  })

  test('a storage that refuses to list matches direct execution for every move', async () => {
    class RefusingStorage extends RecordingStorage {
      override key(index: number) {
        if (index === 2) throw new Error('storage listing refused')
        return super.key(index)
      }
    }
    const { entries, moves } = fixture(3, 12)
    const expected = new RefusingStorage(entries)
    for (const move of moves) moveDevScopeStorage(move as never, expected as never)
    const storage = new RefusingStorage(entries)
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    await settle({ moves, projects: [] }).run()
    expect(storage.snapshot()).toEqual(expected.snapshot())
    expect(storage.keyReads).toBe(expected.keyReads)
    expect(storage.setItemWrites).toBe(expected.setItemWrites)
    expect(storage.removeItemWrites).toBe(expected.removeItemWrites)
  })

  test('device keys, unrelated values and existing destinations are preserved', async () => {
    const from = uuid('33333333-3333-4333-8333-', 200)
    const projectId = uuid('44444444-4444-4444-8444-', 200)
    const session = uuid('66666666-6666-4666-8666-', 200)
    const sourceKey = `adea.dev-layout.v2:${ACCOUNT}:${from}:node:${projectId}:${session}`
    const targetKey = `adea.dev-layout.v2:${ACCOUNT}:${DESTINATION}:node:project-2:${session}`
    const entries: Array<[string, string]> = [
      [sourceKey, JSON.stringify({ projectId: projectId, workspaceId: from })],
      [targetKey, '{"account":"kept"}'],
      [`theme:${from}`, `not a dev key ${from}`],
      ['adea.dev.last-selection.v1', 'not json'],
    ]
    const moves: Move[] = [
      {
        from: { workspaceId: from },
        to: { workspaceId: DESTINATION },
        ids: { [projectId]: 'project-2' },
      },
    ]
    const expected = new RecordingStorage(entries)
    directMoves(expected, moves)
    const storage = new RecordingStorage(entries)
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    await settle({ moves, projects: [] }).run()
    expect(storage.snapshot()).toEqual(expected.snapshot())
    expect(storage.items.get(targetKey)).toBe('{"account":"kept"}')
    expect(storage.items.get(`theme:${from}`)).toBe(`not a dev key ${from}`)
    expect(storage.items.get('adea.dev.last-selection.v1')).toBe('not json')
    expect(storage.items.get(sourceKey)).toBeUndefined()
  })

  test('does not delete a source draft when another window removes its destination before verification', async () => {
    const from = uuid('33333333-3333-4333-8333-', 900)
    const sourceKey = `adea:dev-chat-draft:v1:${ACCOUNT}/${from}/node/session`
    const targetKey = `adea:dev-chat-draft:v1:${ACCOUNT}/${DESTINATION}/node/session`
    const draft = 'an unsaved draft'
    const moves: Move[] = [
      { from: { workspaceId: from }, to: { workspaceId: DESTINATION }, ids: {} },
    ]

    // Simulate a different window removing a shared localStorage key between the first
    // existence/copy check and the final read. A successful setItem is not a durable receipt.
    for (const existingDestination of [false, true]) {
      class ConcurrentStorage extends RecordingStorage {
        override getItem(key: string) {
          const value = super.getItem(key)
          if (existingDestination && key === targetKey && value !== null) super.removeItem(key)
          return value
        }

        override setItem(key: string, value: string) {
          super.setItem(key, value)
          if (!existingDestination && key === targetKey) super.removeItem(key)
        }
      }

      const entries: Array<[string, string]> = [[sourceKey, draft]]
      if (existingDestination) entries.push([targetKey, 'another draft'])
      const expected = new ConcurrentStorage(entries)
      directMoves(expected, moves)
      expect(expected.items.get(sourceKey)).toBe(draft)
      expect(expected.items.has(targetKey)).toBe(false)

      const storage = new ConcurrentStorage(entries)
      Object.defineProperty(globalThis, 'localStorage', {
        value: storage,
        configurable: true,
        writable: true,
      })
      await settle({ moves, projects: [] }).run()
      expect(storage.items.get(sourceKey)).toBe(draft)
      expect(storage.items.has(targetKey)).toBe(false)
      expect(storage.snapshot()).toEqual(expected.snapshot())
    }
  })

  test('unavailable storage still settles projects without throwing', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage blocked')
      },
    })
    const made: string[] = []
    const rig = settle(
      { moves: fixture(1, 2).moves, projects: [project('p1')] },
      {
        client: () => ({
          createProject: async (_workspaceId: string, input: { id: string }) => {
            made.push(input.id)
            return { project: { id: input.id, accent: null } as unknown as ProjectSummary }
          },
          updateProject: async () => ({ project: {} as ProjectSummary }),
          archiveProject: async () => ({ project: {} as ProjectSummary }),
        }),
      }
    )
    await rig.run()
    expect(made).toEqual(['p1'])
    expect(rig.settled).toEqual([{ workspaceId: WORKSPACE, projectIds: ['p1'] }])
  })

  test('empty carries and old shells do no storage, JSON, array-scan or project work', async () => {
    const storage = new RecordingStorage([['adea:rail-preference:v1', '{}']])
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    const includes = Array.prototype.includes
    let includesCalls = 0
    const empty = settle({ moves: [], projects: [] })
    try {
      ;(Array.prototype as any).includes = function (this: unknown[], ...args: unknown[]) {
        includesCalls += 1
        return (includes as any).apply(this, args)
      }
      await empty.run()
      const oldShell = settleCarriedProjects({
        workspaceId: WORKSPACE,
        invoke: () => Promise.reject(new Error('unknown command')),
        client: () => {
          throw new Error('client must not run')
        },
      })
      await oldShell
    } finally {
      ;(Array.prototype as any).includes = includes
    }
    expect(includesCalls).toBe(0)
    expect(empty.settled).toEqual([])
    expect(storage.keyReads + storage.lengthReads + storage.getItemReads).toBe(0)
    expect(storage.setItemWrites + storage.removeItemWrites).toBe(0)
  })

  test('storage write and removal failures match direct execution', async () => {
    class FlakyStorage extends RecordingStorage {
      override setItem(key: string, value: string) {
        if (key.includes('refuse-write')) throw new Error('write refused')
        super.setItem(key, value)
      }
      override removeItem(key: string) {
        if (key.includes('refuse-remove')) throw new Error('remove refused')
        super.removeItem(key)
      }
    }
    const from = uuid('33333333-3333-4333-8333-', 300)
    const entries: Array<[string, string]> = [
      [
        `adea.dev-layout.v2:${ACCOUNT}:${from}:node:project-w:${uuid('66666666-6666-4666-8666-', 300)}`,
        JSON.stringify({ projectId: 'project-w', workspaceId: from }),
      ],
      [
        `adea:dev-chat-draft:v1:${ACCOUNT}/${from}/node/refuse-remove`,
        JSON.stringify({ sessionId: 'refuse-remove', workspaceId: from }),
      ],
      ['adea.dev.last-selection.v1', JSON.stringify({ [from]: { projectId: 'project-w' } })],
    ]
    const moves: Move[] = [
      {
        from: { workspaceId: from },
        to: { workspaceId: DESTINATION },
        ids: { 'project-w': 'refuse-write-target' },
      },
    ]
    const expected = new FlakyStorage(entries)
    directMoves(expected as never, moves)
    const storage = new FlakyStorage(entries)
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true,
    })
    await settle({ moves, projects: [] }).run()
    expect(storage.snapshot()).toEqual(expected.snapshot())
  })

  test('randomized scope moves keep the same keys, order and values as direct execution', async () => {
    let seed = 0x5eed1234
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    for (let round = 0; round < 24; round += 1) {
      const moveCount = 2 + Math.floor(random() * 3)
      const entries: Array<[string, string]> = []
      const moves: Move[] = []
      for (let moveIndex = 0; moveIndex < moveCount; moveIndex += 1) {
        const from = uuid('33333333-3333-4333-8333-', 400 + round * 10 + moveIndex)
        const to =
          moveIndex === 0
            ? uuid('22222222-2222-4222-8222-', 400 + round)
            : uuid('33333333-3333-4333-8333-', 400 + round * 10 + moveIndex - 1)
        const ids: Record<string, string> = {}
        const keyCount = 4 + Math.floor(random() * 8)
        for (let keyIndex = 0; keyIndex < keyCount; keyIndex += 1) {
          const projectId = `project-${round}-${moveIndex}-${keyIndex}`
          const target = random() < 0.3 ? projectId : `moved-${projectId}`
          ids[projectId] = target
          const prefix = prefixes[(round + keyIndex) % prefixes.length]!
          const key = `${prefix}${ACCOUNT}:${from}:${projectId}:${keyIndex}`
          const value = JSON.stringify({
            projectId,
            workspaceId: from,
            nested: [target, random() < 0.2 ? from : 'plain'],
          })
          entries.push([key, value])
        }
        moves.push({ from: { workspaceId: from }, to: { workspaceId: to }, ids })
      }
      entries.push(['adea:rail-preference-fuzz:v1', `theme-${round}`])
      entries.push([
        'adea.dev.last-selection.v1',
        round % 3 === 0 ? 'not json' : JSON.stringify({}),
      ])
      const expected = new RecordingStorage(entries)
      directMoves(expected, moves)
      const storage = new RecordingStorage(entries)
      Object.defineProperty(globalThis, 'localStorage', {
        value: storage,
        configurable: true,
        writable: true,
      })
      await settle({ moves, projects: [] }).run()
      expect(storage.snapshot()).toEqual(expected.snapshot())
      expect([...storage.items.keys()]).toEqual([...expected.items.keys()])
    }
  })

  test('project actions preserve exact order, status classification and bounded operations', async () => {
    const statuses = [409, 503, 401, 408, 429, 404, 500, 403]
    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${index}`, {
        accent: index % 3 === 0 ? 'teal' : null,
        archived: index % 2 === 1,
      })
    )
    const calls: unknown[][] = []
    let createIndex = 0
    const rig = settle(
      { moves: [], projects },
      {
        client: () => ({
          createProject: async (workspaceId: string, input: Record<string, unknown>) => {
            const index = createIndex++
            calls.push(['create', workspaceId, input])
            if (index % 4 === 0) {
              const status = statuses[Math.floor(index / 4) % statuses.length]!
              throw new ApiClientError(`refused ${status}`, status)
            }
            return {
              project: { id: input.id, accent: null } as unknown as ProjectSummary,
            }
          },
          updateProject: async (workspaceId: string, id: string, input: unknown) => {
            calls.push(['update', workspaceId, id, input])
            return { project: { id, accent: 'teal' } as ProjectSummary }
          },
          archiveProject: async (workspaceId: string, id: string) => {
            calls.push(['archive', workspaceId, id])
            return { project: { id, accent: 'teal' } as ProjectSummary }
          },
        }),
      }
    )
    const includes = Array.prototype.includes
    let includesCalls = 0
    try {
      ;(Array.prototype as any).includes = function (this: unknown[], ...args: unknown[]) {
        includesCalls += 1
        return (includes as any).apply(this, args)
      }
      await rig.run()
    } finally {
      ;(Array.prototype as any).includes = includes
    }
    expect(includesCalls).toBe(0)
    const expectedCalls: unknown[][] = []
    const expectedMade: string[] = []
    for (let index = 0; index < projects.length; index += 1) {
      const item = projects[index]!
      const input = {
        id: item.projectId,
        name: item.name,
        iconKey: item.iconKey,
        sourceKind: item.sourceKind,
      }
      expectedCalls.push(['create', WORKSPACE, input])
      if (index % 4 === 0) {
        const status = statuses[Math.floor(index / 4) % statuses.length]!
        if (status >= 400 && status < 500 && ![401, 408, 429].includes(status))
          expectedMade.push(item.projectId)
        continue
      }
      if (item.accent)
        expectedCalls.push(['update', WORKSPACE, item.projectId, { accent: item.accent }])
      if (item.archived) expectedCalls.push(['archive', WORKSPACE, item.projectId])
      expectedMade.push(item.projectId)
    }
    expect(calls).toEqual(expectedCalls)
    expect(rig.settled).toEqual([{ workspaceId: WORKSPACE, projectIds: expectedMade }])
  })
})
