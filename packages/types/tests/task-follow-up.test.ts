import { describe, expect, test } from 'bun:test'

import {
  applyTaskFollowUp,
  readTaskFollowUpCommand,
  scheduledTaskFollowUps,
  settleTaskFollowUps,
  TASK_FOLLOW_UP_LIMIT,
  TASK_FOLLOW_UP_SCHEDULED_LIMIT,
  type TaskFollowUp,
} from '../src/index'

const NOW = '2026-12-19T12:00:00.000Z'
const ID = '0b5a3a52-8f3e-4a4c-9a55-0a4a7c8c2f10'
const entry = (id: string, state: TaskFollowUp['state'], dueAt = NOW): TaskFollowUp => ({
  id,
  title: `Check ${id}`,
  dueAt,
  state,
  author: 'agent',
  createdAt: NOW,
})

describe('reading a follow-up command', () => {
  test('a schedule needs a title and a time; cancel and fire name a follow-up', () => {
    expect(
      readTaskFollowUpCommand({ op: 'schedule', title: '  Check R2 ', dueAt: '2026-12-20T03:30Z' })
    ).toEqual({ op: 'schedule', title: 'Check R2', dueAt: '2026-12-20T03:30:00.000Z' })
    expect(
      readTaskFollowUpCommand({ op: 'schedule', title: 'x', dueAt: '2028-02-29T23:30:00-05:00' })
    ).toMatchObject({ dueAt: '2028-03-01T04:30:00.000Z' })
    expect(readTaskFollowUpCommand({ op: 'fire', followUpId: ID })).toEqual({
      op: 'fire',
      followUpId: ID,
    })
    for (const body of [
      null,
      { op: 'schedule', title: '', dueAt: NOW },
      { op: 'schedule', title: 'x', dueAt: 'soon' },
      { op: 'schedule', title: 'x', dueAt: '2027-02-31T09:00:00Z' },
      { op: 'schedule', title: 'x', dueAt: '2027-02-29T23:30:00-05:00' },
      { op: 'schedule', title: 'x', dueAt: NOW, author: 'bot' },
      { op: 'schedule', title: 'x'.repeat(201), dueAt: NOW },
      { op: 'cancel', followUpId: 'f1' },
      { op: 'snooze', followUpId: ID },
    ])
      expect(readTaskFollowUpCommand(body)).toBeUndefined()
  })
})

describe('applying a follow-up command', () => {
  const context = { now: NOW, id: ID }

  test('schedule adds a waiting check, by the person unless the agent set it', () => {
    const outcome = applyTaskFollowUp(
      { lifecycleState: 'in_review' },
      { op: 'schedule', title: 'Check R2', dueAt: '2026-12-20T03:30:00.000Z' },
      context
    )
    expect(outcome).toEqual({
      ok: true,
      lifecycleState: 'in_review',
      followUps: [
        {
          id: ID,
          title: 'Check R2',
          dueAt: '2026-12-20T03:30:00.000Z',
          state: 'scheduled',
          author: 'person',
          createdAt: NOW,
        },
      ],
    })
  })

  test('a scheduled check keeps who set it, which the request cannot name', () => {
    const command = readTaskFollowUpCommand({
      op: 'schedule',
      title: 'Check R2',
      dueAt: '2026-12-20T03:30:00.000Z',
      scheduledByUserId: 'someone-else',
    })!
    const outcome = applyTaskFollowUp({ lifecycleState: 'in_review' }, command, {
      ...context,
      userId: 'u1',
    })
    expect(outcome.ok && outcome.followUps[0]!.scheduledByUserId).toBe('u1')
  })

  test('a done task, a check beyond a year, or too many waiting checks are refused', () => {
    const schedule = { op: 'schedule', title: 'x', dueAt: NOW } as const
    expect(applyTaskFollowUp({ lifecycleState: 'completed' }, schedule, context)).toEqual({
      ok: false,
      reason: 'conflict',
    })
    expect(
      applyTaskFollowUp(
        { lifecycleState: 'in_progress' },
        { ...schedule, dueAt: '2028-01-01T00:00:00.000Z' },
        context
      )
    ).toEqual({ ok: false, reason: 'invalid' })
    const full = Array.from({ length: TASK_FOLLOW_UP_SCHEDULED_LIMIT }, (_, index) =>
      entry(`s${index}`, 'scheduled')
    )
    expect(
      applyTaskFollowUp({ lifecycleState: 'in_progress', followUps: full }, schedule, context)
    ).toEqual({ ok: false, reason: 'conflict' })
  })

  test('the oldest settled checks drop off once the task keeps too many', () => {
    const settled = Array.from({ length: TASK_FOLLOW_UP_LIMIT }, (_, index) =>
      entry(`f${index}`, 'fired')
    )
    const outcome = applyTaskFollowUp(
      { lifecycleState: 'in_progress', followUps: settled },
      { op: 'schedule', title: 'x', dueAt: NOW },
      context
    )
    expect(outcome.ok && outcome.followUps.length).toBe(TASK_FOLLOW_UP_LIMIT)
    expect(outcome.ok && outcome.followUps[0]!.id).toBe('f1')
  })

  test('firing marks it fired and puts a task waiting for review back to In progress', () => {
    const outcome = applyTaskFollowUp(
      { lifecycleState: 'in_review', followUps: [entry(ID, 'scheduled')] },
      { op: 'fire', followUpId: ID },
      { now: '2026-12-20T03:30:00.000Z', id: 'unused' }
    )
    expect(outcome).toEqual({
      ok: true,
      lifecycleState: 'in_progress',
      followUps: [{ ...entry(ID, 'fired'), firedAt: '2026-12-20T03:30:00.000Z' }],
    })
  })

  test('a check fired or cancelled already is a conflict; an unknown one is invalid', () => {
    expect(
      applyTaskFollowUp(
        { lifecycleState: 'in_review', followUps: [entry(ID, 'fired')] },
        { op: 'fire', followUpId: ID },
        context
      )
    ).toEqual({ ok: false, reason: 'conflict' })
    expect(
      applyTaskFollowUp({ lifecycleState: 'in_review' }, { op: 'cancel', followUpId: ID }, context)
    ).toEqual({ ok: false, reason: 'invalid' })
  })

  test('a task that is done or dropped cancels its waiting checks', () => {
    const followUps = [entry('a', 'fired'), entry('b', 'scheduled')]
    expect(settleTaskFollowUps(followUps, 'completed')).toEqual([
      entry('a', 'fired'),
      entry('b', 'cancelled'),
    ])
    expect(settleTaskFollowUps(followUps, 'in_review')).toBeUndefined()
    expect(settleTaskFollowUps([entry('a', 'fired')], 'cancelled')).toBeUndefined()
  })

  test('the waiting checks come soonest first', () => {
    expect(
      scheduledTaskFollowUps([
        entry('late', 'scheduled', '2026-12-21T00:00:00.000Z'),
        entry('gone', 'cancelled', '2026-12-19T00:00:00.000Z'),
        entry('soon', 'scheduled', '2026-12-20T00:00:00.000Z'),
      ]).map(({ id }) => id)
    ).toEqual(['soon', 'late'])
  })
})

