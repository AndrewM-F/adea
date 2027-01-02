// Correctness, operation bounds and cleanup for the desktop Dev runtime bridge's hot paths:
// projection mapping, JSON Buffer revival, git status invalidation decoding, event fan-out and
// diagnostic identity fencing. These run hermetically with no shell or server.
import { describe, expect, test } from 'bun:test'
import type { DevCommand, DevReply } from '@adea-ai/types/dev-runtime'

import {
  createCapabilitySnapshotReader,
  createDesktopEventSurface,
  createDesktopNativeSessionInventoryDiagnosticService,
  decodeStatusInvalidated,
  reviveBufferJson,
  toProjection,
} from '../src/lib/desktop-dev-runtime'

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

type OperationCounts = {
  arrayMethodCalls: number
  arrayCallbackVisits: number
  everyCalls: number
  everyVisits: number
  objectKeysCalls: number
  objectKeysKeys: number
  splitCalls: number
  stringifyCalls: number
  isIntegerCalls: number
  typedArrayFromCalls: number
}

function withOperationCounts<T>(run: () => T): { result: T; counts: OperationCounts } {
  const counts: OperationCounts = {
    arrayMethodCalls: 0,
    arrayCallbackVisits: 0,
    everyCalls: 0,
    everyVisits: 0,
    objectKeysCalls: 0,
    objectKeysKeys: 0,
    splitCalls: 0,
    stringifyCalls: 0,
    isIntegerCalls: 0,
    typedArrayFromCalls: 0,
  }
  type AnyFunction = (...args: unknown[]) => unknown
  const arrayMethods = ['some', 'map', 'filter', 'every', 'forEach', 'find'] as const
  const originalArray = new Map<string, AnyFunction>()
  for (const name of arrayMethods) {
    const method = (Array.prototype as unknown as Record<string, AnyFunction>)[name]!
    originalArray.set(name, method)
    ;(Array.prototype as unknown as Record<string, AnyFunction>)[name] = function (
      this: unknown[],
      callback: unknown,
      ...rest: unknown[]
    ) {
      counts.arrayMethodCalls += 1
      if (name === 'every') counts.everyCalls += 1
      if (typeof callback !== 'function') return Reflect.apply(method, this, [callback, ...rest])
      const wrapped = function (this: unknown, ...args: unknown[]) {
        counts.arrayCallbackVisits += 1
        if (name === 'every') counts.everyVisits += 1
        return Reflect.apply(callback as AnyFunction, this, args)
      }
      return Reflect.apply(method, this, [wrapped, ...rest])
    }
  }
  const originalSplit = String.prototype.split as unknown as AnyFunction
  const originalObjectKeys = Object.keys
  const originalStringify = JSON.stringify
  const originalIsInteger = Number.isInteger
  const originalFrom = Uint8Array.from
  ;(String.prototype as unknown as Record<string, AnyFunction>).split = function (
    this: string,
    ...args: unknown[]
  ) {
    counts.splitCalls += 1
    return Reflect.apply(originalSplit, this, args)
  }
  ;(Object as unknown as { keys: (value: object) => string[] }).keys = (value) => {
    counts.objectKeysCalls += 1
    const keys = originalObjectKeys(value)
    counts.objectKeysKeys += keys.length
    return keys
  }
  ;(JSON as unknown as Record<string, AnyFunction>).stringify = function (
    this: unknown,
    ...args: unknown[]
  ) {
    counts.stringifyCalls += 1
    return Reflect.apply(originalStringify, this, args)
  }
  ;(Number as unknown as Record<string, AnyFunction>).isInteger = function (
    this: unknown,
    ...args: unknown[]
  ) {
    counts.isIntegerCalls += 1
    return Reflect.apply(originalIsInteger, this, args)
  }
  ;(Uint8Array as unknown as Record<string, AnyFunction>).from = function (
    this: unknown,
    ...args: unknown[]
  ) {
    counts.typedArrayFromCalls += 1
    return Reflect.apply(originalFrom, this, args)
  }
  try {
    return { result: run(), counts }
  } finally {
    for (const [name, method] of originalArray)
      (Array.prototype as unknown as Record<string, AnyFunction>)[name] = method
    ;(String.prototype as unknown as Record<string, AnyFunction>).split = originalSplit
    ;(Object as unknown as { keys: typeof Object.keys }).keys = originalObjectKeys
    ;(JSON as unknown as { stringify: typeof JSON.stringify }).stringify = originalStringify
    ;(Number as unknown as { isInteger: typeof Number.isInteger }).isInteger = originalIsInteger
    ;(Uint8Array as unknown as { from: typeof Uint8Array.from }).from = originalFrom
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

function page<T>(items: readonly T[], extra: Record<string, unknown> = {}) {
  return { items, observedAt: '2026-10-15T00:00:00.000Z', ...extra }
}

function legacyLocalProjectName(root: string): string | undefined {
  const name = root.split(/[\\/]/).filter(Boolean).at(-1)
  return name && name.length <= 120 ? name : undefined
}

function countingDirectories(values: readonly unknown[]) {
  let indexReads = 0
  const array = new Proxy([...values], {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) indexReads += 1
      return Reflect.get(target, property, receiver)
    },
  })
  return { array, reads: () => indexReads }
}

