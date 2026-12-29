// Review and commit from a phone, against a machine that answers over the peer link (adea#407).
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { DiffHunk, GitStatusEntry, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

const asked: PeerDevRequest[] = []
let answers: Record<string, (request: PeerDevRequest) => unknown> = {}
const refusal = (code: string, message: string) => ({
  ok: false as const,
  error: { code, message, retryable: false, userAction: 'none', correlationId: 'c' },
})
class Refused {
  constructor(
    readonly code: string,
    readonly message: string
  ) {}
}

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
    if (answer instanceof Refused) throw refusal(answer.code, answer.message).error
    return answer
  },
}))
afterAll(() => mock.restore())

const {
  catchUpRemoteEvents,
  commitRemoteChanges,
  diffHunkText,
  mergeRemoteEvents,
  pushRemoteBranch,
  readRemoteChanges,
  readRemoteFileDiff,
  readRemoteReview,
  remoteChanges,
  remoteIsElsewhere,
  remoteSource,
} = await import('../src/lib/remote-dev-review')
const { RemoteDevError, startRemoteSession } = await import('../src/lib/remote-dev')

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
  headSha: HEAD,
  headRef: 'refs/heads/feat/x',
  indexSha: 'index-1',
  entries,
  ...extra,
})
const tree = { id: 'wt', generation: 4, repoId: 'repo', baseRef: 'refs/heads/main' }

const readChanges = () => readRemoteChanges('ws', machine, { worktreeId: 'wt' })

const summary = (id: string, headRef: string) => ({ id, headRef, crossRepository: false })
const refused = (code: string, message: string) => new RemoteDevError(message, { code })
const event = (seq: number) => ({ seq: String(seq) }) as unknown as RuntimeEvent

beforeEach(() => {
  asked.length = 0
  answers = {
    'dev.worktree.list': () => ({ items: [tree] }),
    'dev.git.diff': () => ({ items: [] }),
    'dev.git.status': () => status([entry('a.ts', '.', 'M'), entry('b.ts', '?', '?', true)]),
    'dev.git.stage': () => status([]),
    'dev.git.commit': () => ({ sha: 'c'.repeat(40) }),
  }
})

const operations = () => asked.map((request) => request.operation as string)

describe('what changed', () => {
  test('counts lines per file and puts conflicts first', () => {
    const files = remoteChanges(
      [entry('z.ts', 'U', 'U'), entry('b.ts', 'A', '.'), entry('a.ts', '.', 'D')],
      [hunk('a.ts', ['delete', 'x'], ['context', 'y']), hunk('a.ts', ['delete', 'z'])]
    )
    expect(files.map((file) => [file.path, file.kind, file.staged])).toEqual([
      ['z.ts', 'conflicted', true],
      ['a.ts', 'deleted', false],
      ['b.ts', 'added', true],
    ])
    expect(files[1]).toMatchObject({ additions: 0, deletions: 2 })
    expect(files[2]!.additions).toBeUndefined()
  })

  test('a diff too large to send leaves the counts out, not the files', async () => {
    answers['dev.git.diff'] = () => new Refused('too_large', 'Too large')
    const changes = await readRemoteChanges('ws', machine, { worktreeId: 'wt' })
    expect(changes.files.map((file) => file.path)).toEqual(['a.ts', 'b.ts'])
    expect(changes).toMatchObject({ branch: 'feat/x', baseBranch: 'main', additions: 0 })
  })

  test('a file changed too much for one answer shows its first hunks, or says where to look', async () => {
    let fits = 3
    answers['dev.git.diff'] = ({ body }) =>
      body.mode === 'staged'
        ? { items: [] }
        : (body.limit as number) > fits
          ? new Refused('limit_exceeded', 'The remote result is too large.')
          : { items: [hunk('a.ts', ['add', 'x'])] }
    const changes = await readChanges()
    const read = () => readRemoteFileDiff('ws', machine, changes, changes.files[0]!)
    expect(await read()).toHaveLength(1)
    fits = 0
    await expect(read()).rejects.toThrow(
      'This change is too large to show here. Look at it on Studio.'
    )
  })

  test('the checkout is found on a machine with more of them than one page holds', async () => {
    answers['dev.worktree.list'] = ({ body }) =>
      (body.limit as number) > 100
        ? new Refused('limit_exceeded', 'The remote result is too large.')
        : body.cursor
          ? { items: [tree] }
          : { items: [{ ...tree, id: 'other' }], nextCursor: '1' }
    expect((await readChanges()).checkout).toEqual({ id: 'wt', generation: 4 })
  })

  test('source is text only, and says when it was cut', () => {
    expect(remoteSource({ bytes: btoa('hello'), eof: true })).toEqual({
      text: 'hello',
      truncated: false,
    })
    expect(remoteSource({ bytes: btoa('hello'), eof: false }).truncated).toBe(true)
    expect(() => remoteSource({ bytes: btoa(`a${String.fromCharCode(0)}b`) })).toThrow('not text')
  })

  test('a hunk reads as unified diff text', () => {
    expect(diffHunkText(hunk('a.ts', ['context', 'one'], ['delete', 'two'], ['add', '2']))).toBe(
      '@@ -1,1 +1,2 @@\n one\n-two\n+2'
    )
  })
})

