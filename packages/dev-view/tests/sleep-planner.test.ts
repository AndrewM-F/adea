// adea#394: which sessions the client asks the host to put to sleep. Only a hidden, used session
// whose own agent finished in a terminal with a conversation it can reopen is planned; the host
// rechecks every one.
import { describe, expect, test } from 'bun:test'

import {
  SLEEP_PLAN_BATCH,
  isSleepCandidate,
  planIdleSleep,
  sleepCandidateFor,
  type SleepPlanRun,
  type SleepPlanSession,
} from '../src/sleep/sleep-planner'

const session = (id: string, more: Partial<SleepPlanSession> = {}): SleepPlanSession => ({
  id,
  state: 'active',
  generation: 2,
  hasActivity: true,
  ...more,
})
const finished = (sessionId: string, more: Partial<SleepPlanRun> = {}): SleepPlanRun => ({
  id: `run_${sessionId}`,
  runtimeSessionId: sessionId,
  state: 'awaiting_input',
  version: 4,
  terminalId: `term_${sessionId}`,
  resumable: true,
  ...more,
})

describe('idle sleep planner (adea#394)', () => {
  test('a finished, resumable terminal agent is planned with its exact identity', () => {
    expect(sleepCandidateFor(session('a'), [finished('a')])).toEqual({
      runtimeSessionId: 'a',
      generation: 2,
      harnessRunId: 'run_a',
      runVersion: 4,
    })
  })

  test('working, waiting, second-agent, chat and non-resumable agents are never planned', () => {
    const reasons = [
      sleepCandidateFor(session('a'), [finished('a', { state: 'working' })]),
      sleepCandidateFor(session('a'), [finished('a', { state: 'awaiting_approval' })]),
      sleepCandidateFor(session('a'), [finished('a', { pendingApprovals: 1 })]),
      sleepCandidateFor(session('a'), [
        finished('a'),
        finished('a', { id: 'two', alongside: true }),
      ]),
      sleepCandidateFor(session('a'), [finished('a', { terminalId: undefined })]),
      sleepCandidateFor(session('a'), [finished('a', { resumable: false })]),
      sleepCandidateFor(session('a'), []),
      sleepCandidateFor(session('a', { hasActivity: false }), [finished('a')]),
      sleepCandidateFor(session('a', { sleeping: true }), [finished('a')]),
      sleepCandidateFor(session('a', { state: 'archived' }), [finished('a')]),
    ]
    for (const reason of reasons) expect(isSleepCandidate(reason)).toBe(false)
  })

  test('an agent in a turn is busy, unless it could never sleep anyway', () => {
    const working = sleepCandidateFor(session('a'), [finished('a', { state: 'working' })])
    expect(isSleepCandidate(working)).toBe(false)
    expect(working).toMatchObject({ busy: true })
    // Not reopenable (the host says so), or not in a terminal: never shown as only busy.
    for (const more of [{ resumable: false }, { terminalId: undefined }])
      expect(
        sleepCandidateFor(session('a'), [finished('a', { state: 'working', ...more })])
      ).not.toHaveProperty('busy')
  })

  test('shown and in-flight sessions are skipped, and a pass is bounded', () => {
    const ids = Array.from({ length: SLEEP_PLAN_BATCH + 3 }, (_, index) => `s${index}`)
    const planned = planIdleSleep({
      sessions: ids.map((id) => session(id)),
      runs: ids.map((id) => finished(id)),
      shownSessionIds: new Set(['s0']),
      inFlight: new Set(['s1']),
    })
    expect(planned).toHaveLength(SLEEP_PLAN_BATCH)
    expect(planned.map((candidate) => candidate.runtimeSessionId)).not.toContain('s0')
    expect(planned.map((candidate) => candidate.runtimeSessionId)).not.toContain('s1')
  })

  test('out-of-order runs, multiple runs per session and empty inputs keep exact order and identities', () => {
    const runs: SleepPlanRun[] = [
      finished('s2', { id: 'run_s2', version: 5 }),
      finished('s5', { id: 'run_s5_old', state: 'completed' }),
      finished('s1', { id: 'run_s1a', state: 'working' }),
      finished('s5', { id: 'run_s5', version: 9 }),
      finished('s3', { id: 'run_s3', resumable: false }),
      finished('s4', { id: 'run_s4', terminalId: undefined }),
      finished('s1', { id: 'run_s1b' }),
      finished('s6', { id: 'run_s6', pendingQuestion: true }),
      finished('s8', { id: 'run_s8', state: 'awaiting_approval' }),
    ]
    const sessions: SleepPlanSession[] = [
      session('s7'),
      session('s5'),
      session('s1'),
      session('s2', { generation: 3 }),
      session('s3'),
      session('s4'),
      session('s6'),
      session('s8'),
      session('s9', { state: 'archived' }),
      session('s10', { sleeping: true }),
      session('s11', { hasActivity: false }),
    ]
    const planned = planIdleSleep({
      sessions,
      runs,
      shownSessionIds: new Set(),
      inFlight: new Set(),
      limit: Number.POSITIVE_INFINITY,
    })
    expect(planned).toEqual([
      { runtimeSessionId: 's5', generation: 2, harnessRunId: 'run_s5', runVersion: 9 },
      { runtimeSessionId: 's2', generation: 3, harnessRunId: 'run_s2', runVersion: 5 },
    ])
    expect(isSleepCandidate(sleepCandidateFor(session('s1'), runs))).toBe(false)
    expect(isSleepCandidate(sleepCandidateFor(session('s6'), runs))).toBe(false)
    expect(
      planIdleSleep({
        sessions: [],
        runs,
        shownSessionIds: new Set(),
        inFlight: new Set(),
      })
    ).toEqual([])
    expect(
      planIdleSleep({
        sessions,
        runs: [],
        shownSessionIds: new Set(),
        inFlight: new Set(),
      })
    ).toEqual([])
  })

  test('a run snapshot is grouped once per pass and reused for later sessions', () => {
    const reads = { count: 0 }
    const runs: SleepPlanRun[] = Array.from({ length: 40 }, (_, index) => {
      const run = finished(`s${index}`, { id: `run_${index}` })
      Object.defineProperty(run, 'runtimeSessionId', {
        enumerable: true,
        get() {
          reads.count += 1
          return `s${index}`
        },
      })
      return run
    })
    const sessions = Array.from({ length: 60 }, (_, index) => session(`s${index}`))
    const pass = () =>
      planIdleSleep({
        sessions,
        runs,
        shownSessionIds: new Set(),
        inFlight: new Set(),
        limit: Number.POSITIVE_INFINITY,
      })
    const first = pass()
    expect(first).toHaveLength(40)
    expect(first.map((candidate) => candidate.runtimeSessionId)).toEqual(
      sessions.slice(0, 40).map((entry) => entry.id)
    )
    const readsAfterFirstPass = reads.count
    expect(readsAfterFirstPass).toBeLessThanOrEqual(runs.length)
    expect(pass()).toEqual(first)
    expect(reads.count).toBe(readsAfterFirstPass)
    expect(sleepCandidateFor(sessions[0]!, runs)).toEqual(first[0]!)
    expect(reads.count).toBe(readsAfterFirstPass)
  })
})