describe('desktop dev projection hot paths', () => {
  test('projects every field, keeps order and optional-field absence, and never mutates input', () => {
    const projects = [
      {
        id: 'project-a',
        repoIds: ['repo-1', 'repo-2'],
        repos: [
          { repoId: 'repo-1', canonicalRoot: '/Users/me/Projects/app/' },
          { repoId: 'repo-2', canonicalRoot: '/Users/me/Projects/lib' },
        ],
        defaultBaseRef: 'main',
        version: 3,
        executionMode: 'worktree',
      },
      {
        id: 'project-b',
        repoIds: ['repo-3'],
        repos: [{ repoId: 'repo-3', canonicalRoot: '/data/r.git', layout: 'bare_managed' }],
      },
      { id: 'project-c', repoIds: [], repos: [] },
    ]
    const sessions = [
      {
        id: 'session-a',
        projectId: 'project-a',
        displayName: 'Fix login',
        worktreeId: 'worktree-a',
        lifecycle: 'failed',
        archived: true,
        terminalId: 'terminal-a',
        generation: 0,
        hasActivity: true,
        executionMode: 'sandbox',
        access: 'locked_read_only',
        sleep: {
          reason: 'idle',
          sleptAt: '2026-10-15T00:00:00.000Z',
          wakeFailure: { code: 'host_offline', message: 'machine did not answer' },
        },
      },
      {
        id: 'session-b',
        projectId: 'project-b',
        displayName: '   ',
        worktreeId: 'worktree-b',
        lifecycle: 'preparing',
        terminalId: '',
        generation: -1,
        executionMode: 'unknown-mode' as never,
        access: 'write',
        sleep: { reason: 'idle', sleptAt: 7 },
      },
    ]
    deepFreeze(projects)
    deepFreeze(sessions)
    const projection = toProjection(page(projects), page(sessions))
    expect(projection).toEqual({
      projects: [
        {
          id: 'project-a',
          repoIds: ['repo-1', 'repo-2'],
          branch: 'main',
          source: 'local_repo',
          localName: 'app',
          version: 3,
          executionMode: 'worktree',
          sessions: [
            {
              id: 'session-a',
              title: 'Fix login',
              worktreeId: 'worktree-a',
              state: 'archived',
              terminalId: 'terminal-a',
              generation: 0,
              hasActivity: true,
              executionMode: 'sandbox',
              access: 'locked_read_only',
              sleep: {
                reason: 'idle',
                sleptAt: '2026-10-15T00:00:00.000Z',
                wakeFailure: { code: 'host_offline', message: 'machine did not answer' },
              },
            },
          ],
        },
        {
          id: 'project-b',
          repoIds: ['repo-3'],
          branch: '',
          source: 'remote_only',
          localName: 'r.git',
          sessions: [
            {
              id: 'session-b',
              title: expect.stringMatching(/^[A-Z][a-z]+ [A-Z][a-z]+$/),
              worktreeId: 'worktree-b',
              state: 'preparing',
            },
          ],
        },
        { id: 'project-c', repoIds: [], branch: '', source: 'none', sessions: [] },
      ],
    })
    expect(projection.projects[1]!.sessions[0]).not.toHaveProperty('terminalId')
    expect(projection.projects[1]!.sessions[0]).not.toHaveProperty('sleep')
  })

  test('derives the same local project name as split/filter for path edge cases', () => {
    const roots = [
      '',
      '/',
      '\\',
      '///',
      '/srv/code/app/',
      'C:\\code\\win-app',
      'C:\\code\\win-app\\\\',
      '/srv//code///app',
      'app',
      '   ',
      '/srv/code/app\\',
      `/srv/${'x'.repeat(120)}`,
      `/srv/${'x'.repeat(121)}`,
      `/srv/${'x'.repeat(120)}/`,
      `/srv/${'x'.repeat(119)}`,
      `/${'x'.repeat(120)}/`,
    ]
    for (const root of roots) {
      const projection = toProjection(
        page([
          {
            id: 'project',
            repoIds: ['repo'],
            repos: [{ repoId: 'repo', canonicalRoot: root }],
          },
        ]),
        page([])
      )
      expect(projection.projects[0]?.localName).toBe(legacyLocalProjectName(root))
    }
  })

  test('reads each project and session field once and avoids split and array callbacks', () => {
    const reads = {
      repos: 0,
      canonicalRoot: 0,
      sleep: 0,
      sleepReason: 0,
      sleepWakeFailure: 0,
      displayName: 0,
    }
    const projectCount = 40
    const sessionCount = 240
    const projects = Array.from({ length: projectCount }, (_, index) => {
      const repos = [
        { repoId: `repo-${index}`, canonicalRoot: `/srv/workspace-${index}/app-${index}` },
      ]
      const project: Record<string, unknown> = {
        id: `project-${index}`,
        repoIds: [`repo-${index}`],
        defaultBaseRef: 'main',
        version: 1,
      }
      Object.defineProperty(project, 'repos', {
        enumerable: true,
        get() {
          reads.repos += 1
          return repos
        },
      })
      Object.defineProperty(repos[0]!, 'canonicalRoot', {
        enumerable: true,
        get() {
          reads.canonicalRoot += 1
          return `/srv/workspace-${index}/app-${index}`
        },
      })
      return project
    })
    const sessions = Array.from({ length: sessionCount }, (_, index) => {
      const sleep = {
        reason: index % 2 === 0 ? 'idle' : 'manual',
        sleptAt: '2026-10-15T00:00:00.000Z',
        wakeFailure: { code: 'host_offline', message: 'offline' },
      }
      Object.defineProperty(sleep, 'reason', {
        enumerable: true,
        get() {
          reads.sleepReason += 1
          return index % 2 === 0 ? 'idle' : 'manual'
        },
      })
      Object.defineProperty(sleep, 'wakeFailure', {
        enumerable: true,
        get() {
          reads.sleepWakeFailure += 1
          return { code: 'host_offline', message: 'offline' }
        },
      })
      const session: Record<string, unknown> = {
        id: `session-${index}`,
        projectId: `project-${index % projectCount}`,
        worktreeId: `worktree-${index % 20}`,
        lifecycle: 'ready',
      }
      Object.defineProperty(session, 'sleep', {
        enumerable: true,
        get() {
          reads.sleep += 1
          return sleep
        },
      })
      Object.defineProperty(session, 'displayName', {
        enumerable: true,
        get() {
          reads.displayName += 1
          return index % 3 === 0 ? '' : `Session ${index}`
        },
      })
      return session
    })
    const { result, counts } = withOperationCounts(() =>
      toProjection(page(projects), page(sessions))
    )
    expect(result.projects).toHaveLength(projectCount)
    expect(result.projects.flatMap((project) => project.sessions)).toHaveLength(sessionCount)
    expect(reads).toEqual({
      repos: projectCount,
      canonicalRoot: projectCount,
      sleep: sessionCount,
      sleepReason: sessionCount,
      sleepWakeFailure: sessionCount,
      displayName: sessionCount,
    })
    expect(counts.splitCalls).toBe(0)
    expect(counts.objectKeysCalls).toBe(0)
    expect(counts.arrayMethodCalls).toBeLessThanOrEqual(1)
    expect(counts.arrayCallbackVisits).toBeLessThanOrEqual(projectCount)
    expect(counts.everyCalls).toBe(0)
  })
})

