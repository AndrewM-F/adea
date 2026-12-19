import { Effect } from 'effect'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { hostNative, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** What every validation lane supplies to the evidence summary writer. */
export type LaneSummaryInput = {
  command: string
  status: string
  startedAt: Date
  details?: Record<string, unknown>
  dir?: string
  stamp?: string
}

type LaneSummary = Omit<LaneSummaryInput, 'startedAt' | 'dir' | 'stamp'> & {
  lane: string
  startedAt: string
  finishedAt: string
  durationMs: number
}

/**
 * Retained summary for a named validation lane. Evidence requirements ask each
 * named command to end with a machine-readable summary under a git-ignored
 * artifacts directory; the lane prints the path on success and on failure so CI
 * and local runs leave the same breadcrumb. `dir` defaults to the Dev Runtime
 * namespace and can be pointed at another lane family (e.g. `artifacts/perf`).
 *
 * `stamp` additionally writes `${lane}-summary-<stamp>.json`: the live path is
 * overwritten by every run of the lane, so a long acceptance run's record is
 * preserved under its own stamp instead of being clobbered by the next short
 * verification (#1037 — a 2-minute canary overwrote a finished 27-hour
 * acceptance summary before it was archived).
 */
export const writeLaneSummaryEffect = (
  lane: string,
  {
    command,
    status,
    startedAt,
    details = {},
    dir = 'artifacts/dev-runtime',
    stamp,
  }: LaneSummaryInput
) =>
  Effect.gen(function* () {
    const target = path.join(root, dir)
    yield* hostNative(() => mkdir(target, { recursive: true }))
    const summaryPath = path.join(target, `${lane}-summary.json`)
    const summary: LaneSummary = {
      lane,
      command,
      status,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - startedAt.getTime()),
      details,
    }
    yield* hostNative(() => writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`))
    console.log(`${lane} lane ${status}; summary artifact: ${path.relative(root, summaryPath)}`)
    if (stamp) {
      const stampedPath = path.join(target, `${lane}-summary-${stamp}.json`)
      yield* hostNative(() => writeFile(stampedPath, `${JSON.stringify(summary, null, 2)}\n`))
      console.log(`${lane} lane stamped artifact: ${path.relative(root, stampedPath)}`)
    }
    return summaryPath
  })

/** Promise form of {@link writeLaneSummaryEffect}, for the lanes that are not on Effect. */
export function writeLaneSummary(lane: string, input: LaneSummaryInput): Promise<string> {
  return runHostEffect(writeLaneSummaryEffect(lane, input))
}

/**
 * Runs a lane whose value is its exit code. SIGINT and SIGTERM interrupt it and wait for its
 * finalizers (130 and 143); otherwise the process exits with the lane's own code.
 */
export async function runLaneMain<E>(
  program: Effect.Effect<number, E>,
  exit: (code: NonNullable<typeof process.exitCode>) => never = process.exit
): Promise<never> {
  let exitCode = 1
  const host = {
    exitCode: undefined as typeof process.exitCode,
    on: process.on.bind(process),
    off: process.off.bind(process),
  }
  await runHostMain(
    program.pipe(
      Effect.map((code) => {
        exitCode = code
      })
    ),
    host
  )
  return exit(host.exitCode ?? exitCode)
}