describe('commit', () => {
  test('stages the chosen files, then commits exactly the index it read back', async () => {
    const changes = await readChanges()
    asked.length = 0
    answers['dev.git.status'] = () =>
      status([entry('a.ts', 'M', '.'), entry('b.ts', '?', '?', true)], { indexSha: 'index-2' })
    await commitRemoteChanges('ws', machine, changes, [changes.files[0]!], 'Fix it')
    expect(operations()).toEqual(['dev.git.stage', 'dev.git.status', 'dev.git.commit'])
    expect(asked[2]!.body).toEqual({
      worktreeId: 'wt',
      message: 'Fix it',
      expectedIndexSha: 'index-2',
      expectedHeadSha: HEAD,
      expectedHeadRef: 'refs/heads/feat/x',
    })
    expect(asked[2]!.resource).toEqual({ kind: 'worktree', id: 'wt', generation: 4 })
  })

  test('never sweeps in a file staged on the machine', async () => {
    answers['dev.git.status'] = () => status([entry('a.ts', '.', 'M'), entry('kept.ts', 'M', '.')])
    const changes = await readChanges()
    asked.length = 0
    const file = changes.files.find((candidate) => candidate.path === 'a.ts')!
    await expect(commitRemoteChanges('ws', machine, changes, [file], 'x')).rejects.toThrow(
      'kept.ts'
    )
    expect(asked).toEqual([])
  })

  test('commits nothing when the branch or the index moved after the read', async () => {
    const changes = await readChanges()
    for (const moved of [
      status([entry('a.ts', 'M', '.')], { headSha: 'b'.repeat(40) }),
      status([entry('a.ts', 'M', '.')], { headRef: 'refs/heads/other' }),
      status([entry('a.ts', 'M', '.'), entry('late.ts', 'M', '.')]),
    ]) {
      asked.length = 0
      answers['dev.git.status'] = () => moved
      const attempt = commitRemoteChanges('ws', machine, changes, [changes.files[0]!], 'x')
      await expect(attempt).rejects.toMatchObject({ code: 'stale_version' })
      expect(operations()).not.toContain('dev.git.commit')
    }
  })
})

describe('push and review', () => {
  const changes = { checkout: { id: 'wt', generation: 4 }, repoId: 'repo', status: status([]) }

  test('a blocked push is never confirmed', async () => {
    answers['dev.git.pushPlan'] = () => ({
      id: 'p',
      digest: 'd',
      blockers: [{ message: 'The remote has commits you do not.' }],
    })
    const attempt = pushRemoteBranch('ws', machine, changes as never, 'gitlab')
    await expect(attempt).rejects.toThrow('The remote has commits')
    expect(operations()).toEqual(['dev.git.pushPlan'])
  })

  test('confirms only the plan the machine made for this commit', async () => {
    answers['dev.github.pushPlan'] = () => ({ id: 'p', digest: 'd', blockers: [] })
    answers['dev.github.pushCommit'] = () => ({})
    await pushRemoteBranch('ws', machine, changes as never, 'github')
    expect(asked[0]!.body).toMatchObject({ ref: 'refs/heads/feat/x', expectedLocalSha: HEAD })
    expect(asked[1]!.body).toEqual({ planId: 'p', planDigest: 'd' })
  })

  test('asks GitLab when the remote is not on GitHub, and stops on any other refusal', async () => {
    answers['dev.github.repository'] = () => new Refused('remote_host_untrusted', 'Not GitHub')
    answers['dev.gitlab.repository'] = () => ({ defaultBranch: 'main' })
    answers['dev.gitlab.pullRequestSummaries'] = () => ({
      items: [{ id: 'mr', headRef: 'feat/x', crossRepository: false }],
    })
    answers['dev.gitlab.checks'] = () => ({ items: [{ name: 'ci' }] })
    const review = await readRemoteReview('ws', machine, { repoId: 'repo', branch: 'feat/x' })
    expect(review).toMatchObject({
      forge: 'gitlab',
      request: { id: 'mr' },
      checks: [{ name: 'ci' }],
    })

    answers['dev.github.repository'] = () =>
      new Refused('unauthenticated', 'Sign in on the machine')
    const signedOut = readRemoteReview('ws', machine, { repoId: 'repo', branch: 'feat/x' })
    await expect(signedOut).rejects.toThrow('Sign in on the machine')
  })

  test('the request of a branch is found among more open ones than a page holds', async () => {
    answers['dev.github.repository'] = () => ({ defaultBranch: 'main' })
    answers['dev.github.checks'] = () => ({ items: [] })
    answers['dev.github.pullRequestSummaries'] = ({ body }) =>
      body.state !== 'open'
        ? { items: [] }
        : body.cursor
          ? { items: [summary('mine', 'feat/x')] }
          : { items: [summary('other', 'feat/y')], nextCursor: '50' }
    const review = await readRemoteReview('ws', machine, { repoId: 'repo', branch: 'feat/x' })
    expect(review?.request?.id).toBe('mine')
  })

  test('only a refusal about the remote sends the question on', () => {
    expect(remoteIsElsewhere(refused('invalid_state', 'No GitHub remote'))).toBe(true)
    expect(remoteIsElsewhere(refused('invalid_state', 'Busy'))).toBe(false)
    expect(remoteIsElsewhere(new Error('remote'))).toBe(false)
  })

  test('an older ADEA is asked to update instead of showing its raw refusal', async () => {
    answers['dev.git.pushPlan'] = () =>
      new Refused('invalid_request', 'this computer refused: PEER_DEV_INVALID')
    const attempt = pushRemoteBranch('ws', machine, changes as never, undefined)
    await expect(attempt).rejects.toMatchObject({
      code: 'capability_unavailable',
      message: 'Update ADEA on Studio to do this from here.',
    })
  })
})