describe('desktop dev reply revival hot paths', () => {
  test('revives exact Buffer shapes including empty and non-enumerable metadata', () => {
    const empty = reviveBufferJson({ type: 'Buffer', data: [] })
    expect(empty).toBeInstanceOf(Uint8Array)
    expect(empty).toHaveLength(0)
    const hidden = { type: 'Buffer', data: [1, 2] } as Record<string, unknown>
    Object.defineProperty(hidden, 'hidden', { value: true, enumerable: false })
    expect(reviveBufferJson<unknown>(hidden)).toEqual(new Uint8Array([1, 2]))
    const nested = reviveBufferJson<{
      a: unknown[]
      b: unknown
      c: unknown
      d: unknown
    }>({
      a: [{ type: 'Buffer', data: [35, 32] }],
      b: { type: 'Buffer', data: [1, 256] },
      c: { type: 'Buffer', data: [1, 1.5] },
      d: { type: 'Buffer', data: [1], extra: true },
    })
    expect(nested.a[0]).toEqual(new Uint8Array([35, 32]))
    expect(nested.b).toEqual({ type: 'Buffer', data: [1, 256] })
    expect(nested.c).toEqual({ type: 'Buffer', data: [1, 1.5] })
    expect(nested.d).toEqual({ type: 'Buffer', data: [1], extra: true })
  })

  test('does not walk already-typed byte arrays and ignores inherited properties', () => {
    const bytes = new Uint8Array(1024)
    bytes[0] = 7
    const inherited = { polluted: { type: 'Buffer', data: [1] } }
    const envelope = Object.create(inherited) as Record<string, unknown>
    envelope.bytes = bytes
    envelope.nested = { list: [1, 2, 3] }
    const { result, counts } = withOperationCounts(() => reviveBufferJson(envelope))
    expect(result).toBe(envelope)
    expect(result.bytes).toBe(bytes)
    expect(result.bytes).toEqual(bytes)
    expect(Object.hasOwn(result, 'polluted')).toBe(false)
    expect(result.polluted).toBe(inherited.polluted)
    expect(counts.objectKeysCalls).toBe(0)
    expect(counts.arrayMethodCalls).toBe(0)
    expect(counts.everyCalls).toBe(0)
    expect(counts.typedArrayFromCalls).toBe(0)
  })

  test('validates bytes once with a direct copy and fails fast on a malformed byte', () => {
    const valid = { type: 'Buffer', data: Array.from({ length: 512 }, (_, index) => index % 256) }
    const { result, counts } = withOperationCounts(() => reviveBufferJson(valid))
    expect(result).toBeInstanceOf(Uint8Array)
    expect(Array.from(result as unknown as Uint8Array).slice(0, 4)).toEqual([0, 1, 2, 3])
    expect(counts.objectKeysCalls).toBe(0)
    expect(counts.arrayMethodCalls).toBe(0)
    expect(counts.everyCalls).toBe(0)
    expect(counts.typedArrayFromCalls).toBe(0)
    expect(counts.isIntegerCalls).toBe(512)
    const invalidData = Array.from({ length: 1_000 }, () => 1)
    invalidData[5] = 999
    const invalid = { type: 'Buffer', data: invalidData }
    const { result: untouched, counts: invalidCounts } = withOperationCounts(() =>
      reviveBufferJson(invalid)
    )
    expect(untouched).toBe(invalid)
    expect(invalidCounts.isIntegerCalls).toBe(6)
    expect(invalidCounts.everyCalls).toBe(0)
  })
})

