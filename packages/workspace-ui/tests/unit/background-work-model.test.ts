import { describe, expect, test } from 'bun:test'

import {
  backgroundAdmission,
  backgroundWorkCopy,
  backgroundWorkErrorMessage,
  backgroundWorkScope,
  backgroundWorkStatus,
  readBackgroundHold,
  type BackgroundSource,
} from '../../src/background-work-model'
import type { BackgroundWorkHold } from '../../src/platform'

// Pause background work (adea#442): the admission contract every unattended source applies, the
// card's states, and the scope the confirm lists before a pause applies.

const on: BackgroundWorkHold = { state: 'running', revision: 2, lead: true, finishing: 0 }
const paused: BackgroundWorkHold = {
  state: 'paused',
  revision: 3,
  lead: true,
  finishing: 0,
  pausedAt: '2026-12-19T13:40:00.000Z',
}

const unattended: readonly BackgroundSource[] = [
  { kind: 'automation_schedule' },
  { kind: 'connector_event' },
  { kind: 'kanban_card' },
  { kind: 'morning_brief' },
  { kind: 'check_in' },
  { kind: 'task_follow_up', scheduledBy: 'agent' },
]

describe('admission under a pause', () => {
  test('a pause stops every unattended source; on, they all start', () => {
    for (const source of unattended) {
      expect(backgroundAdmission(paused, source)).toEqual({
        admitted: false,
        reason: 'background_paused',
      })
      expect(backgroundAdmission(on, source)).toEqual({ admitted: true })
    }
  })

  test('a person’s messages and the follow-ups they set still go through', () => {
    for (const hold of [paused, 'unknown' as const]) {
      expect(backgroundAdmission(hold, { kind: 'direct_message' })).toEqual({ admitted: true })
      expect(backgroundAdmission(hold, { kind: 'task_follow_up', scheduledBy: 'person' })).toEqual({
        admitted: true,
      })
    }
    // The follow-ups the agent proposed wait.
    expect(backgroundAdmission(paused, { kind: 'task_follow_up', scheduledBy: 'agent' })).toEqual({
      admitted: false,
      reason: 'background_paused',
    })
  })

  test('an unreadable hold holds unattended work; a host with no holds lets it start', () => {
    expect(backgroundAdmission('unknown', { kind: 'kanban_card' })).toEqual({
      admitted: false,
      reason: 'background_unknown',
    })
    expect(backgroundAdmission('none', { kind: 'kanban_card' })).toEqual({ admitted: true })
  })

  test('two agents: each source reads its own agent’s hold, so only the paused one waits', async () => {
    const holds = new Map<string, BackgroundWorkHold>([
      ['octy', paused],
      ['other', { ...on, lead: false }],
    ])
    const admit = async (agentId: string) =>
      backgroundAdmission(await readBackgroundHold(async () => holds.get(agentId)!), {
        kind: 'check_in',
      })
    expect((await admit('octy')).admitted).toBe(false)
    expect((await admit('other')).admitted).toBe(true)
  })

  test('a read is never a cached answer: failures map to unknown or none', async () => {
    expect(await readBackgroundHold(undefined)).toBe('none')
    expect(
      await readBackgroundHold(async () => {
        throw new Error('automations_outdated')
      })
    ).toBe('none')
    expect(
      await readBackgroundHold(async () => {
        throw new Error('pi_device_unavailable')
      })
    ).toBe('unknown')
  })
})

describe('the Background work card', () => {
  test('states: on, paused, finishing, waiting on host, unknown', () => {
    expect(backgroundWorkStatus(undefined).kind).toBe('loading')
    expect(backgroundWorkStatus({ hold: on }).kind).toBe('on')
    expect(backgroundWorkStatus({ hold: paused }).kind).toBe('paused')
    expect(backgroundWorkStatus({ hold: { ...paused, finishing: 2 } }).kind).toBe('finishing')
    expect(backgroundWorkStatus({ error: 'pi_device_unavailable' }).kind).toBe('waiting_on_host')
    expect(backgroundWorkStatus({ error: 'automations_outdated' }).kind).toBe('unknown')
    expect(backgroundWorkStatus({}).kind).toBe('unknown')
  })

  test('copy follows the canvas', () => {
    expect(
      backgroundWorkCopy(backgroundWorkStatus({ hold: on }), { next: 'Check-ins at 12:00 PM' })
    ).toEqual({ title: 'Background work on', detail: 'Next: Check-ins at 12:00 PM' })
    expect(
      backgroundWorkCopy(backgroundWorkStatus({ hold: paused }), { since: () => '9:40 AM' })
    ).toEqual({
      title: 'Background work paused',
      detail: 'Since 9:40 AM · your messages still go through',
    })
    expect(
      backgroundWorkCopy(backgroundWorkStatus({ hold: { ...paused, finishing: 1 } })).detail
    ).toBe('1 run finishing')
    expect(backgroundWorkCopy({ kind: 'unknown' }).title).toBe('Background work unknown')
    for (const kind of ['on', 'paused', 'waiting_on_host', 'unknown'] as const) {
      const status =
        kind === 'on' || kind === 'paused'
          ? backgroundWorkStatus({ hold: kind === 'on' ? on : paused })
          : { kind }
      const text = Object.values(backgroundWorkCopy(status)).join(' ')
      expect(text).not.toContain('\u2014')
    }
  })

  test('the confirm lists what stops and what keeps going before it applies', () => {
    const octy = { id: 'octy', name: 'Octy', isWorkspaceLead: true }
    expect(
      backgroundWorkScope(octy, {
        automationsOn: 2,
        eventStarts: 1,
        builtIns: true,
        followUps: true,
      })
    ).toEqual({
      stops: [
        'Morning brief and check-ins',
        'Your 2 automations that are on',
        'Starts from connector events',
        'Cards queued for Octy on Kanban',
        'Follow-ups Octy proposed',
      ],
      keepsGoing: [
        'Your messages to Octy',
        'Follow-ups you set on a task',
        'Tasks already running (stop them in Tasks)',
      ],
    })
    // Only what exists is listed.
    expect(backgroundWorkScope(octy, { automationsOn: 1, eventStarts: 0 }).stops).toEqual([
      'Your automation that is on',
      'Cards queued for Octy on Kanban',
    ])
    // Another agent's pause covers none of the lead's sources.
    expect(
      backgroundWorkScope({ id: 'b', name: 'Scout' }, { automationsOn: 2, eventStarts: 1 }).stops
    ).toEqual([])
  })

  test('a stale change says it was changed elsewhere', () => {
    expect(backgroundWorkErrorMessage(new Error('AUTOMATION_BACKGROUND_REVISION_CONFLICT'))).toBe(
      'Changed on another device. Showing the latest.'
    )
  })
})
