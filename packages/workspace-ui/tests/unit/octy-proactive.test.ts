import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { createRoot } from 'solid-js'

import {
  builtInSpec,
  deliveriesOfRun,
  localDay,
  missingBuiltIns,
  proactiveAdmission,
  shownInTranscript,
  sourceKey,
} from '../../src/octy-proactive-model'
import { createOctyProactiveRunner } from '../../src/octy-proactive-runner'
import type {
  Automation,
  AutomationRun,
  AutomationsService,
  BackgroundWorkHold,
} from '../../src/platform'

// Octy's brief and check-ins (adea#446): built-in automations whose finished runs post in Octy's
// own conversation, keyed per occurrence, and only while its background work is on.

const WORKSPACE = 'w-1'
const NOW = Date.parse('2026-12-19T13:00:00.000Z')
const lead = { id: 'lead-1', name: 'Octy', isWorkspaceLead: true } as AgentSummary
const running: BackgroundWorkHold = { state: 'running', revision: 2, lead: true, finishing: 0 }
const paused: BackgroundWorkHold = {
  state: 'paused',
  revision: 3,
  lead: true,
  finishing: 0,
  pausedAt: '2026-12-19T09:00:00.000Z',
}

const automation = (kind: 'morning-brief' | 'check-ins'): Automation => ({
  automationId: kind === 'morning-brief' ? 'uwf_brief' : 'uwf_checks',
  version: 1,
  spec: builtInSpec(kind, 'America/Halifax'),
  specDigest: 'sha256:x',
  updatedAt: '2026-12-18T00:00:00.000Z',
  builtIn: true,
  builtInKind: kind,
})

const briefRun = (overrides: Partial<AutomationRun> = {}): AutomationRun => ({
  runId: 'uwr_brief1',
  automationId: 'uwf_brief',
  version: 1,
  trigger: 'schedule',
  state: 'succeeded',
  createdAt: '2026-12-19T12:00:00.000Z',
  updatedAt: '2026-12-19T12:03:00.000Z',
  finishedAt: '2026-12-19T12:03:00.000Z',
  scheduledFor: '2026-12-19T12:00:00.000Z',
  steps: [
    {
      stepId: 'brief',
      kind: 'agent',
      state: 'succeeded',
      attempts: 1,
      output: { connected: true, brief: 'Three things need you today.' },
    },
  ],
  ...overrides,
})

const quietCheckIn: AutomationRun = {
  runId: 'uwr_quiet',
  automationId: 'uwf_checks',
  version: 1,
  trigger: 'schedule',
  state: 'skipped',
  skipReason: 'precheck',
  createdAt: '2026-12-19T12:00:00.000Z',
  updatedAt: '2026-12-19T12:00:01.000Z',
  finishedAt: '2026-12-19T12:00:01.000Z',
  steps: [
    { stepId: 'attention', kind: 'check', state: 'succeeded', attempts: 1, verdict: 'quiet' },
    { stepId: 'check-in', kind: 'agent', state: 'skipped', attempts: 0 },
  ],
}

const actionableCheckIn = (suggest = true): AutomationRun => ({
  ...quietCheckIn,
  runId: 'uwr_loud',
  state: 'succeeded',
  skipReason: undefined,
  steps: [
    { stepId: 'attention', kind: 'check', state: 'succeeded', attempts: 1, verdict: 'actionable' },
    {
      stepId: 'check-in',
      kind: 'agent',
      state: 'succeeded',
      attempts: 1,
      output: {
        message: 'Nightly report failed at 6:12 AM.',
        ...(suggest
          ? {
              suggestionTitle: 'Fix the nightly report',
              suggestionWhy: 'It failed twice this week.',
              suggestionFirstStep: 'Read the last run log.',
              suggestionSource: 'automation:nightly-report',
            }
          : {}),
      },
    },
  ],
})

describe('built-in automations', () => {
  test('the brief runs each morning in the person’s zone; check-ins open with a model-free check', () => {
    const brief = builtInSpec('morning-brief', 'America/Halifax')
    expect(brief.schedule).toMatchObject({ cron: '0 8 * * *', timeZone: 'America/Halifax' })
    expect(brief.steps[0]).toMatchObject({ kind: 'agent', continueIf: 'connected' })
    const checks = builtInSpec('check-ins', 'Europe/Paris')
    expect(checks.steps[0]).toMatchObject({
      kind: 'check',
      check: { id: 'automations.attention', inputs: {} },
    })
    expect(checks.steps[1]?.kind).toBe('agent')
    expect(missingBuiltIns([automation('check-ins')])).toEqual(['morning-brief'])
    expect(missingBuiltIns([automation('check-ins'), automation('morning-brief')])).toEqual([])
  })

  test('the brief’s day is the person’s local day, across DST changes', () => {
    // 8:00 AM in Halifax: ADT (UTC-3) on the day DST ends, AST (UTC-4) the day after.
    expect(localDay('2026-11-01T11:00:00.000Z', 'America/Halifax')).toBe('2026-11-01')
    expect(localDay('2026-11-02T12:00:00.000Z', 'America/Halifax')).toBe('2026-11-02')
    // Late evening local time is still that day, though UTC has moved on.
    expect(localDay('2026-03-09T02:30:00.000Z', 'America/Halifax')).toBe('2026-03-08')
  })
})

