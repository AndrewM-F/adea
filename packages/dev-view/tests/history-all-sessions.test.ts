import { describe, expect, test } from 'bun:test'
import type { HarnessRun, RuntimeEvent, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'

import type { RuntimeEventStream } from '../src/chat/model/event-stream'
import { createTranscriptAccumulator, type TranscriptAccumulator } from '../src/chat/model'
import { searchConversationHistory } from '../src/chat/search/conversation-search-model'
import {
  RESULT_CAP,
  RESULT_PAGE,
  RESUME_BLOCKED_COPY,
  buildAllSessionsView,
} from '../src/history/all-sessions-model'
import { buildHistoryTurns, turnIdForEvent } from '../src/history/turns-model'
import {
  SCAN_MAX_SESSIONS,
  newestScanOnly,
  readEventWindow,
  scanAllSessions,
  type AllSessionsScan,
  type AllSessionsScanIO,
} from '../src/history/all-sessions-scan'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function sessionOf(id: string, overrides: Partial<RuntimeSession> = {}): RuntimeSession {
  return {
    id,
    scope: SCOPE,
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'worktree-1',
    displayName: `Session ${id}`,
    lifecycle: 'active',
    archived: false,
    projection: 'structured',
    generation: 1,
    version: 1,
    ...overrides,
  }
}

function runOf(
  runtimeSessionId: string,
  overrides: Partial<HarnessRun> & { id: string }
): HarnessRun {
  return {
    scope: SCOPE,
    runtimeSessionId,
    installationId: 'installation-1',
    agentProfile: { id: 'profile-1', version: 1, displayName: 'Agent', capabilityPolicyVersion: 1 },
    state: 'completed',
    generation: 1,
    startedAt: '2026-09-22T10:00:00.000Z',
    nativeConversationId: 'c-1',
    version: 1,
    ...overrides,
  }
}

function eventOf(
  runtimeSessionId: string,
  seq: number,
  overrides: Partial<RuntimeEvent> = {}
): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `${runtimeSessionId}-event-${seq}`,
    runtimeSessionId,
    generation: 1,
    seq: String(seq),
    occurredAt: new Date(Date.UTC(2026, 8, 22, 10, 0, seq)).toISOString(),
    receivedAt: '2026-09-22T10:00:10.000Z',
    source: 'host',
    sourceEventId: `${runtimeSessionId}-source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'turn.user_input',
    payload: { text: `prompt ${seq}` },
    ...overrides,
  }
}

function scanOf(input: {
  sessions: RuntimeSession[]
  runs?: HarnessRun[]
  events: Record<string, RuntimeEvent[]>
  partial?: boolean
}): AllSessionsScan {
  return {
    sessions: input.sessions,
    runs: input.runs ?? [],
    events: new Map(Object.entries(input.events)),
    searched: Object.keys(input.events).length,
    partial: input.partial ?? false,
    scannedAt: 0,
  }
}

function resumeOf(
  sessions: RuntimeSession[],
  events: Record<string, RuntimeEvent[]>,
  run: HarnessRun
) {
  return buildAllSessionsView(
    scanOf({ sessions, runs: [run], events: { a: events.a! } }),
    'terminal',
    RESULT_PAGE
  ).groups.find((group) => group.runtimeSessionId === 'a')!.resume
}

const previews = (view: ReturnType<typeof buildAllSessionsView>) =>
  Object.fromEntries(
    view.groups.map((group) => [group.runtimeSessionId, group.rows.map((row) => row.preview)])
  )

describe('buildAllSessionsView', () => {
  const sessions = [sessionOf('a', { displayName: 'Shell switcher' }), sessionOf('b')]
  const events = {
    a: [
      eventOf('a', 1, { payload: { text: 'add a terminal shell switcher' } }),
      eventOf('a', 2, {
        kind: 'turn.result',
        payload: { summary: 'Added the terminal Shell menu' },
      }),
      eventOf('a', 3, { kind: 'tool.requested', payload: { name: 'bun test terminal' } }),
    ],
    b: [eventOf('b', 4, { payload: { text: 'fix terminal resize' } })],
  }

  test('groups matches by session, newest group first, with whole-result counts', () => {
    const view = buildAllSessionsView(scanOf({ sessions, events }), 'terminal', RESULT_PAGE)
    expect(view.mode).toBe('results')
    expect(view.total).toBe(3 + 1)
    expect(view.groups.map((group) => group.runtimeSessionId)).toEqual(['b', 'a'])
    expect(view.groups.map((group) => group.matches)).toEqual([1, 3])
    expect(view.groups[1]!.rows.map((row) => row.kind)).toEqual(['tool', 'result', 'prompt'])
    expect(view.capped).toBe(false)
  })

  test('counts a session’s matches over the whole result, not only the shown page', () => {
    const many = Array.from({ length: 120 }, (_, index) =>
      eventOf('a', index + 1, { payload: { text: `terminal note ${index}` } })
    )
    const view = buildAllSessionsView(scanOf({ sessions, events: { a: many } }), 'terminal', 10)
    expect(view.shown).toBe(10)
    expect(view.total).toBe(120)
    expect(view.groups[0]!.matches).toBe(120)
    expect(view.groups[0]!.rows).toHaveLength(10)
  })

  test('an empty query lists the most recent prompts only, a few per session', () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      eventOf('a', index + 1, { payload: { text: `ask ${index}` } })
    )
    many.push(eventOf('a', 20, { kind: 'turn.result', payload: { summary: 'a reply' } }))
    const view = buildAllSessionsView(
      scanOf({ sessions, events: { a: many, b: events.b } }),
      '  ',
      RESULT_PAGE
    )
    expect(view.mode).toBe('recent')
    expect(view.groups.every((group) => group.rows.every((row) => row.kind === 'prompt'))).toBe(
      true
    )
    const shell = view.groups.find((group) => group.runtimeSessionId === 'a')!
    expect(shell.rows.map((row) => row.preview)).toEqual(['ask 7', 'ask 6', 'ask 5'])
    expect(shell.matches).toBe(3)
  })

  test('a recent prompt rebuild only replaces the window overridden by live events', () => {
    const scan = scanOf({ sessions, events })
    const initial = buildAllSessionsView(scan, '', RESULT_PAGE)
    const live = new Map([['a', [eventOf('a', 9, { payload: { text: 'live prompt' } })]]])
    const updated = buildAllSessionsView(scan, '', RESULT_PAGE, live)
    expect(previews(updated)).toEqual({ a: ['live prompt'], b: ['fix terminal resize'] })
    expect(previews(buildAllSessionsView(scan, '', RESULT_PAGE))).toEqual(previews(initial))
  })

  test('never lists credential-classified events, searching or not', () => {
    const scan = scanOf({
      sessions,
      events: {
        a: [
          eventOf('a', 1, { payload: { text: 'rotate the staging key' } }),
          eventOf('a', 2, { classification: 'credential', payload: { text: 'rotate to hunter2' } }),
        ],
      },
    })
    for (const query of ['', 'rotate', 'hunter2']) {
      const view = buildAllSessionsView(scan, query, RESULT_PAGE)
      expect(JSON.stringify(view)).not.toContain('hunter2')
    }
  })

  test('a fresher window replaces the scanned one for the open session', () => {
    const scan = scanOf({ sessions, events })
    const live = new Map([
      ['a', [eventOf('a', 9, { payload: { text: 'brand new terminal question' } })]],
    ])
    const view = buildAllSessionsView(scan, 'terminal', RESULT_PAGE, live)
    expect(view.groups.find((group) => group.runtimeSessionId === 'a')!.rows).toHaveLength(1)
  })

  test('search rows, order and counts match a direct whole-window search across runs and events', () => {
    const all = {
      sessions: [sessionOf('a'), sessionOf('b'), sessionOf('c')],
      runs: [
        runOf('a', { id: 'run-a', state: 'completed', startedAt: '2026-09-22T10:00:05.000Z' }),
        runOf('b', { id: 'run-b', state: 'failed', startedAt: '2026-09-22T10:00:06.000Z' }),
      ],
      events: {
        a: [
          eventOf('a', 4, { payload: { text: 'terminal resize note' } }),
          eventOf('a', 1, { payload: { text: 'terminal earlier note' } }),
        ],
        b: [eventOf('b', 2, { payload: { text: 'another terminal note' } })],
        c: [eventOf('c', 3, { kind: 'turn.result', payload: { summary: 'terminal done' } })],
      },
    }
    const scan = scanOf(all)
    for (const query of ['terminal', 'harness', 'note']) {
      const view = buildAllSessionsView(scan, query, RESULT_PAGE)
      const direct = searchConversationHistory({
        sessions: all.sessions,
        runs: all.runs,
        events: new Map(Object.entries(all.events)),
        query,
        limit: RESULT_PAGE,
      })
      expect(view.total).toBe(direct.totalMatches)
      expect(view.shown).toBe(direct.items.length)
      expect(new Set(view.groups.flatMap((group) => group.rows.map((row) => row.id)))).toEqual(
        new Set(direct.items.map((row) => row.id))
      )
      for (const group of view.groups) {
        expect(group.rows.map((row) => row.id)).toEqual(
          direct.items
            .filter((row) => row.runtimeSessionId === group.runtimeSessionId)
            .map((row) => row.id)
        )
        expect(group.matches).toBe(direct.sessionMatches.get(group.runtimeSessionId))
      }
    }
  })

  test('a live override is read fresh and never poisons the completed scan cache', () => {
    const scan = scanOf({
      sessions,
      events: {
        a: [eventOf('a', 1, { payload: { text: 'old terminal prompt' } })],
        b: events.b!,
      },
    })
    const original = previews(buildAllSessionsView(scan, 'terminal', RESULT_PAGE))
    const live: RuntimeEvent[] = [eventOf('a', 9, { payload: { text: 'live terminal one' } })]
    const liveOverride = new Map<string, readonly RuntimeEvent[]>([['a', live]])
    expect(previews(buildAllSessionsView(scan, 'terminal', RESULT_PAGE, liveOverride))).toEqual({
      a: ['live terminal one'],
      b: ['fix terminal resize'],
    })
    // The same caller-owned array must not be cached as immutable.
    live.push(eventOf('a', 10, { payload: { text: 'live terminal two' } }))
    expect(previews(buildAllSessionsView(scan, 'terminal', RESULT_PAGE, liveOverride))).toEqual({
      a: ['live terminal two', 'live terminal one'],
      b: ['fix terminal resize'],
    })
    expect(previews(buildAllSessionsView(scan, 'terminal', RESULT_PAGE))).toEqual(original)
  })

  test('a same-length live override replacement updates both search and recent prompts', () => {
    const scan = scanOf({
      sessions: [sessionOf('a')],
      events: { a: [eventOf('a', 1, { payload: { text: 'saved scan' } })] },
    })
    const live: RuntimeEvent[] = [
      eventOf('a', 9, { payload: { text: 'live first' } }),
      eventOf('a', 10, { payload: { text: 'live middle' } }),
      eventOf('a', 11, { payload: { text: 'live last' } }),
    ]
    const override = new Map<string, readonly RuntimeEvent[]>([['a', live]])
    expect(previews(buildAllSessionsView(scan, '', RESULT_PAGE, override))).toEqual({
      a: ['live last', 'live middle', 'live first'],
    })
    expect(buildAllSessionsView(scan, 'live middle', RESULT_PAGE, override).total).toBe(1)

    // A caller-owned override may change a middle element without changing length or endpoints.
    live[1] = eventOf('a', 10, { payload: { text: 'replacement prompt' } })
    expect(buildAllSessionsView(scan, 'replacement prompt', RESULT_PAGE, override).total).toBe(1)
    expect(buildAllSessionsView(scan, 'live middle', RESULT_PAGE, override).total).toBe(0)
    expect(previews(buildAllSessionsView(scan, '', RESULT_PAGE, override))).toEqual({
      a: ['live last', 'replacement prompt', 'live first'],
    })
    expect(previews(buildAllSessionsView(scan, '', RESULT_PAGE))).toEqual({
      a: ['saved scan'],
    })
  })

  test('pages 1,000 matches 50 at a time and stops at the cap with the total kept', () => {
    const rows = Array.from({ length: 4_812 }, (_, index) =>
      eventOf('a', index + 1, { payload: { text: `deploy note ${index}` } })
    )
    // The search model reads a 1,000-event window per session, so the total is
    // the window; fan the same text over sessions to pass the cap honestly.
    const many = Array.from({ length: 6 }, (_, index) => sessionOf(`s${index}`))
    const windows: Record<string, RuntimeEvent[]> = {}
    for (const session of many)
      windows[session.id] = rows.slice(0, 1_000).map((row) => ({
        ...row,
        eventId: `${session.id}-${row.eventId}`,
        runtimeSessionId: session.id,
      }))
    const scan = scanOf({ sessions: many, events: windows })
    const first = buildAllSessionsView(scan, 'deploy', RESULT_PAGE)
    expect(first.shown).toBe(RESULT_PAGE)
    expect(first.total).toBe(6_000)
    expect(first.capped).toBe(true)
    const second = buildAllSessionsView(scan, 'deploy', RESULT_PAGE * 2)
    expect(second.shown).toBe(RESULT_PAGE * 2)
    // Past the cap the count request is clamped, never the whole 6,000.
    const past = buildAllSessionsView(scan, 'deploy', 10_000)
    expect(past.shown).toBe(RESULT_CAP)
    expect(past.total).toBe(6_000)
    expect(new Set(past.groups.flatMap((group) => group.rows.map((row) => row.id))).size).toBe(
      RESULT_CAP
    )
  })

  test('at the cap a busy session cannot push the others out of the list', () => {
    const busy = Array.from({ length: 1_000 }, (_, index) =>
      eventOf('busy', index + 100, { payload: { text: `deploy note ${index}` } })
    )
    const quiet = [eventOf('quiet', 1, { payload: { text: 'deploy once, long ago' } })]
    const other = [eventOf('other', 2, { payload: { text: 'deploy elsewhere' } })]
    const scan = scanOf({
      sessions: [sessionOf('busy'), sessionOf('quiet'), sessionOf('other')],
      events: { busy, quiet, other },
    })
    const view = buildAllSessionsView(scan, 'deploy', 10_000)
    expect(view.total).toBe(1_002)
    expect(view.capped).toBe(true)
    // The cap still holds, and every session with a match is listed.
    expect(view.shown).toBe(RESULT_CAP)
    expect(view.groups.map((group) => group.runtimeSessionId).toSorted()).toEqual([
      'busy',
      'other',
      'quiet',
    ])
    expect(view.groups.find((group) => group.runtimeSessionId === 'quiet')!.rows).toHaveLength(1)
    expect(view.groups.find((group) => group.runtimeSessionId === 'busy')!.matches).toBe(1_000)
  })

  test('recent prompts list every session, however busy one of them is', () => {
    const busy = Array.from({ length: 600 }, (_, index) =>
      eventOf('busy', index + 100, { payload: { text: `ask ${index}` } })
    )
    const quiet = [eventOf('quiet', 1, { payload: { text: 'the only ask here' } })]
    const view = buildAllSessionsView(
      scanOf({ sessions: [sessionOf('busy'), sessionOf('quiet')], events: { busy, quiet } }),
      '',
      RESULT_PAGE
    )
    expect(view.groups.map((group) => group.runtimeSessionId)).toEqual(['busy', 'quiet'])
    expect(view.groups[0]!.rows).toHaveLength(3)
    expect(view.groups[1]!.rows.map((row) => row.preview)).toEqual(['the only ask here'])
  })

  test('a stopped session whose prompts belong to an earlier generation stays listed (adea#488)', () => {
    const stopped = [sessionOf('a', { generation: 3 })]
    const run = runOf('a', { id: 'r', state: 'cancelled' })
    const prompt = eventOf('a', 1, { generation: 2, payload: { text: 'fix the build' } })
    const end = eventOf('a', 1, { generation: 3, eventId: 'end', kind: 'run.cancelled' })
    const scan = scanOf({ sessions: stopped, runs: [run], events: { a: [prompt, end] } })
    const listed = buildAllSessionsView(scan, '', RESULT_PAGE)
    expect(previews(listed)).toEqual({ a: ['fix the build'] })
    expect(listed.groups[0]!.resume?.kind).toBe('available')
    expect(buildAllSessionsView(scan, 'the build', RESULT_PAGE).groups).toHaveLength(1)
    // The open session's live feed holds the current generation only.
    for (const live of [[end], []])
      expect(previews(buildAllSessionsView(scan, '', RESULT_PAGE, new Map([['a', live]])))).toEqual(
        { a: ['fix the build'] }
      )
  })

  test('a session that kept no prompt is listed by its run when Resume can reopen it (adea#488)', () => {
    const idle = [sessionOf('a'), sessionOf('b'), sessionOf('c')]
    const runs = [
      runOf('a', { id: 'ra', state: 'cancelled' }),
      runOf('b', { id: 'rb', state: 'cancelled', nativeConversationId: undefined }),
      runOf('c', { id: 'rc', state: 'working' }),
    ]
    const scan = scanOf({ sessions: idle, runs, events: { a: [], b: [], c: [] } })
    const view = buildAllSessionsView(scan, '', RESULT_PAGE)
    expect(previews(view)).toEqual({ a: ['Harness cancelled'] })
    expect(view.groups[0]!.resume).toMatchObject({
      kind: 'available',
      target: { harnessRunId: 'ra' },
    })
  })

  describe('resume', () => {
    test('offers a resume for a finished, started run and names the next generation', () => {
      const resume = resumeOf(
        sessions,
        events,
        runOf('a', { id: 'run-1', state: 'failed', generation: 6 })
      )
      expect(resume).toMatchObject({
        kind: 'available',
        target: {
          runtimeSessionId: 'a',
          harnessRunId: 'run-1',
          title: 'Shell switcher',
        },
      })
    })

    test.each([
      ['cancelled', { nativeConversationId: undefined }, RESUME_BLOCKED_COPY.cancelled],
      ['working', {}, RESUME_BLOCKED_COPY.non_terminal],
      ['unknown', {}, RESUME_BLOCKED_COPY.unknown_state],
      ['completed', { startedAt: undefined }, RESUME_BLOCKED_COPY.missing_start],
    ] as const)('a %s run explains why it cannot be resumed', (state, extra, copy) => {
      const run = { ...runOf('a', { id: 'run-1', state }), ...extra } as HarnessRun
      expect(resumeOf(sessions, events, run)).toEqual({ kind: 'blocked', reason: copy })
    })

    test('only the newest run decides', () => {
      const older = runOf('a', { id: 'old', state: 'cancelled', generation: 1 })
      const newer = runOf('a', { id: 'new', state: 'completed', generation: 2 })
      const view = buildAllSessionsView(
        scanOf({ sessions, runs: [older, newer], events: { a: events.a } }),
        'terminal',
        RESULT_PAGE
      )
      const resume = view.groups.find((group) => group.runtimeSessionId === 'a')!.resume
      expect(resume).toMatchObject({
        kind: 'available',
        target: { harnessRunId: 'new' },
      })
    })

    test('a run whose harness does not declare resume says so instead of offering Resume (adea-ai/adea#261)', () => {
      const run = runOf('a', { id: 'run-1', state: 'completed' })
      const resumeWith = (capabilities?: Record<string, readonly string[]>) =>
        buildAllSessionsView(
          {
            ...scanOf({ sessions, runs: [run], events: { a: events.a! } }),
            ...(capabilities
              ? { installationCapabilities: new Map(Object.entries(capabilities)) }
              : {}),
          },
          'terminal',
          RESULT_PAGE
        ).groups.find((group) => group.runtimeSessionId === 'a')!.resume
      expect(resumeWith({ 'installation-1': ['native', 'models'] })).toEqual({
        kind: 'blocked',
        reason: 'This harness cannot resume a run',
      })
      expect(resumeWith({ 'installation-1': ['native', 'resume'] })).toMatchObject({
        kind: 'available',
      })
      // Capabilities that were not read, or a harness the inventory does not list, are left to
      // the runtime.
      expect(resumeWith()).toMatchObject({ kind: 'available' })
      expect(resumeWith({ other: ['native'] })).toMatchObject({ kind: 'available' })
    })

    test('a run that recorded no conversation says so (adea#450)', () => {
      const resumes = [{ nativeConversationId: undefined }, {}].map(
        (extra: Partial<HarnessRun>) =>
          buildAllSessionsView(
            {
              ...scanOf({
                sessions,
                runs: [runOf('a', { id: 'run-1', state: 'completed', ...extra })],
                events: { a: events.a! },
              }),
              installationCapabilities: new Map([['installation-1', ['acp', 'resume']]]),
            },
            'terminal',
            RESULT_PAGE
          ).groups.find((group) => group.runtimeSessionId === 'a')!.resume
      )
      expect(resumes[0]).toEqual({
        kind: 'blocked',
        reason: 'This run recorded no conversation to resume',
      })
      expect(resumes[1]).toMatchObject({ kind: 'available' })
    })

    test('the verbatim reasons the design shows', () => {
      expect(RESUME_BLOCKED_COPY).toEqual({
        cancelled: 'This run was cancelled and cannot be resumed',
        non_terminal: 'This run is still active',
        missing_start: 'This run has no recorded start to resume from',
        unknown_state: 'This run’s state is unknown, so it cannot be resumed',
      })
    })
  })
})

function ioOf(overrides: Partial<AllSessionsScanIO> & { sessions: RuntimeSession[] }) {
  const { sessions, ...rest } = overrides
  const reads: string[] = []
  let live = 0
  let peak = 0
  const io: AllSessionsScanIO = {
    listSessions: async () => ({ items: sessions }),
    listRuns: async () => ({ items: [] }),
    readWindow: async (session) => {
      reads.push(session.id)
      live += 1
      peak = Math.max(peak, live)
      await new Promise((resolve) => setTimeout(resolve, 2))
      live -= 1
      return { events: [eventOf(session.id, 1)], bounded: false, confirmed: true }
    },
    assertCurrent: () => {},
    ...rest,
  }
  return { io, reads, peak: () => peak }
}

describe('scanAllSessions', () => {
  test('reads the most recently active sessions first, a few at a time', async () => {
    const sessions = Array.from({ length: 30 }, (_, index) => sessionOf(`s${index}`))
    const runs = [
      runOf('s29', { id: 'r29', startedAt: '2026-09-23T10:00:00.000Z' }),
      runOf('s28', { id: 'r28', startedAt: '2026-09-22T10:00:00.000Z' }),
    ]
    const { io, reads, peak } = ioOf({ sessions, listRuns: async () => ({ items: runs }) })
    const scan = await scanAllSessions(io)
    expect(reads.slice(0, 2)).toEqual(['s29', 's28'])
    expect(reads).toHaveLength(SCAN_MAX_SESSIONS)
    expect(peak()).toBeLessThanOrEqual(4)
    expect(scan.searched).toBe(SCAN_MAX_SESSIONS)
    expect(scan.partial).toBe(true)
    expect(scan.sessions).toHaveLength(30)
  })

  test('is complete when every session fits and every window is whole', async () => {
    const sessions = [sessionOf('a'), sessionOf('b')]
    const { io } = ioOf({ sessions })
    const scan = await scanAllSessions(io, () => 42)
    expect(scan).toMatchObject({ searched: 2, partial: false, scannedAt: 42 })
  })

  test('skips archived and terminal-only sessions and says nothing is missing for them', async () => {
    const sessions = [
      sessionOf('a'),
      sessionOf('archived', { archived: true }),
      sessionOf('terminal', { projection: 'terminal_fallback' }),
    ]
    const { io, reads } = ioOf({ sessions })
    const scan = await scanAllSessions(io)
    expect(reads).toEqual(['a'])
    expect(scan.partial).toBe(false)
  })

  test('a bounded or unreadable window makes the scan partial, not failed', async () => {
    const { io } = ioOf({
      sessions: [sessionOf('a'), sessionOf('b'), sessionOf('c')],
      readWindow: async (session) => {
        if (session.id === 'b') throw new Error('socket closed')
        if (session.id === 'c') return undefined
        return { events: [eventOf('a', 1)], bounded: true, confirmed: true }
      },
    })
    const scan = await scanAllSessions(io)
    expect(scan.searched).toBe(1)
    expect(scan.partial).toBe(true)
  })

  test('fails when no session could be read at all', async () => {
    const { io } = ioOf({ sessions: [sessionOf('a')], readWindow: async () => undefined })
    await expect(scanAllSessions(io)).rejects.toThrow()
  })

  test('a window the host did not confirm complete makes the scan partial', async () => {
    const { io } = ioOf({
      sessions: [sessionOf('a')],
      readWindow: async () => ({ events: [eventOf('a', 1)], bounded: false, confirmed: false }),
    })
    const scan = await scanAllSessions(io)
    expect(scan.searched).toBe(1)
    expect(scan.partial).toBe(true)
  })

  test('a truncated list or runs page, or a repeated cursor, is reported as partial', async () => {
    const paged = ioOf({
      sessions: [],
      listSessions: async (cursor) => ({
        items: [sessionOf(cursor ?? 'first')],
        nextCursor: 'same',
      }),
    })
    const scan = await scanAllSessions(paged.io)
    expect(scan.partial).toBe(true)
    expect(scan.sessions.length).toBeLessThanOrEqual(3)
  })

  test('runs that cannot be read do not stop a search of prompts and replies', async () => {
    const { io } = ioOf({
      sessions: [sessionOf('a')],
      listRuns: async () => {
        throw new Error('dev.harness.read is not granted')
      },
    })
    const scan = await scanAllSessions(io)
    expect(scan.runs).toEqual([])
    expect(scan.searched).toBe(1)
  })

  test('stops when the workspace changes in flight', async () => {
    let calls = 0
    const { io } = ioOf({
      sessions: [sessionOf('a')],
      assertCurrent: () => {
        calls += 1
        if (calls > 2) throw new Error('context changed')
      },
    })
    await expect(scanAllSessions(io)).rejects.toThrow('context changed')
  })
})

function fakeStream() {
  let state: TranscriptAccumulator = createTranscriptAccumulator({
    runtimeSessionId: 'a',
    generation: 1,
  })
  let through: string | undefined
  const listeners = new Set<(next: TranscriptAccumulator) => void>()
  let closed = 0
  const stream: RuntimeEventStream = {
    state: () => state,
    deliveredThrough: () => through,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: () => {
      closed += 1
    },
  }
  const notify = () => {
    for (const listener of listeners) listener(state)
  }
  return {
    stream,
    closed: () => closed,
    push(next: Partial<TranscriptAccumulator>) {
      state = { ...state, ...next }
      notify()
    },
    /** The host's replay-end heartbeat. */
    caughtUp(sequence: string) {
      through = sequence
      notify()
    },
  }
}

describe('readEventWindow', () => {
  test('is confirmed complete only once the host proves its replay finished, then closes', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 200, timeoutMs: 500 })
    fake.push({ expectedSequence: '1' })
    fake.push({ events: [eventOf('a', 1)], expectedSequence: '2' })
    fake.caughtUp('1')
    // No waiting on a quiet period: the proof settles it at once.
    await expect(window).resolves.toEqual({
      events: [eventOf('a', 1)],
      bounded: false,
      confirmed: true,
    })
    expect(fake.closed()).toBe(1)
  })

  test('a quiet stream with no proof is returned, but not as confirmed', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 10, timeoutMs: 500 })
    fake.push({ expectedSequence: '1' })
    fake.push({ events: [eventOf('a', 1)], expectedSequence: '2' })
    await expect(window).resolves.toEqual({
      events: [eventOf('a', 1)],
      bounded: false,
      confirmed: false,
    })
  })

  test('a heartbeat naming events that have not arrived is not proof', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 10, timeoutMs: 500 })
    fake.push({ expectedSequence: '1' })
    fake.push({ events: [eventOf('a', 1)], expectedSequence: '2' })
    fake.caughtUp('5')
    await expect(window).resolves.toMatchObject({ confirmed: false })
  })

  test('an empty log is confirmed by a heartbeat at 0', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 200, timeoutMs: 500 })
    fake.push({ expectedSequence: '0' })
    fake.caughtUp('0')
    await expect(window).resolves.toEqual({ events: [], bounded: false, confirmed: true })
  })

  test('waits for the stream to open instead of settling an empty window early', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 5, timeoutMs: 500 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    fake.push({ expectedSequence: '1' })
    await expect(window).resolves.toEqual({ events: [], bounded: false, confirmed: false })
  })

  test('a stream that never opens is unread at the timeout', async () => {
    const fake = fakeStream()
    await expect(
      readEventWindow(fake.stream, { quietMs: 5, timeoutMs: 20 })
    ).resolves.toBeUndefined()
    expect(fake.closed()).toBe(1)
  })

  test('a gap, conflict or older generation makes the window unread', async () => {
    for (const availability of [
      {
        status: 'resync_required',
        reason: 'sequence_gap',
        expectedSequence: '1',
        receivedSequence: '9',
      },
      { status: 'conflict', sourceEventId: 'x' },
      { status: 'stale_generation', generation: 3 },
    ] as const) {
      const fake = fakeStream()
      const window = readEventWindow(fake.stream, { quietMs: 5, timeoutMs: 500 })
      fake.push({ expectedSequence: '1', availability })
      await expect(window).resolves.toBeUndefined()
      expect(fake.closed()).toBe(1)
    }
  })

  test('a replay still running at the timeout is kept, unconfirmed', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 30, timeoutMs: 60 })
    fake.push({ expectedSequence: '1' })
    let sequence = 1
    const feed = setInterval(() => {
      sequence += 1
      fake.push({ events: [eventOf('a', sequence - 1)], expectedSequence: String(sequence) })
    }, 10)
    const result = await window
    clearInterval(feed)
    expect(result?.confirmed).toBe(false)
    expect(result?.events.length).toBeGreaterThan(0)
    expect(fake.closed()).toBe(1)
  })

  test('reports a window retention cut short as bounded', async () => {
    const fake = fakeStream()
    const window = readEventWindow(fake.stream, { quietMs: 200, timeoutMs: 500 })
    fake.push({
      expectedSequence: '5',
      retention: { maxEvents: 1_000, complete: false, reason: 'retention' },
    })
    fake.caughtUp('4')
    await expect(window).resolves.toMatchObject({ bounded: true, confirmed: true })
  })
})

describe('newestScanOnly', () => {
  test('an older scan finishing after a newer one is no longer current', async () => {
    const begin = newestScanOnly()
    let shown = 'none'
    const run = async (label: string, delay: number) => {
      const newest = begin()
      await new Promise((resolve) => setTimeout(resolve, delay))
      if (newest()) shown = label
    }
    // The first scan is slow and finishes last: it must not replace the second.
    await Promise.all([run('older', 30), run('newer', 5)])
    expect(shown).toBe('newer')
  })

  test('the newest scan stays current until another begins', () => {
    const begin = newestScanOnly()
    const first = begin()
    expect(first()).toBe(true)
    const second = begin()
    expect([first(), second()]).toEqual([false, true])
  })
})

describe('turnIdForEvent', () => {
  const events = [
    eventOf('a', 1, { payload: { text: 'first ask' } }),
    eventOf('a', 2, { kind: 'tool.requested', payload: { name: 'bash' } }),
    eventOf('a', 3, { kind: 'turn.result', payload: { summary: 'done' } }),
    eventOf('a', 4, { payload: { text: 'second ask' } }),
  ]
  const turns = buildHistoryTurns(events)

  test('a prompt maps to its own turn and later events to the latest prompt before them', () => {
    expect(turnIdForEvent(turns, events, 'a-event-1')).toBe('a-event-1')
    expect(turnIdForEvent(turns, events, 'a-event-3')).toBe('a-event-1')
    expect(turnIdForEvent(turns, events, 'a-event-4')).toBe('a-event-4')
  })

  test('an event the window does not hold has no turn', () => {
    expect(turnIdForEvent(turns, events, 'gone')).toBeUndefined()
  })
})
