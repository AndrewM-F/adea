// Review, diff and source projections stay linear and bounded on large remote payloads.
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import type { DiffHunk, GitStatusEntry, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

const asked: PeerDevRequest[] = []
let answers: Record<string, (request: PeerDevRequest) => unknown> = {}
class Refused {
  constructor(
    readonly code: string,
    readonly message: string,
    readonly retryable = false
  ) {}
}
const refusal = (code: string, message: string, retryable: boolean) => ({
  ok: false as const,
  error: { code, message, retryable, userAction: 'none', correlationId: 'c' },
})
const relay = await import('@adea-ai/workspace-ui/machine-relay')
const answerWords = await import('@adea-ai/types/peer-dev-answer')
void mock.module('@adea-ai/workspace-ui/machine-relay', () => ({
  ...relay,
  createAccountPeerLink: async () => ({
    send: async (_machineId: string, request: PeerDevRequest) => {
      asked.push(request)
      return answers[request.operation]?.(request)
    },
  }),
}))
void mock.module('@adea-ai/types/peer-dev-answer', () => ({
  ...answerWords,
  unwrapPeerAnswer: (answer: unknown) => {
    if (answer instanceof Refused)
      throw refusal(answer.code, answer.message, answer.retryable).error
    return answer
  },
}))
afterAll(() => mock.restore())

const {
  catchUpRemoteEvents,
  commitRemoteChanges,
  diffHunkText,
  mergeRemoteEvents,
  readRemoteChanges,
  readRemoteFileDiff,
  remoteChanges,
  remoteSource,
} = await import('../src/lib/remote-dev-review')

const machine = { machineId: 'account:m', name: 'Studio' }
const HEAD = 'a'.repeat(40)
const path = (relativePath: string) =>
  ({ worktreeId: 'wt', rootIdentity: { mtimeNs: '1', size: '1' }, relativePath }) as const
const entry = (name: string, staged: string, unstaged: string, untracked = false) =>
  ({ path: path(name), staged, unstaged, untracked }) as unknown as GitStatusEntry
const hunk = (name: string, ...lines: [DiffHunk['lines'][number]['kind'], string][]): DiffHunk => ({
  path: path(name),
  oldStart: 1,
  oldLines: 1,
  newStart: 1,
  newLines: 2,
  lines: lines.map(([kind, text]) => ({ kind, text })),
})
const status = (entries: readonly GitStatusEntry[], extra: object = {}) => ({
  worktreeId: 'wt',
  headSha: HEAD,
  headRef: 'refs/heads/feat/x',
  indexSha: 'index-1',
  entries,
  observedAt: 't',
  ...extra,
})
const tree = { id: 'wt', generation: 4, repoId: 'repo', baseRef: 'refs/heads/main' }
const event = (seq: number, id = String(seq)) =>
  ({ seq: String(seq), id }) as unknown as RuntimeEvent

beforeEach(() => {
  asked.length = 0
  answers = {
    'dev.worktree.list': () => ({ items: [tree] }),
    'dev.git.diff': () => ({ items: [] }),
    'dev.git.status': () => status([entry('a.ts', '.', 'M')]),
  }
})

type Reads = { index: number; iterators: number; lengths: number }
function counted<T>(values: readonly T[]) {
  const reads: Reads = { index: 0, iterators: 0, lengths: 0 }
  const proxy = new Proxy(values, {
    get(target, property, receiver) {
      if (typeof property === 'string') {
        if (property === 'length') reads.lengths += 1
        else if (/^(0|[1-9]\d*)$/.test(property)) reads.index += 1
      } else if (property === Symbol.iterator) reads.iterators += 1
      return Reflect.get(target, property, receiver)
    },
  })
  return { proxy, reads }
}
const resetReads = (reads: Reads) => {
  reads.index = 0
  reads.iterators = 0
  reads.lengths = 0
}

function countArrayMethods() {
  const proto = Array.prototype as any
  const names = ['map', 'filter', 'reduce', 'toSorted', 'sort', 'join', 'flat'] as const
  const original: Record<string, unknown> = {}
  const calls: Record<string, number> = {}
  for (const name of names) {
    original[name] = proto[name]
    calls[name] = 0
    proto[name] = function (this: unknown, ...args: unknown[]) {
      calls[name]! += 1
      return (original[name] as (...values: unknown[]) => unknown).apply(this, args)
    }
  }
  return {
    calls,
    restore: () => {
      for (const name of names) proto[name] = original[name]
    },
  }
}

function countMaps() {
  const NativeMap = globalThis.Map
  let constructed = 0
  class TrackingMap extends NativeMap {
    constructor(...args: any[]) {
      super(...args)
      constructed += 1
    }
  }
  globalThis.Map = TrackingMap as unknown as MapConstructor
  return {
    get constructed() {
      return constructed
    },
    restore: () => {
      globalThis.Map = NativeMap
    },
  }
}

describe('remote changes projection', () => {
  test('scans each entry, hunk and line once, with deterministic order and counts', () => {
    const entries = [
      entry('z.ts', 'U', 'U'),
      entry('b.ts', 'A', '.'),
      entry('a.ts', '.', 'D'),
      entry('u.ts', '?', '?', true),
    ]
    const linesByHunk = [
      [
        ['add', 'one'],
        ['context', 'two'],
        ['delete', 'three'],
      ],
      [
        ['delete', 'four'],
        ['add', 'five'],
      ],
    ] as [DiffHunk['lines'][number]['kind'], string][][]
    const hunkReads: Reads[] = []
    const trackedHunks = counted(
      linesByHunk.map((lines, index) => {
        const built = hunk(index === 0 ? 'a.ts' : 'b.ts', ...lines)
        const tracked = counted(built.lines)
        hunkReads.push(tracked.reads)
        return { ...built, lines: tracked.proxy } as DiffHunk
      })
    )
    const trackedEntries = counted(entries)
    const methods = countArrayMethods()
    const maps = countMaps()
    let files: ReturnType<typeof remoteChanges>
    try {
      files = remoteChanges(trackedEntries.proxy, trackedHunks.proxy)
    } finally {
      methods.restore()
      maps.restore()
    }
    expect(
      files.map((file) => [file.path, file.kind, file.staged, file.additions, file.deletions])
    ).toEqual([
      ['z.ts', 'conflicted', true, undefined, undefined],
      ...[
        ['a.ts', 'deleted', false, 1, 1],
        ['b.ts', 'added', true, 1, 1],
        ['u.ts', 'added', false, undefined, undefined],
      ].toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
    ])
    expect(trackedEntries.reads.index).toBe(entries.length)
    expect(trackedEntries.reads.iterators).toBe(0)
    expect(trackedHunks.reads.index).toBe(linesByHunk.length)
    expect(trackedHunks.reads.iterators).toBe(0)
    expect(hunkReads.reduce((sum, reads) => sum + reads.index, 0)).toBe(
      linesByHunk.reduce((sum, lines) => sum + lines.length, 0)
    )
    expect(methods.calls.map).toBe(0)
    expect(methods.calls.filter).toBe(0)
    expect(methods.calls.reduce).toBe(0)
    expect(methods.calls.toSorted).toBe(0)
    expect(methods.calls.sort).toBe(1)
    expect(maps.constructed).toBe(1)
    expect(entries.map((each) => each.path.relativePath)).toEqual(['z.ts', 'b.ts', 'a.ts', 'u.ts'])
  })

  test('readRemoteChanges sums both diff sides without copying them together', async () => {
    const entries = [entry('a.ts', '.', 'M'), entry('b.ts', 'A', '.'), entry('c.ts', 'U', 'U')]
    const trackedEntries = counted(entries)
    const worktreeHunk = hunk('a.ts', ['add', 'x'], ['add', 'y'], ['delete', 'z'])
    const stagedHunk = hunk('b.ts', ['add', 'q'])
    const worktreeLines = counted(worktreeHunk.lines)
    const stagedLines = counted(stagedHunk.lines)
    const worktreeItems = counted([{ ...worktreeHunk, lines: worktreeLines.proxy } as DiffHunk])
    const stagedItems = counted([{ ...stagedHunk, lines: stagedLines.proxy } as DiffHunk])
    answers = {
      'dev.worktree.list': () => ({ items: [tree] }),
      'dev.git.status': () => status(trackedEntries.proxy),
      'dev.git.diff': (request) => ({
        items:
          (request.body as { mode: string }).mode === 'worktree'
            ? worktreeItems.proxy
            : stagedItems.proxy,
      }),
    }
    const changes = await readRemoteChanges('ws', machine, { worktreeId: 'wt' })
    expect(
      changes.files.map((file) => [file.path, file.kind, file.additions, file.deletions])
    ).toEqual([
      ['c.ts', 'conflicted', undefined, undefined],
      ['a.ts', 'modified', 2, 1],
      ['b.ts', 'added', 1, 0],
    ])
    expect(changes).toMatchObject({
      branch: 'feat/x',
      baseBranch: 'main',
      additions: 3,
      deletions: 1,
    })
    expect(trackedEntries.reads.index).toBe(entries.length)
    expect(trackedEntries.reads.iterators).toBe(0)
    expect(worktreeItems.reads.iterators).toBe(0)
    expect(stagedItems.reads.iterators).toBe(0)
    expect(worktreeLines.reads.index + stagedLines.reads.index).toBe(4)
    expect(changes.files.find((file) => file.path === 'a.ts')?.entry).toBe(entries[0]!)
  })

  test('a failed side leaves the list and line totals usable', async () => {
    const worktreeHunk = hunk('a.ts', ['add', 'x'], ['delete', 'y'])
    answers['dev.git.status'] = () => status([entry('a.ts', '.', 'M')])
    answers['dev.git.diff'] = (request) =>
      (request.body as { mode: string }).mode === 'staged'
        ? new Refused('limit_exceeded', 'Too large', true)
        : { items: [worktreeHunk] }
    const changes = await readRemoteChanges('ws', machine, { worktreeId: 'wt' })
    expect(changes.files.map((file) => file.path)).toEqual(['a.ts'])
    expect(changes).toMatchObject({ additions: 1, deletions: 1 })
  })
})

describe('remote source and diff rendering', () => {
  test('refuses binary content before decoding and honors the source byte window', () => {
    const nativeDecode = TextDecoder.prototype.decode
    let decodes = 0
    const decode = spyOn(TextDecoder.prototype, 'decode').mockImplementation(function (
      this: TextDecoder,
      ...args: Parameters<TextDecoder['decode']>
    ) {
      decodes += 1
      return nativeDecode.apply(this, args)
    })
    try {
      for (const bytes of [Uint8Array.of(0, 97), Uint8Array.of(97, 0, 98), Uint8Array.of(97, 0)]) {
        expect(() => remoteSource({ bytes: Buffer.from(bytes).toString('base64') })).toThrow(
          'This file is not text.'
        )
      }
      expect(decodes).toBe(0)
      const utf8 = new TextEncoder().encode('héllo 😀')
      expect(remoteSource({ bytes: Buffer.from(utf8).toString('base64'), eof: true })).toEqual({
        text: 'héllo 😀',
        truncated: false,
      })
      expect(decodes).toBe(1)
      const limit = 96 * 1024
      const atLimit = Buffer.from('a'.repeat(limit)).toString('base64')
      const belowLimit = Buffer.from('a'.repeat(limit - 1)).toString('base64')
      expect(remoteSource({ bytes: atLimit }).truncated).toBe(true)
      expect(remoteSource({ bytes: atLimit, eof: true }).truncated).toBe(false)
      expect(remoteSource({ bytes: belowLimit }).truncated).toBe(false)
      expect(remoteSource({ bytes: belowLimit, eof: false }).truncated).toBe(true)
      expect(() => remoteSource({ bytes: 'not base64***' })).toThrow()
    } finally {
      decode.mockRestore()
    }
  })

  test('diffHunkText builds one hunk linearly without map/join intermediates', () => {
    const lines: DiffHunk['lines'] = Array.from({ length: 200 }, (_, index) => ({
      kind: index % 3 === 0 ? 'add' : index % 3 === 1 ? 'delete' : 'context',
      text: `line ${index}`,
    }))
    const marks = { add: '+', delete: '-', context: ' ' } as const
    const expected =
      '@@ -2,3 +4,5 @@\n' + lines.map((line) => `${marks[line.kind]}${line.text}`).join('\n')
    const tracked = counted(lines)
    const target: DiffHunk = {
      path: path('a.ts'),
      oldStart: 2,
      oldLines: 3,
      newStart: 4,
      newLines: 5,
      lines: tracked.proxy,
    }
    const methods = countArrayMethods()
    let text = ''
    try {
      text = diffHunkText(target)
    } finally {
      methods.restore()
    }
    expect(text).toBe(expected)
    expect(tracked.reads.index).toBe(lines.length)
    expect(tracked.reads.iterators).toBe(0)
    expect(methods.calls.map).toBe(0)
    expect(methods.calls.join).toBe(0)
  })

  test('a one-sided file diff avoids copying and keeps staged before worktree', async () => {
    const staged = hunk('staged.ts', ['add', 'x'])
    const unstaged = hunk('worktree.ts', ['add', 'y'])
    let stagedItems: DiffHunk[] = [staged]
    let worktreeItems: DiffHunk[] = [unstaged]
    answers['dev.git.diff'] = (request) => ({
      items: (request.body as { mode: string }).mode === 'staged' ? stagedItems : worktreeItems,
    })
    let result = await readRemoteFileDiff(
      'ws',
      machine,
      { checkout: { id: 'wt', generation: 4 } },
      { entry: entry('a.ts', '.', 'M') }
    )
    expect(result).toEqual([staged, unstaged])
    expect(result).not.toBe(stagedItems)
    expect(result).not.toBe(worktreeItems)
    stagedItems = []
    worktreeItems = [unstaged]
    result = await readRemoteFileDiff(
      'ws',
      machine,
      { checkout: { id: 'wt', generation: 4 } },
      { entry: entry('a.ts', '.', 'M') }
    )
    expect(result).toBe(worktreeItems)
  })

  test('a retryable limit refusal is not retried as a large file', async () => {
    const limits: number[] = []
    answers['dev.git.diff'] = (request) => {
      limits.push((request.body as { limit: number }).limit)
      return new Refused('limit_exceeded', 'Busy', true)
    }
    await expect(
      readRemoteFileDiff(
        'ws',
        machine,
        { checkout: { id: 'wt', generation: 4 } },
        { entry: entry('a.ts', '.', 'M') }
      )
    ).rejects.toMatchObject({ code: 'limit_exceeded' })
    expect(limits).toEqual([200, 200])
  })
})

describe('remote event merging', () => {
  test('an unchanged sorted refresh stays identity-preserving and bounded', () => {
    const events = Array.from({ length: 5000 }, (_, index) => event(index + 1))
    const shown = counted(events)
    const duplicate = counted(events.slice(-20))
    const methods = countArrayMethods()
    const maps = countMaps()
    let first: readonly RuntimeEvent[]
    let second: readonly RuntimeEvent[]
    let firstReads = 0
    let secondReads = 0
    try {
      resetReads(shown.reads)
      resetReads(duplicate.reads)
      first = mergeRemoteEvents(shown.proxy, duplicate.proxy)
      firstReads = shown.reads.index
      resetReads(shown.reads)
      resetReads(duplicate.reads)
      second = mergeRemoteEvents(shown.proxy, duplicate.proxy)
      secondReads = shown.reads.index
    } finally {
      methods.restore()
      maps.restore()
    }
    expect(first).toBe(shown.proxy)
    expect(second).toBe(shown.proxy)
    expect(firstReads).toBeLessThan(events.length + 500)
    expect(secondReads).toBeLessThan(500)
    expect(shown.reads.iterators).toBe(0)
    expect(methods.calls.map).toBe(0)
    expect(methods.calls.toSorted).toBe(0)
    expect(methods.calls.sort).toBe(0)
    expect(maps.constructed).toBe(0)
  })

  test('new sorted events merge in order without sorting or touching payloads', () => {
    const events = Array.from({ length: 5000 }, (_, index) => event(index + 1))
    const added = Array.from({ length: 100 }, (_, index) => event(5001 + index))
    const shown = counted(events)
    const later = counted(added)
    expect(mergeRemoteEvents(shown.proxy, later.proxy)).toHaveLength(5100)
    resetReads(shown.reads)
    resetReads(later.reads)
    const methods = countArrayMethods()
    const maps = countMaps()
    let merged: readonly RuntimeEvent[]
    let shownReads = 0
    let laterReads = 0
    try {
      merged = mergeRemoteEvents(shown.proxy, later.proxy)
      shownReads = shown.reads.index
      laterReads = later.reads.index
    } finally {
      methods.restore()
      maps.restore()
    }
    expect(merged.length).toBe(5100)
    expect(merged[0]).toBe(events[0]!)
    expect(merged[4999]).toBe(events[4999]!)
    expect(merged[5000]).toBe(added[0]!)
    expect(shown.reads.iterators).toBe(0)
    expect(later.reads.iterators).toBe(0)
    expect(shownReads).toBeLessThanOrEqual(events.length + 150)
    expect(laterReads).toBeLessThanOrEqual(added.length + 50)
    expect(methods.calls.map).toBe(0)
    expect(methods.calls.toSorted).toBe(0)
    expect(methods.calls.sort).toBe(0)
    expect(maps.constructed).toBe(0)
  })

  test('duplicate, unsorted and colliding sequences keep the machine order and earlier wins', () => {
    const earlier = [event(1, 'old'), event(2, 'a')]
    const later = [event(1, 'new'), event(4, 'b'), event(3, 'c')]
    const merged = mergeRemoteEvents(earlier, later)
    expect(merged.map((item) => (item as unknown as { id: string }).id)).toEqual([
      'old',
      'a',
      'c',
      'b',
    ])
    expect(earlier).toHaveLength(2)
    expect(later).toHaveLength(3)
    expect(earlier[0]).toBe(merged[0])
    const collision = mergeRemoteEvents(
      [{ ...event(1, 'first'), seq: '1' }],
      [{ ...event(1, 'second'), seq: '01' }]
    )
    expect(collision.map((item) => (item as unknown as { id: string }).id)).toEqual([
      'first',
      'second',
    ])
  })

  test('an unchanged catch-up keeps the same list without rescanning the transcript', async () => {
    const events = Array.from({ length: 5000 }, (_, index) => event(index + 1))
    const shown = counted(events)
    const duplicate = counted(events.slice(-20))
    const read = async (_cursor?: string, limit?: number) =>
      ({ items: limit === 20 ? duplicate.proxy : [] }) as never
    expect((await catchUpRemoteEvents(shown.proxy, read)).events).toBe(shown.proxy)
    resetReads(shown.reads)
    resetReads(duplicate.reads)
    const next = await catchUpRemoteEvents(shown.proxy, read)
    expect(next.events).toBe(shown.proxy)
    expect(next.restarted).toBeUndefined()
    expect(shown.reads.index).toBeLessThan(500)
    expect(shown.reads.iterators).toBe(0)
    expect(duplicate.reads.index).toBeLessThanOrEqual(25)
  })
})

describe('commit selection bounds', () => {
  test('refuses a status at the 500-file limit before staging anything', async () => {
    const entries = Array.from({ length: 500 }, (_, index) => entry(`${index}.ts`, '.', 'M'))
    const changes = {
      checkout: { id: 'wt', generation: 4 },
      repoId: 'repo',
      status: status(entries),
      files: [],
    }
    await expect(commitRemoteChanges('ws', machine, changes as never, [], 'msg')).rejects.toThrow(
      'Too many files changed to commit from here.'
    )
    expect(asked).toEqual([])
  })
})