const system = (systemId: string, deleted = false) => ({
  sender: { kind: 'system' as const, systemId },
  deleted,
})

describe('what a finished run posts', () => {
  test('the brief posts once per local day; nothing when nothing is connected', () => {
    expect(deliveriesOfRun(automation('morning-brief'), briefRun(), 'America/Halifax')).toEqual([
      { ref: { kind: 'brief', key: '2026-12-19' }, text: 'Three things need you today.' },
    ])
    const unconnected = briefRun({
      state: 'skipped',
      skipReason: 'precheck',
      steps: [
        {
          stepId: 'brief',
          kind: 'agent',
          state: 'succeeded',
          attempts: 1,
          output: { connected: false },
        },
      ],
    })
    expect(deliveriesOfRun(automation('morning-brief'), unconnected, 'America/Halifax')).toEqual([])
  })

  test('a quiet check-in posts nothing; an actionable one posts one message and one suggestion', () => {
    expect(deliveriesOfRun(automation('check-ins'), quietCheckIn, 'UTC')).toEqual([])
    const loud = deliveriesOfRun(automation('check-ins'), actionableCheckIn(), 'UTC')
    expect(loud.map((delivery) => delivery.ref.kind)).toEqual(['check_in', 'suggestion'])
    expect(loud[0]).toEqual({
      ref: { kind: 'check_in', key: 'uwr_loud' },
      text: 'Nightly report failed at 6:12 AM.',
    })
    expect(loud[1]?.ref.key).toBe(`s-${sourceKey('automation:nightly-report')}`)
    expect(JSON.parse(loud[1]!.text)).toEqual({
      title: 'Fix the nightly report',
      why: 'It failed twice this week.',
      firstStep: 'Read the last run log.',
    })
    expect(
      deliveriesOfRun(automation('check-ins'), actionableCheckIn(false), 'UTC').map(
        (delivery) => delivery.ref.kind
      )
    ).toEqual(['check_in'])
  })

  test('posting follows the pause rule: only while background work is on', () => {
    expect(proactiveAdmission(running, 'morning-brief')).toEqual({ admitted: true })
    expect(proactiveAdmission(paused, 'morning-brief')).toEqual({
      admitted: false,
      reason: 'background_paused',
    })
    expect(proactiveAdmission(paused, 'check-ins')).toEqual({
      admitted: false,
      reason: 'background_paused',
    })
    expect(proactiveAdmission('unknown', 'check-ins')).toEqual({
      admitted: false,
      reason: 'background_unknown',
    })
    expect(proactiveAdmission('none', 'check-ins')).toEqual({ admitted: true })
  })

  test('suggestions stay out of the transcript; briefs and check-ins stay in', () => {
    expect(shownInTranscript(system('octy.brief'))).toBe(true)
    expect(shownInTranscript(system('octy.check_in'))).toBe(true)
    expect(shownInTranscript(system('octy.suggestion'))).toBe(false)
    expect(shownInTranscript(system('octy.brief', true))).toBe(false)
    expect(shownInTranscript(system('restored-history', true))).toBe(true)
  })
})

