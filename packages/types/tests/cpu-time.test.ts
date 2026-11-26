import { expect, test } from 'bun:test'
import { cpuBoundMs, startCpuBound } from './support/cpu-time'

/**
 * Spins until this thread has used `ms` of CPU. The thread's own CPU time, not the process's: the
 * process's also counts the runtime's helper threads (JIT compilation, a parallel collector), which
 * on a loaded runner could reach `ms` while this thread had run only part of it, so the wall
 * reading (and with it the work reading, which never exceeds wall) came out short of `ms` and the
 * first test flaked. A thread cannot use more CPU than the wall time that passes, and the process
 * uses at least what this thread does, so after the burn both readings are at least `ms`.
 */
const threadCpuMs = (): number => {
  const thread = (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage
  const usage = thread ? thread.call(process) : process.cpuUsage()
  return (usage.user + usage.system) / 1000
}
const burn = (ms: number) => {
  const before = threadCpuMs()
  const started = performance.now()
  let spin = 0
  for (;;) {
    for (let index = 0; index < 10_000; index += 1) spin += index % 7
    // The wall check only matters where thread CPU time is unavailable.
    if (threadCpuMs() - before >= ms && performance.now() - started >= ms) return spin
  }
}

test('work the code does is counted: a slower call still reads slower', () => {
  // A regression that burns 40 ms of CPU reads at least that, so a 20 ms bound fails. The smallest
  // of three readings is taken, so a single reading cannot pass on its own by luck either.
  const readings = [0, 1, 2].map(() => cpuBoundMs(() => burn(40)))
  expect(Math.min(...readings)).toBeGreaterThanOrEqual(39)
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
