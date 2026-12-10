import { availableParallelism } from 'node:os'

/**
 * How many CPUs a test runner may use. In CI, ci-templates exports ADEA_CI_CPUS, the job's real
 * CPU quota: inside a runner slot nproc and os.availableParallelism() report the wider cpuset, so a
 * runner that starts one worker per reported CPU runs about twice the workers it has CPUs for and
 * times out under load. Elsewhere (locally, or before ADEA_CI_CPUS exists) it is the reported count.
 */
export function ciCpus(
  env: Readonly<Record<string, string | undefined>> = process.env,
  reported: () => number = availableParallelism
): number {
  const value = Number.parseInt(env.ADEA_CI_CPUS ?? '', 10)
  if (Number.isInteger(value) && value > 0 && String(value) === String(env.ADEA_CI_CPUS).trim()) {
    return value
  }
  return Math.max(1, reported())
}