/** A host with both built-ins and the given runs, and a client that records every write. */
function harness(options: {
  runs: Readonly<Record<string, readonly AutomationRun[]>>
  hold: BackgroundWorkHold | Error
  automations?: readonly Automation[]
  /** The workspace's server, where two computers share one: a key that is taken answers 409. */
  taken?: Set<string>
  /** The messages it holds, where it answers a taken key with the message that has it. */
  kept?: Map<string, { deleted: boolean; deletedAt?: string }>
  /** How the server answers a post it does not take. */
  refuses?: (input: Record<string, unknown>) => number | undefined
}) {
  globalThis.localStorage?.clear()
  const hold = { current: options.hold }
  const posted: { channelId: string; input: Record<string, unknown> }[] = []
  const saved: unknown[] = []
  const taskWrites: string[] = []
  const service = {
    available: async () => true,
    list: async () => options.automations ?? [automation('morning-brief'), automation('check-ins')],
    save: async (_workspace: string, spec: unknown, _existing: unknown, extra: unknown) => {
      saved.push({ spec, extra })
      return automation('morning-brief')
    },
    runs: async (_workspace: string, automationId?: string) =>
      options.runs[automationId ?? ''] ?? [],
  } as unknown as AutomationsService
  const client = {
    createMessage: async (
      _workspace: string,
      channelId: string,
      input: Record<string, unknown>
    ) => {
      const refused = options.refuses?.(input)
      if (refused) throw new ApiClientError('Refused', refused, 'refused')
      const key = `${channelId}:${String(input.idempotencyKey)}`
      if (options.taken?.has(key))
        throw new ApiClientError('Message idempotency conflict', 409, 'conflict')
      options.taken?.add(key)
      const there = options.kept?.get(String(input.idempotencyKey))
      if (there) return { message: there }
      options.kept?.set(String(input.idempotencyKey), { deleted: false })
      posted.push({ channelId, input })
      return { message: {} }
    },
    createTask: async () => {
      taskWrites.push('create')
      throw new Error('never')
    },
    queueTask: async () => {
      taskWrites.push('queue')
      throw new Error('never')
    },
    startTask: async () => {
      taskWrites.push('start')
      throw new Error('never')
    },
  }
  const pass = createRoot(() =>
    createOctyProactiveRunner({
      client: client as never,
      automations: () => service,
      // The runner's own effect and timer stay off; the test drives each pass.
      enabled: () => false,
      workspaceId: () => WORKSPACE,
      lead: () => lead,
      channelId: () => 'lead-channel',
      timeZone: () => 'America/Halifax',
      backgroundHold: () => async () => {
        if (hold.current instanceof Error) throw hold.current
        return hold.current
      },
      now: () => NOW,
      pollMs: 3_600_000,
    })
  ).pass
  return { posted, saved, taskWrites, pass, hold }
}

