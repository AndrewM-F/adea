import { expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))
const { OLD_HOME_SWEEP_READS, oldHomeSweepWait } = await import('../src/server/old-home-sweep')

const read = (credential: string) =>
  new Request('https://adea.test/lead-turns?limit=1', {
    headers: { authorization: `Desktop ${credential}`, 'x-adea-desktop-session': 'session-1' },
  })

test('an old window left open for a day reads an eighth of what it asks for, one sweep at a time', async () => {
  const channels = 20
  let served = 0
  for (let minute = 0; minute < 24 * 60; minute += 1)
    for (let channel = 0; channel < channels; channel += 1)
      if ((await oldHomeSweepWait(read('day'), 'workspace-1', minute * 60_000)) === null)
        served += 1
  expect(served).toBe(24 * 6 * OLD_HOME_SWEEP_READS)
  expect(served).toBeLessThan((24 * 60 * channels) / 8)
})

test('says how long to wait, and starts again after it', async () => {
  for (let count = 0; count < OLD_HOME_SWEEP_READS; count += 1)
    expect(await oldHomeSweepWait(read('wait'), 'workspace-1', 0)).toBeNull()
  expect(await oldHomeSweepWait(read('wait'), 'workspace-1', 60_000)).toBe(540)
  expect(await oldHomeSweepWait(read('wait'), 'workspace-1', 600_000)).toBeNull()
})