describe('desktop status invalidation event hot paths', () => {
  const base = {
    worktreeId: 'worktree-1',
    generation: 4,
    revision: 12,
    reason: 'tree_changed' as const,
  }

  test('validates and copies directories once, and returns isolated strings', () => {
    const input = ['src', 'src/lib', '']
    const { array, reads } = countingDirectories(input)
    const { result, counts } = withOperationCounts(() =>
      decodeStatusInvalidated({ ...base, directories: array })
    )
    expect(result).toEqual({ ...base, directories: ['src', 'src/lib', ''] })
    expect(reads()).toBe(input.length)
    expect(counts.arrayMethodCalls).toBe(0)
    expect(counts.everyCalls).toBe(0)
    expect(result?.directories).not.toBe(array)
    ;(result!.directories as string[]).push('mutated')
    expect(input).toEqual(['src', 'src/lib', ''])
  })

  test('widens malformed or oversized directories without scanning the whole list', () => {
    const bad = countingDirectories(['ok', 'also-ok', 7])
    expect(decodeStatusInvalidated({ ...base, directories: bad.array })?.directories).toBe('all')
    expect(bad.reads()).toBe(3)
    const huge = countingDirectories(Array.from({ length: 1_000 }, (_, i) => `d${i}`))
    expect(decodeStatusInvalidated({ ...base, directories: huge.array })?.directories).toBe('all')
    expect(huge.reads()).toBe(0)
    const sparse: string[] = []
    sparse.length = 2
    expect(decodeStatusInvalidated({ ...base, directories: sparse })?.directories).toBe('all')
    for (const directories of [
      'src',
      [1],
      ['src', null],
      ['x'.repeat(4_097)],
      Array.from({ length: 257 }, (_, at) => `d${at}`),
    ])
      expect(decodeStatusInvalidated({ ...base, directories })?.directories).toBe('all')
  })

  test('drops malformed frames and optional unknown fields', () => {
    expect(decodeStatusInvalidated(undefined)).toBeUndefined()
    expect(decodeStatusInvalidated({ ...base, generation: 1.5 })).toBeUndefined()
    expect(decodeStatusInvalidated({ ...base, reason: 'surprise' })).toBeUndefined()
    expect(decodeStatusInvalidated({ ...base, directories: undefined })).not.toHaveProperty(
      'directories'
    )
    expect(decodeStatusInvalidated({ ...base, extra: 'secret' })).toEqual(base)
  })
})