describe('the runner', () => {
  test('a paused agent produces no brief and no check-in', async () => {
    const { posted, pass, taskWrites, hold } = harness({
      hold: paused,
      runs: { uwf_brief: [briefRun()], uwf_checks: [actionableCheckIn()] },
    })
    await pass()
    expect(posted).toEqual([])
    expect(taskWrites).toEqual([])
    // Resuming later does not bring back the news the pause held back.
    hold.current = running
    await pass()
    expect(posted).toEqual([])
  })

  test('an unreadable hold posts nothing (fail closed)', async () => {
    const { posted, pass } = harness({
      hold: new Error('pi_device_unavailable'),
      runs: { uwf_brief: [briefRun()] },
    })
    await pass()
    expect(posted).toEqual([])
  })

  test.each([
    [400, 1, 1],
    [413, 1, 1],
    [503, 0, 2],
  ])('a post refused with %i lets %i newer ones through', async (status, through, tries) => {
    let refused = 0
    const { posted, pass } = harness({
      hold: running,
      // The newest is listed first; the older one is posted first.
      runs: {
        uwf_checks: [{ ...actionableCheckIn(false), runId: 'uwr_new' }, actionableCheckIn()],
      },
      refuses: (input) => {
        if (!String(input.idempotencyKey).endsWith('uwr_loud')) return undefined
        refused += 1
        return status
      },
    })
    await pass()
    expect(
      posted.filter(({ input }) => String(input.idempotencyKey).endsWith('uwr_new'))
    ).toHaveLength(through)
    // What will never be taken is not sent again; what may be later is.
    await pass()
    expect(refused).toBe(tries)
  })

  test('a quiet check-in creates nothing user-facing', async () => {
    const { posted, pass, taskWrites } = harness({
      hold: running,
      runs: { uwf_checks: [quietCheckIn] },
    })
    await pass()
    expect(posted).toEqual([])
    expect(taskWrites).toEqual([])
  })

  test('while on, each occurrence posts once in the lead’s conversation, and nothing runs', async () => {
    const { posted, pass, taskWrites } = harness({
      hold: running,
      runs: { uwf_brief: [briefRun()], uwf_checks: [actionableCheckIn()] },
    })
    await pass()
    expect(
      posted.map(({ channelId, input }) => ({
        channelId,
        key: input.idempotencyKey,
        proactive: input.proactive,
      }))
    ).toEqual([
      {
        channelId: 'lead-channel',
        key: 'octy-brief:2026-12-19',
        proactive: { kind: 'brief', key: '2026-12-19' },
      },
      {
        channelId: 'lead-channel',
        key: 'octy-check_in:uwr_loud',
        proactive: { kind: 'check_in', key: 'uwr_loud' },
      },
      {
        channelId: 'lead-channel',
        key: `octy-suggestion:s-${sourceKey('automation:nightly-report')}`,
        proactive: { kind: 'suggestion', key: `s-${sourceKey('automation:nightly-report')}` },
      },
    ])
    // A suggestion is posted for the person to accept; no Task is made or started.
    expect(taskWrites).toEqual([])
    await pass()
    expect(posted).toHaveLength(3)
  })

  test('a suggestion the person took down comes back a week later, and only once', async () => {
    const base = `octy-suggestion:s-${sourceKey('automation:nightly-report')}`
    const day = 24 * 60 * 60 * 1000
    /** The conversation both computers share: a taken key answers with the message that has it. */
    const kept = new Map<string, { deleted: boolean; deletedAt?: string }>()
    const checkIn = async (runId: string) => {
      const { posted, pass } = harness({
        hold: running,
        kept,
        runs: { uwf_checks: [{ ...actionableCheckIn(), runId }] },
      })
      await pass()
      return posted
        .map(({ input }) => String(input.idempotencyKey))
        .filter((key) => key.startsWith('octy-suggestion'))
    }
    const takenDown = (daysAgo: number) => ({
      deleted: true,
      deletedAt: new Date(NOW - daysAgo * day).toISOString(),
    })
    expect(await checkIn('uwr_1')).toEqual([base])
    // Still waiting for the person: never doubled.
    expect(await checkIn('uwr_2')).toEqual([])
    kept.set(base, takenDown(6.9))
    expect(await checkIn('uwr_3')).toEqual([])
    kept.set(base, takenDown(7))
    expect(await checkIn('uwr_4')).toEqual([`${base}-2`])
    // Another computer's check-in finds the second one there.
    expect(await checkIn('uwr_5')).toEqual([])
    kept.set(`${base}-2`, takenDown(1))
    expect(await checkIn('uwr_6')).toEqual([])
    kept.set(`${base}-2`, takenDown(8))
    expect(await checkIn('uwr_7')).toEqual([`${base}-3`])
  })

  test('what finished while Octy was closed is posted oldest first', async () => {
    const morning = { ...actionableCheckIn(false), runId: 'uwr_morning' }
    const noon = { ...actionableCheckIn(false), runId: 'uwr_noon' }
    // The host lists the newest run first.
    const { posted, pass } = harness({ hold: running, runs: { uwf_checks: [noon, morning] } })
    await pass()
    expect(posted.map((post) => post.input.idempotencyKey)).toEqual([
      'octy-check_in:uwr_morning',
      'octy-check_in:uwr_noon',
    ])
  })

  test('two computers with their own hosts post one brief for the same morning', async () => {
    // Each computer runs the brief on its own host, so the run ids and the words differ.
    const taken = new Set<string>()
    const computer = (runId: string, brief: string) => {
      const run = briefRun()
      return harness({
        hold: running,
        taken,
        runs: {
          uwf_brief: [
            {
              ...run,
              runId,
              steps: run.steps?.map((step) => ({ ...step, output: { connected: true, brief } })),
            },
          ],
        },
      })
    }
    const first = computer('uwr_laptop', 'Two things need you.')
    const second = computer('uwr_desktop', 'Three things need you.')
    await Promise.all([first.pass(), second.pass()])
    await second.pass()
    await first.pass()
    const posts = [...first.posted, ...second.posted]
    expect(posts.map((post) => post.input.idempotencyKey)).toEqual(['octy-brief:2026-12-19'])
  })

  test('a brief the person runs again the same day is posted too', async () => {
    const again = briefRun({
      runId: 'uwr_again',
      trigger: 'manual',
      createdAt: '2026-12-19T13:00:00.000Z',
      scheduledFor: undefined,
    })
    const { posted, pass } = harness({
      hold: running,
      taken: new Set(),
      runs: { uwf_brief: [again, briefRun()] },
    })
    await pass()
    await pass()
    expect(posted.map((post) => post.input.idempotencyKey).toSorted()).toEqual([
      'octy-brief:2026-12-19',
      'octy-brief:2026-12-19:uwr_again',
    ])
  })

  test('proposes the built-ins the host is missing, by name', async () => {
    const { saved, pass } = harness({ hold: running, runs: {}, automations: [] })
    await pass()
    expect(saved.map((entry) => (entry as { extra: unknown }).extra)).toEqual([
      { builtIn: 'morning-brief' },
      { builtIn: 'check-ins' },
    ])
  })
})
