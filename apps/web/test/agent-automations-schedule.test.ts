// Agent view › Automations previews when a schedule runs; the host decides when it does. Both must
// name the same times, so the preview is checked against the Control Plane contract's own reading.
import { nextCronOccurrence, parseCronSchedule } from '@adea-ai/contracts'
import { expect, test } from 'bun:test'

import { nextOccurrences } from '@adea-ai/workspace-ui/agent-automations-model'

const SCHEDULES: readonly (readonly [string, string])[] = [
  ['0 15 * * 5', 'America/Puerto_Rico'],
  ['30 9 * * 1-5', 'Europe/London'],
  ['0 8-20/3 * * *', 'America/New_York'],
  ['15 2 * * *', 'America/Los_Angeles'],
  ['0 0 1,15 * 1', 'Asia/Kolkata'],
  ['45 23 31 * *', 'Australia/Lord_Howe'],
  ['*/20 1-3 * 3,10,11 0', 'Europe/Berlin'],
  ['0 9 29 2 *', 'Europe/Madrid'],
]
// Around both daylight-saving changes and a plain day.
const FROM = [
  '2026-03-07T12:00:00Z',
  '2026-03-28T00:00:00Z',
  '2026-10-24T22:00:00Z',
  '2026-12-19T09:00:00Z',
]

test('the preview names the times the host will run, across zones and clock changes', () => {
  for (const [cron, timeZone] of SCHEDULES) {
    const schedule = parseCronSchedule(cron)!
    for (const from of FROM) {
      const host: string[] = []
      let cursor = new Date(from)
      for (let index = 0; index < 6; index += 1) {
        const next = nextCronOccurrence(schedule, timeZone, cursor)
        if (!next) break
        host.push(next.toISOString())
        cursor = next
      }
      const preview = nextOccurrences({ cron, timeZone }, new Date(from), 6).map((at) =>
        at.toISOString()
      )
      expect({ cron, timeZone, from, times: preview }).toEqual({
        cron,
        timeZone,
        from,
        times: host,
      })
    }
  }
})