const at = (dueAt: string) => {
  const command = readTaskFollowUpCommand({ op: 'schedule', title: 'x', dueAt })
  return command?.op === 'schedule' ? command.dueAt : undefined
}

describe('a follow-up’s time and the turn that does it', () => {
  test('a time names its zone, so Adea and a machine read the same instant', () => {
    // The hour New York repeats on 7 November 2027, told apart by its offset.
    expect(at('2027-11-07T01:30:00-04:00')).toBe('2027-11-07T05:30:00.000Z')
    expect(at('2027-11-07T01:30:00-05:00')).toBe('2027-11-07T06:30:00.000Z')
    for (const local of ['2027-11-07T01:30:00', '2027-11-07T01:30', '2027-11-07', 'Nov 7 2027'])
      expect(at(local)).toBeUndefined()
  })

  test('a time already past is kept as given and waits to fire, never moved', () => {
    const dueAt = '2026-12-19T11:00:00.000Z'
    const outcome = applyTaskFollowUp(
      { lifecycleState: 'in_review' },
      { op: 'schedule', title: 'Check R2', dueAt },
      { now: NOW, id: ID }
    )
    expect(outcome.ok && outcome.followUps[0]).toMatchObject({ state: 'scheduled', dueAt })
  })

  test('a fire may name the turn that does the check, and nothing else', () => {
    const fire = { op: 'fire', followUpId: ID }
    for (const intentId of [ID, 'msg_01:a'])
      expect(readTaskFollowUpCommand({ ...fire, intentId })).toEqual({ ...fire, intentId })
    for (const intentId of ['', 'a b', 'x'.repeat(129), 7, null])
      expect(readTaskFollowUpCommand({ ...fire, intentId })).toBeUndefined()
    expect(readTaskFollowUpCommand({ op: 'cancel', followUpId: ID, intentId: ID })).toEqual({
      op: 'cancel',
      followUpId: ID,
    })
  })

  test('firing records the turn it named', () => {
    const outcome = applyTaskFollowUp(
      { lifecycleState: 'in_review', followUps: [entry(ID, 'scheduled')] },
      { op: 'fire', followUpId: ID, intentId: 'intent-1' },
      { now: NOW, id: ID }
    )
    expect(outcome.ok && outcome.followUps[0]).toMatchObject({
      state: 'fired',
      intentId: 'intent-1',
    })
  })
})
