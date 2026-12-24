import { afterEach, describe, expect, test } from 'bun:test'

import { FOLLOW_UP_PRESETS, followUpPresetCommand } from '../../src/task-follow-ups'
import { followUpWhen } from '../../src/task-overview-model'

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
