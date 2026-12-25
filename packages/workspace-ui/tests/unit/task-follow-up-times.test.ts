import { afterEach, describe, expect, test } from 'bun:test'
import type { TaskFollowUp, TaskSummary } from '@adea-ai/types'

import { FOLLOW_UP_PRESETS, followUpPresetCommand } from '../../src/task-follow-ups'
import {
  followUpLateCopy,
  followUpUpdate,
  followUpWhen,
  taskOverviewItem,
} from '../../src/task-overview-model'

// The times a person picks for a follow-up (adea#438), where the clocks change.

const zone = process.env.TZ
afterEach(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})
const preset = (label: string, now: string) => {
  const found = FOLLOW_UP_PRESETS.find((entry) => entry.label === label)!
  const command = followUpPresetCommand(found, new Date(now))
  return command.op === 'schedule' ? command.dueAt : undefined
}

describe('a follow-up picked just before the clocks change', () => {
  test('"tomorrow morning" is 9 AM on the wall, not 24 hours on', () => {
    process.env.TZ = 'America/New_York'
    // Clocks go forward on 14 March 2027 and back on 7 November 2027.
    expect(preset('Check back tomorrow morning', '2027-03-13T22:00:00.000Z')).toBe(
      '2027-03-14T13:00:00.000Z'
    )
    expect(preset('Check back tomorrow morning', '2027-11-06T22:00:00.000Z')).toBe(
      '2027-11-07T14:00:00.000Z'
    )
    expect(preset('Check back in 3 days', '2027-03-12T22:00:00.000Z')).toBe(
      '2027-03-15T13:00:00.000Z'
    )
  })

  test('"in 1 hour" is an hour of real time, across the skipped and the repeated hour', () => {
    process.env.TZ = 'America/New_York'
    expect(preset('Check back in 1 hour', '2027-03-14T06:30:00.000Z')).toBe(
      '2027-03-14T07:30:00.000Z'
    )
    expect(preset('Check back in 1 hour', '2027-11-07T05:30:00.000Z')).toBe(
      '2027-11-07T06:30:00.000Z'
    )
  })

  test('the row names the day by the wall clock, on a 23-hour and a 25-hour day', () => {
    process.env.TZ = 'America/New_York'
    // 11:30 PM the night before each change, for 9 AM the next morning.
    for (const [now, due] of [
      ['2027-03-14T04:30:00.000Z', '2027-03-14T13:00:00.000Z'],
      ['2027-11-07T03:30:00.000Z', '2027-11-07T14:00:00.000Z'],
    ])
      expect(followUpWhen(due!, Date.parse(now!))).toMatch(/^9:00\sAM tomorrow$/)
  })

  test('a zone with no clock change gets the same instant every day of the year', () => {
    process.env.TZ = 'America/Puerto_Rico'
    expect(preset('Check back tomorrow morning', '2027-03-13T22:00:00.000Z')).toBe(
      '2027-03-14T13:00:00.000Z'
    )
    expect(preset('Check back tomorrow morning', '2027-11-06T22:00:00.000Z')).toBe(
      '2027-11-07T13:00:00.000Z'
    )
  })
})

describe('a follow-up past its time', () => {
  const due = Date.parse('2026-12-20T03:30:00.000Z')
  const check: TaskFollowUp = {
    id: 'f1',
    title: 'Look at the first backup run',
    dueAt: new Date(due).toISOString(),
    state: 'scheduled',
    author: 'person',
    createdAt: '2026-12-19T00:00:00.000Z',
  }
  const minutes = (count: number) => due + count * 60_000

  test('says how late it is, once it is a minute past', () => {
    expect(followUpLateCopy(check, minutes(-5))).toBeUndefined()
    expect(followUpLateCopy(check, minutes(0.9))).toBeUndefined()
    expect(followUpLateCopy(check, minutes(12))).toBe('12 min late')
    expect(followUpLateCopy(check, minutes(200))).toBe('3 hr late')
    expect(followUpLateCopy(check, minutes(60 * 24 * 3))).toBe('3 days late')
    expect(followUpLateCopy({ ...check, state: 'cancelled' }, minutes(12))).toBeUndefined()
  })

  test('a finished one keeps how late it started, however long ago that was', () => {
    const fired: TaskFollowUp = {
      ...check,
      state: 'fired',
      firedAt: new Date(minutes(12)).toISOString(),
    }
    expect(followUpLateCopy(fired, minutes(9_000))).toBe('12 min late')
    expect(
      followUpLateCopy({ ...fired, firedAt: new Date(due + 2_000).toISOString() }, minutes(9_000))
    ).toBeUndefined()
  })

  test('its row says why when this machine knows, and that it is running when it is', () => {
    process.env.TZ = 'UTC'
    const blocked = { tone: 'blocked', text: 'Waiting for your machine to connect.' } as const
    expect(followUpUpdate(check, minutes(12), blocked)).toMatch(
      /^Check due 3:30.AM, 12 min late · Waiting for your machine to connect\.$/
    )
    expect(followUpUpdate(check, minutes(12))).toMatch(
      /12 min late · Look at the first backup run$/
    )
    expect(
      followUpUpdate(check, minutes(0.1), { tone: 'progress', text: 'Octy is checking back.' })
    ).toBe('Octy is checking back.')
    // Not due yet: a note about the task does not stand in for the time.
    expect(followUpUpdate(check, minutes(-5), blocked)).toMatch(/^Next check 3:30.AM/)
  })

  test('a queued task says why it has not started', () => {
    const task = {
      id: 't1',
      title: 'Fix the build',
      objective: 'Fix the build',
      lifecycleState: 'queued',
      conversation: {},
    } as unknown as TaskSummary
    const note = {
      tone: 'blocked',
      text: 'Background work is paused. Resume to let Octy start it.',
    } as const
    expect(taskOverviewItem(task, { note })).toMatchObject({ status: 'on_hold', update: note.text })
    // Details that only repeat the title are left out of the row.
    expect(taskOverviewItem(task).update).toBeUndefined()
    expect(taskOverviewItem({ ...task, objective: 'Start with Linux' }).update).toBe(
      'Start with Linux'
    )
  })
})