type FakeBridge = {
  bridge: {
    invoke: () => Promise<void>
    listen: (event: string, handler: (payload: unknown) => void) => Promise<() => void>
  }
  emit: (payload: unknown) => void
  listens: () => number
  closes: () => number
}

function fakeBridge(): FakeBridge {
  let handler: ((payload: unknown) => void) | undefined
  let listens = 0
  let closes = 0
  return {
    bridge: {
      invoke: () => Promise.resolve(),
      listen: (_event, onEvent) => {
        listens += 1
        handler = onEvent
        return Promise.resolve(() => {
          if (handler === onEvent) closes += 1
          handler = undefined
        })
      },
    },
    emit: (payload) => handler?.({ payload }),
    listens: () => listens,
    closes: () => closes,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

function grantedSnapshotExecute(counters: { calls: number }) {
  return (command: DevCommand): Promise<DevReply> => {
    counters.calls += 1
    return Promise.resolve({
      schemaVersion: 1,
      operation: command.operation,
      requestId: command.requestId,
      ok: true,
      value: {
        scope: SCOPE,
        granted: ['dev.git.read'],
        unavailable: [],
        channelGeneration: 1,
        observedAt: '',
      },
      observedAt: '',
    })
  }
}

describe('desktop event surface reconnect and dispose cleanup', () => {
  test('decodes one frame once for all subscribers and reopens exactly one listener per reconnect', async () => {
    const fake = fakeBridge()
    const executeCounters = { calls: 0 }
    const surface = createDesktopEventSurface({
      bridge: fake.bridge,
      execute: grantedSnapshotExecute(executeCounters),
    })
    if (!surface) throw new Error('surface expected')
    const received: unknown[] = []
    const { array, reads } = (() => {
      let indexReads = 0
      const values = Array.from({ length: 32 }, (_, index) => `src/module-${index}`)
      const proxy = new Proxy([...values], {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) indexReads += 1
          return Reflect.get(target, property, receiver)
        },
      })
      return { array: proxy, reads: () => indexReads }
    })()
    const statusEvent = {
      worktreeId: 'worktree-1',
      generation: 2,
      revision: 9,
      reason: 'tree_changed',
      directories: array,
    }
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const disposers = Array.from({ length: 3 }, () =>
        surface.on('git.statusInvalidated', SCOPE, (event) => received.push(event))
      )
      await flushMicrotasks()
      expect(fake.listens()).toBe(cycle + 1)
      expect(executeCounters.calls).toBe(1)
      const before = reads()
      fake.emit(statusEvent)
      expect(reads() - before).toBe(32)
      fake.emit({ garbage: true })
      expect(reads() - before).toBe(32)
      expect(received).toHaveLength((cycle + 1) * 3)
      for (const dispose of disposers) dispose()
      disposers[0]!()
      await flushMicrotasks()
      expect(fake.closes()).toBe(cycle + 1)
      fake.emit(statusEvent)
      expect(received).toHaveLength((cycle + 1) * 3)
    }
    expect(fake.listens()).toBe(5)
  })

  test('capability snapshots share in-flight and warm reads, and never cache refusals', async () => {
    let clock = 0
    let calls = 0
    const grant = grantedSnapshotExecute({ calls: 0 })
    const reader = createCapabilitySnapshotReader(
      (command) => {
        calls += 1
        return grant(command)
      },
      { ttlMs: 500, now: () => clock }
    )
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => reader(SCOPE)))
    expect(calls).toBe(1)
    expect(new Set(concurrent).size).toBe(1)
    for (let index = 0; index < 10; index += 1) await reader(SCOPE)
    expect(calls).toBe(1)
    clock = 499
    await reader(SCOPE)
    expect(calls).toBe(1)
    clock = 500
    await reader(SCOPE)
    expect(calls).toBe(2)
    let refusedCalls = 0
    const refused = createCapabilitySnapshotReader((command) => {
      refusedCalls += 1
      return Promise.resolve({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: false,
        error: { code: 'capability_denied', retryable: false, message: 'no', observedAt: '' },
      } as unknown as DevReply)
    })
    await refused(SCOPE)
    await refused(SCOPE)
    expect(refusedCalls).toBe(2)
  })
})

