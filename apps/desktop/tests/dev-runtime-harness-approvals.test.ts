// The host's authority over a structured harness's permission requests (acp-approvals.ts): what it
// records, what it accepts as an answer, and how it fails closed.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  HarnessRunState,
  RuntimeEvent,
  RuntimeSession,
  Scope,
} from '../../../packages/types/src/dev-runtime'
import {
  createHarnessApprovals,
  harnessApprovalDigest,
  harnessApprovalPrompt,
  HARNESS_APPROVAL_TIMEOUT_MS,
} from '../shell/src/dev-runtime/harness/acp-approvals'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const baseSession: RuntimeSession = {
  id: 'session-1',
  scope,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  activeHarnessRunId: 'run-1',
  generation: 1,
  version: 1,
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
}
const connection = { id: 'conn-1', generation: 1 }
const toolCall = {
  toolCallId: 't1',
  kind: 'execute',
  title: 'npm test',
  rawInput: { command: 'npm test' },
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(options: { timeoutMs?: number; laneOk?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-harness-approvals-'))
  dirs.push(dataDir)
  let session: RuntimeSession = baseSession
  let runState: HarnessRunState = 'working'
  const events = createSessionEventLog({
    dataDir,
    scope,
    resolveSession: (id) => (id === session.id ? session : undefined),
  })
  const told: Array<{ requestId: string; decision: string }> = []
  const changes: string[] = []
  const approvals = createHarnessApprovals({
    events,
    lane: {
      answerPermission: (input) => {
        told.push({ requestId: input.requestId, decision: input.decision })
        return options.laneOk === false
          ? { ok: false, code: 'already_completed' }
          : { ok: true, outcome: input.decision === 'allow' ? 'allow_once' : 'reject_once' }
      },
      answerQuestion: () => ({ ok: false, code: 'already_completed' }),
    },
    resolveSession: (id) => (id === session.id ? session : undefined),
    runState: (id) => (id === 'run-1' ? runState : undefined),
    onChanged: (change) => changes.push(change.harnessRunId),
    now: () => Date.parse('2026-12-03T10:00:00.000Z'),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })
  const open = () =>
    approvals.open({
      session,
      harnessRunId: 'run-1',
      connection,
      update: { sessionUpdate: 'permission_request', requestId: 'permission:n:7', toolCall },
      worktreeRoot: '/work/tree',
    })
  const kinds = () => events.read(session.id).map((event) => event.kind)
  const find = (kind: RuntimeEvent['kind']) =>
    events.read(session.id).find((event) => event.kind === kind)
  return {
    approvals,
    events,
    told,
    changes,
    open,
    kinds,
    find,
    setSession: (next: RuntimeSession) => {
      session = next
    },
    setRunState: (next: HarnessRunState) => {
      runState = next
    },
  }
}

function answerOf(pending: { requestId: string; effectDigest: string }, overrides = {}) {
  return {
    runtimeSessionId: 'session-1',
    expectedGeneration: 1,
    harnessRunId: 'run-1',
    requestId: pending.requestId,
    effectDigest: pending.effectDigest,
    decision: 'approved' as const,
    actorId: scope.accountId,
    ...overrides,
  }
}

describe('harness approval prompts', () => {
  test('say what the harness asks to do in plain words', () => {
    expect(harnessApprovalPrompt(toolCall)).toBe('Run npm test')
    expect(
      harnessApprovalPrompt({
        kind: 'execute',
        rawInput: { command: ['bash', '-lc', 'make\nall'] },
      })
    ).toBe('Run make ⏎ all')
    expect(
      harnessApprovalPrompt(
        { kind: 'edit', title: 'Edit file', locations: [{ path: '/work/tree/src/app.ts' }] },
        '/work/tree'
      )
    ).toBe('Edit src/app.ts')
    expect(harnessApprovalPrompt({ kind: 'delete', rawInput: { path: '/etc/hosts' } }, '/w')).toBe(
      'Delete /etc/hosts'
    )
    expect(harnessApprovalPrompt({ kind: 'fetch', rawInput: { url: 'https://a.test' } })).toBe(
      'Fetch https://a.test'
    )
    expect(harnessApprovalPrompt({ kind: 'other', title: 'deploy: prod' })).toBe('deploy: prod')
    expect(harnessApprovalPrompt({})).toBe('Use a tool')
    expect(harnessApprovalPrompt({ kind: 'execute' })).toBe('Run a command')
  })

  test('show the whole action: every line, both ends of a long one, the real program', () => {
    const run = (command: unknown) =>
      harnessApprovalPrompt({ kind: 'execute', rawInput: { command } })
    const long = `first ${'x'.repeat(1_000)} last`
    expect(run(long)).toBe(`Run ${long}`)
    const longer = run(`first ${'x'.repeat(9_000)} last`)
    expect(longer).toStartWith('Run first ')
    expect(longer).toContain('characters not shown')
    expect(longer).toEndWith(' last')
    expect(longer.length).toBeLessThanOrEqual(4_096)
    expect(run('one\r\ntwo\nthree')).toBe('Run one ⏎ two ⏎ three')
    expect(run('a\u202eb\u200bc\x07')).toBe('Run a\\u{202e}b\\u{200b}c\\u{7}')
    expect(run(['/bin/zsh', '-lc', 'ls'])).toBe('Run ls')
    expect(run(['/opt/homebrew/bin/fish', '-c', 'ls'])).toBe('Run ls')
    expect(run(['./tools/sh', '-c', 'ls'])).toBe('Run ./tools/sh -c ls')
    expect(run(['/work/bin/bash', '-lc', 'ls'])).toBe('Run /work/bin/bash -lc ls')
    expect(run(['python3', '-c', 'print(1)'])).toBe('Run python3 -c print(1)')
    expect(run(['env', 'sh', '-c', 'ls'])).toBe('Run env sh -c ls')
    expect(
      harnessApprovalPrompt(
        { kind: 'edit', locations: [{ path: '/w/a' }, { path: '/w/a' }, { path: '/etc/b' }] },
        '/w'
      )
    ).toBe('Edit a and 1 more')
  })

  test('a tool without a command, path or URL shows its arguments', () => {
    const call = (rawInput: unknown) =>
      harnessApprovalPrompt({ kind: 'other', title: 'tracker: comment', rawInput })
    for (const none of [{}, [], '', null, undefined]) expect(call(none)).toBe('tracker: comment')
    expect(call('close all')).toBe('tracker: comment with "close all"')
    expect(call(7)).toBe('tracker: comment with 7')
    expect(call({ issue: 7, body: 'one\ntwo\u202e' })).toBe(
      'tracker: comment with {"issue":7,"body":"one\\ntwo\\u{202e}"}'
    )
    const long = call({ body: 'x'.repeat(9_000), to: 'all' })
    expect(long).toContain('characters not shown')
    expect(long).toEndWith('"to":"all"}')
    expect(long.length).toBeLessThanOrEqual(4_096)
    expect(
      harnessApprovalPrompt({ kind: 'execute', title: 'Shell', rawInput: { script: 'ls' } })
    ).toBe('Shell with {"script":"ls"}')
  })

  test('the digest binds session, generation, run, request and tool call', () => {
    const base = {
      runtimeSessionId: 's',
      generation: 1,
      harnessRunId: 'r',
      requestId: 'q',
      toolCall: { a: 1, b: 2 },
    }
    const digest = harnessApprovalDigest(base)
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    // Key order is not part of the request.
    expect(harnessApprovalDigest({ ...base, toolCall: { b: 2, a: 1 } })).toBe(digest)
    for (const change of [
      { generation: 2 },
      { harnessRunId: 'r2' },
      { requestId: 'q2' },
      { toolCall: { a: 1, b: 3 } },
    ])
      expect(harnessApprovalDigest({ ...base, ...change })).not.toBe(digest)
  })

  test('the default timeout is ten minutes', () => {
    expect(HARNESS_APPROVAL_TIMEOUT_MS).toBe(600_000)
  })
})

describe('harness approval authority', () => {
  test('records an answerable request, then an approval tells the harness allow once', () => {
    const { approvals, told, open, find, changes } = setup()
    expect(open()).toBe('held')
    const requested = find('approval.requested')!
    expect(requested).toMatchObject({ source: 'host', harnessRunId: 'run-1' })
    expect(requested.payload).toMatchObject({
      schemaVersion: 1,
      prompt: 'Run npm test',
      eligibility: { eligible: true, command: 'dev.harness.approval-answer' },
    })
    const [pending] = approvals.pendingFor('run-1')
    expect(pending).toMatchObject({
      requestEventId: requested.eventId,
      generation: 1,
      prompt: 'Run npm test',
      requestedAt: '2026-12-03T10:00:00.000Z',
    })
    expect((requested.payload as { effectDigest: string }).effectDigest).toBe(pending!.effectDigest)
    // A replay of the same held request is not asked twice.
    expect(open()).toBe('held')
    expect(approvals.pendingFor('run-1')).toHaveLength(1)

    approvals.answer(answerOf(pending!))
    expect(told).toEqual([{ requestId: 'permission:n:7', decision: 'allow' }])
    expect(find('approval.resolved')!.payload).toEqual({
      schemaVersion: 1,
      requestId: pending!.requestId,
      requestEventId: requested.eventId,
      decision: 'approved',
      actorId: scope.accountId,
      decidedAt: '2026-12-03T10:00:00.000Z',
    })
    expect(approvals.pendingFor('run-1')).toEqual([])
    expect(changes).toEqual(['run-1', 'run-1'])
    // A second answer is refused and tells the harness nothing more.
    expect(() => approvals.answer(answerOf(pending!, { decision: 'denied' }))).toThrow(
      expect.objectContaining({ code: 'already_completed' })
    )
    expect(told).toHaveLength(1)
  })

  test('a denial tells the harness reject', () => {
    const { approvals, told, open, find } = setup()
    open()
    const [pending] = approvals.pendingFor('run-1')
    approvals.answer(answerOf(pending!, { decision: 'denied' }))
    expect(told).toEqual([{ requestId: 'permission:n:7', decision: 'reject' }])
    expect(find('approval.resolved')!.payload).toMatchObject({ decision: 'denied' })
  })

  test('an answer naming another digest, request or generation is refused and changes nothing', () => {
    const { approvals, told, open } = setup()
    open()
    const [pending] = approvals.pendingFor('run-1')
    expect(() =>
      approvals.answer(answerOf(pending!, { effectDigest: `sha256:${'0'.repeat(64)}` }))
    ).toThrow(expect.objectContaining({ code: 'identity_mismatch' }))
    expect(() => approvals.answer(answerOf(pending!, { requestId: 'other' }))).toThrow(
      expect.objectContaining({ code: 'not_found' })
    )
    expect(() => approvals.answer(answerOf(pending!, { expectedGeneration: 2 }))).toThrow(
      expect.objectContaining({ code: 'stale_generation' })
    )
    expect(() => approvals.answer(answerOf(pending!, { runtimeSessionId: 'session-2' }))).toThrow(
      expect.objectContaining({ code: 'identity_mismatch' })
    )
    expect(told).toEqual([])
    expect(approvals.pendingFor('run-1')).toHaveLength(1)
  })

  test('nobody answers in time: the harness is told reject and the request expires', async () => {
    const { approvals, told, open, find } = setup({ timeoutMs: 20 })
    open()
    const [pending] = approvals.pendingFor('run-1')
    await Bun.sleep(60)
    expect(told).toEqual([{ requestId: 'permission:n:7', decision: 'reject' }])
    expect(find('approval.expired')!.payload).toMatchObject({
      requestId: pending!.requestId,
      decision: 'expired',
    })
    expect(approvals.pendingFor('run-1')).toEqual([])
    expect(() => approvals.answer(answerOf(pending!))).toThrow(
      expect.objectContaining({ code: 'already_completed' })
    )
  })

  test('a request the harness took back stops waiting and can no longer be answered', () => {
    const s = setup({ laneOk: false })
    s.open()
    const [pending] = s.approvals.pendingFor('run-1')
    s.approvals.withdraw({ harnessRunId: 'run-1', connection, requestId: 'permission:n:8' })
    expect(s.approvals.pendingFor('run-1')).toHaveLength(1)
    s.approvals.withdraw({ harnessRunId: 'run-1', connection, requestId: 'permission:n:7' })
    expect(s.approvals.pendingFor('run-1')).toEqual([])
    expect(s.kinds()).toEqual(['approval.requested', 'approval.expired'])
    expect(s.changes).toEqual(['run-1', 'run-1'])
    expect(() => s.approvals.answer(answerOf(pending!))).toThrow()
  })

  test('a request its terminal shows too waits as long as the terminal does, and is never refused for the person', async () => {
    const s = setup({ timeoutMs: 10 })
    const answers: string[] = []
    const openInTerminal = (requestId: string, session = baseSession) =>
      s.approvals.open({
        session,
        harnessRunId: 'run-1',
        connection,
        update: { sessionUpdate: 'permission_request', requestId, toolCall },
        terminal: {
          answer: (decision) => {
            answers.push(`${requestId}:${decision}`)
            return { ok: true }
          },
        },
      })
    expect(openInTerminal('per_1')).toBe('held')
    expect(openInTerminal('per_2')).toBe('held')
    expect(openInTerminal('per_3')).toBe('held')
    await Bun.sleep(40)
    const pending = s.approvals.pendingFor('run-1')
    expect(pending).toHaveLength(3)
    s.approvals.answer(answerOf(pending[0]!))
    // Answered in the terminal, then the run stopped: neither says anything to the harness.
    s.approvals.withdraw({ harnessRunId: 'run-1', connection, requestId: 'per_2' })
    s.approvals.expireRun('run-1')
    // Nor does a request that cannot be recorded.
    expect(openInTerminal('per_4', { ...baseSession, generation: 9 })).toBe('refused')
    expect(answers).toEqual(['per_1:allow'])
    expect(s.told).toEqual([])
    expect(s.approvals.pendingFor('run-1')).toEqual([])
    expect(s.kinds().filter((kind) => kind === 'approval.expired')).toHaveLength(2)
  })

  test('with more requests than a run lists, the one that expires first stays listed', () => {
    const { approvals } = setup()
    for (let index = 1; index <= 9; index += 1)
      approvals.open({
        session: baseSession,
        harnessRunId: 'run-1',
        connection,
        update: {
          sessionUpdate: 'permission_request',
          requestId: `permission:n:${index}`,
          toolCall,
        },
      })
    const listed = () =>
      approvals.pendingFor('run-1').map((entry) => Number(entry.requestId.split(':').at(-1)))
    expect(listed()).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    approvals.answer(answerOf(approvals.pendingFor('run-1')[0]!))
    expect(listed()).toEqual([2, 3, 4, 5, 6, 7, 8, 9])
  })

  test('a run that ended expires its requests, whether expired directly or found at answer time', () => {
    const first = setup()
    first.open()
    first.approvals.expireRun('run-1')
    expect(first.told).toEqual([{ requestId: 'permission:n:7', decision: 'reject' }])
    expect(first.kinds()).toContain('approval.expired')

    const second = setup()
    second.open()
    const [pending] = second.approvals.pendingFor('run-1')
    second.setRunState('disconnected')
    expect(() => second.approvals.answer(answerOf(pending!))).toThrow(
      expect.objectContaining({ code: 'already_completed' })
    )
    expect(second.told).toEqual([{ requestId: 'permission:n:7', decision: 'reject' }])
    expect(second.kinds()).toContain('approval.expired')
  })

  test('a session that moved to another generation expires the request', () => {
    const { approvals, told, open, setSession } = setup()
    open()
    const [pending] = approvals.pendingFor('run-1')
    setSession({ ...baseSession, generation: 2, version: 2 })
    expect(() => approvals.answer(answerOf(pending!))).toThrow(
      expect.objectContaining({ code: 'stale_generation' })
    )
    expect(told).toEqual([{ requestId: 'permission:n:7', decision: 'reject' }])
    expect(approvals.pendingFor('run-1')).toEqual([])
  })

  test('a harness no longer waiting expires the request instead of recording an answer', () => {
    const { approvals, open, kinds } = setup({ laneOk: false })
    open()
    const [pending] = approvals.pendingFor('run-1')
    expect(() => approvals.answer(answerOf(pending!))).toThrow(
      expect.objectContaining({ code: 'already_completed' })
    )
    expect(kinds()).toContain('approval.expired')
    expect(kinds()).not.toContain('approval.resolved')
  })

  test('a request the log cannot admit is refused to the harness at once', () => {
    const { approvals, told, open, setSession } = setup()
    setSession({ ...baseSession, activeHarnessRunId: 'run-2' })
    expect(open()).toBe('refused')
    expect(told).toEqual([{ requestId: 'permission:n:7', decision: 'reject' }])
    expect(approvals.pendingFor('run-1')).toEqual([])
  })
})
