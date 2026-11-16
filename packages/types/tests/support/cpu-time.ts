/**
 * Timing for performance bounds on synchronous code.
 *
 * A bound like "this encodes in under 20 ms" is about the work the code does. Wall time also counts
 * every moment a loaded runner leaves the process waiting for a CPU, so the same code read 24 ms on
 * a busy two-CPU test slot (adea pipeline 3073366676) and failed a bound it meets.
 *
 * The reading here is the smaller of wall time and the CPU time this process used. Waiting for a CPU
 * adds to wall time only, so it no longer fails a bound; work the code really does adds to both, so
 * a slower algorithm still fails. CPU time counts every thread (a parallel collector can make it
 * exceed wall time), which is why the wall reading stays as a cap: no reading is ever higher than
 * the wall-clock one it replaces, so no bound gets stricter.
 *
 * Only for synchronous work. Time spent waiting on a file, a socket or a timer uses no CPU, so a
 * bound on such a wait has to stay on the wall clock.
 */

/** Starts a reading; the returned function gives the milliseconds of work since then. */
export function startCpuBound(): () => number {
  const before = process.cpuUsage()
  const started = performance.now()
  return () => {
    const wall = performance.now() - started
    const used = process.cpuUsage(before)
    return Math.min(wall, (used.user + used.system) / 1000)
  }
}

/** The milliseconds of work one synchronous call cost. */
export function cpuBoundMs(run: () => unknown): number {
  const stop = startCpuBound()
  run()
  return stop()
}
