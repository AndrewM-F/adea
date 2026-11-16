import { expect, test } from 'bun:test'
import { cpuBoundMs, startCpuBound } from './support/cpu-time'

const burn = (ms: number) => {
  const before = process.cpuUsage()
  let spin = 0
  for (;;) {
    for (let index = 0; index < 10_000; index += 1) spin += index % 7
    const used = process.cpuUsage(before)
    if ((used.user + used.system) / 1000 >= ms) return spin
  }
}

test('work the code does is counted: a slower call still reads slower', () => {
  // A regression that burns 40 ms of CPU reads at least about that, so a 20 ms bound fails.
  expect(cpuBoundMs(() => burn(40))).toBeGreaterThanOrEqual(35)
})

test('time the process spends off the CPU is not counted', () => {
  // The process is parked for 60 ms, as it is when a loaded runner gives the CPU to another job.
  // Wall time reads 60 ms; the work reading stays near zero.
  const started = performance.now()
  const waited = cpuBoundMs(() => Bun.sleepSync(60))
  expect(performance.now() - started).toBeGreaterThanOrEqual(55)
  expect(waited).toBeLessThan(20)
})

test('a reading is never above the wall-clock reading it replaces', () => {
  const started = performance.now()
  const stop = startCpuBound()
  burn(15)
  const work = stop()
  expect(work).toBeLessThanOrEqual(performance.now() - started)
})