test('two reads of a conversation keep each event once, in order', () => {
  const first = [event(9), event(10)]
  expect(mergeRemoteEvents(first, [event(10), event(11), event(8)]).map(({ seq }) => seq)).toEqual([
    '8',
    '9',
    '10',
    '11',
  ])
  // Nothing new keeps the same list, so the page does not redraw.
  expect(mergeRemoteEvents(first, [event(10)])).toBe(first)
})

const seqs = (events: readonly RuntimeEvent[]) => events.map(({ seq }) => Number(seq))
const run = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index)

test('a conversation left for a while comes back without a hole in it', async () => {
  // The machine's pages of ten, newest first, each with the cursor of the one before it. As there,
  // a cursor only goes on in pages of the size it was made for.
  let last = 12
  const limits: unknown[] = []
  const read = async (cursor?: string, limit?: number) => {
    limits.push(limit)
    const [before, size] = cursor?.split(':') ?? []
    if (size && size !== String(limit)) throw new Error('invalid cursor')
    const end = before ? Number(before) - 1 : last
    const start = Math.max(1, end - 9)
    const items = Array.from({ length: end - start + 1 }, (_, index) => event(start + index))
    return { items, ...(start > 1 ? { nextCursor: `${start}:${limit}` } : {}) } as never
  }
  const first = await catchUpRemoteEvents([], read)
  expect(seqs(first.events)).toEqual(run(3, 12))
  expect(first.restarted).toEqual({ older: '3:200' })
  last = 40
  const later = await catchUpRemoteEvents(first.events, read)
  expect(seqs(later.events)).toEqual(run(3, 40))
  expect(later.restarted).toBeUndefined()
  // Mostly nothing is new: one small page says so.
  limits.length = 0
  expect((await catchUpRemoteEvents(later.events, read)).events).toBe(later.events)
  expect(limits).toEqual([20])
  // Too far behind to read it all: the newest part, and the rest behind Load older.
  last = 400
  const far = await catchUpRemoteEvents(later.events, read)
  expect(seqs(far.events)).toEqual(run(351, 400))
  expect(far.restarted).toEqual({ older: '351:200' })
})

const startOnce = () =>
  startRemoteSession('w', machine, {
    checkout: { projectId: 'project', repoId: 'repo', worktreeId: 'wt', headSha: HEAD } as never,
    agent: 'shell',
    newWorktree: true,
    requestKey: 'key',
  })
const askedFor = (operation: string) => asked.filter((request) => request.operation === operation)

test('a session start whose answer was lost, tried again, starts nothing a second time', async () => {
  // The machine keeps what each key made, as its own registers do.
  const made = new Map<string, { id: string; generation: number; lifecycle: string }>()
  let lose = true
  answers = {
    'dev.worktree.create': (request) => {
      made.set(request.idempotencyKey!, { id: 'wt-new', generation: 1, lifecycle: 'ready' })
      return {
        worktree: {
          id: 'wt-new',
          kind: 'managed',
          lifecycle: 'ready',
          repoId: 'repo',
          projectId: 'project',
        },
      }
    },
    'dev.session.create': (request) => {
      const key = request.idempotencyKey!
      if (!made.has(key)) made.set(key, { id: 'session', generation: 1, lifecycle: 'preparing' })
      return { ...made.get(key) }
    },
    'dev.terminal.create': () => {
      for (const session of made.values())
        if (session.id === 'session') session.lifecycle = 'active'
      if (lose) throw new TypeError('the connection dropped')
      return {}
    },
  }
  await expect(startOnce()).rejects.toThrow()
  lose = false
  expect(await startOnce()).toEqual({ runtimeSessionId: 'session' })
  expect(askedFor('dev.terminal.create')).toHaveLength(1)
  for (const operation of ['dev.worktree.create', 'dev.session.create'])
    expect(askedFor(operation)[1]).toEqual(askedFor(operation)[0]!)
})