describe('desktop diagnostic identity fencing', () => {
  test('fences identity changes without JSON serialization or leaking identifiers', () => {
    let currentScope = { ...SCOPE }
    let ready = true
    const service = {
      state: () => (ready ? ({ status: 'ready' } as const) : ({ status: 'unavailable' } as const)),
      preferenceScope: () => currentScope,
      execute: async () => ({}) as DevReply,
    }
    const diagnostic = createDesktopNativeSessionInventoryDiagnosticService(
      service as unknown as Parameters<
        typeof createDesktopNativeSessionInventoryDiagnosticService
      >[0]
    )
    const { result: stable, counts } = withOperationCounts(() => diagnostic.scopeIdentity())
    expect(counts.stringifyCalls).toBe(0)
    expect(stable).toBe('native-session-binding-1')
    expect(diagnostic.scopeIdentity()).toBe(stable)
    expect(stable).not.toContain(SCOPE.accountId)
    expect(stable).not.toContain(SCOPE.workspaceId)
    expect(stable).not.toContain(SCOPE.runtimeNodeId)
    currentScope = { ...currentScope, workspaceId: '00000000-0000-4000-8000-000000000009' }
    expect(diagnostic.scopeIdentity()).toBe('native-session-binding-2')
    currentScope = { ...currentScope, runtimeNodeId: '00000000-0000-4000-8000-000000000008' }
    expect(diagnostic.scopeIdentity()).toBe('native-session-binding-3')
    currentScope = { ...currentScope, accountId: '00000000-0000-4000-8000-000000000007' }
    expect(diagnostic.scopeIdentity()).toBe('native-session-binding-4')
    ready = false
    expect(diagnostic.scopeIdentity()).toBeUndefined()
    let context = 'context-a'
    const bound = createDesktopNativeSessionInventoryDiagnosticService(
      service as unknown as Parameters<
        typeof createDesktopNativeSessionInventoryDiagnosticService
      >[0],
      { authorizationContext: () => context }
    )
    ready = true
    expect(bound.scopeIdentity()).toBe('native-session-binding-1')
    context = 'context-b'
    expect(bound.scopeIdentity()).toBeUndefined()
  })
})
