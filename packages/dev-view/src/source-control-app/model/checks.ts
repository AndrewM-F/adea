/*
 * Check run facts for the Checks tab: which runs have a log the provider can
 * serve, and the span of one commit's run for its subtitle. Pure; `now` is
 * injected for tests.
 */
import type { GitHubCheck } from '@adea-ai/types/dev-runtime'

import { duration, relativeTime } from './format'
import type { ScmProvider } from './types'

/** A GitHub Actions job's page: the only GitHub check whose log is served. */
const ACTIONS_JOB = /\/actions\/runs\/(\d+)\/job\/\d+(?:[/?#]|$)/

/** Whether the provider can serve this run's log. GitLab serves every
 *  finished job's trace; GitHub only finished Actions jobs, so a check from
 *  another app offers no log rather than a link that fails. */
export function hasCheckLog(check: GitHubCheck, provider: ScmProvider): boolean {
  if (check.status !== 'completed') return false
  if (provider === 'gitlab') return true
  return check.detailsUrl !== undefined && ACTIONS_JOB.test(check.detailsUrl)
}

/** The conclusions the provider's own rollup counts as failing. */
export const failed = (check: GitHubCheck) =>
  check.status === 'completed' &&
  (check.conclusion === 'failure' ||
    check.conclusion === 'timed_out' ||
    check.conclusion === 'cancelled' ||
    check.conclusion === 'action_required' ||
    check.conclusion === 'stale')

/** The checks to send for "Re-run failed jobs": the provider re-runs every failed job of the run
 *  the check belongs to. GitHub: one per failed Actions run, and none of another app's checks,
 *  which GitHub cannot re-run. GitLab: any failed job, since all are in the one head pipeline. */
export function rerunTargets(
  checks: readonly GitHubCheck[],
  provider: ScmProvider
): readonly GitHubCheck[] {
  const failing = checks.filter(failed)
  if (provider === 'gitlab') return failing.slice(0, 1)
  const runs = new Set<string>()
  return failing.filter((check) => {
    const run = check.detailsUrl?.match(ACTIONS_JOB)?.[1]
    if (run === undefined || runs.has(run)) return false
    runs.add(run)
    return true
  })
}

/** "started 34 minutes ago · 6 min 12 s", or "started 4 minutes ago ·
 *  still running": from the earliest start across the commit's runs to the
 *  latest finish. Empty when no run reports a start. */
export function runTiming(checks: readonly GitHubCheck[], now: number): string {
  let first: string | undefined
  let firstTime = 0
  let running = false
  for (const check of checks) {
    if (check.status !== 'completed') running = true
    if (!check.startedAt) continue
    const time = Date.parse(check.startedAt)
    if (first === undefined || time < firstTime) {
      first = check.startedAt
      firstTime = time
    }
  }
  if (first === undefined) return ''
  const started = relativeTime(first, now)
  if (running) return `started ${started} · still running`

  let last: string | undefined
  let lastTime = 0
  for (const check of checks) {
    if (!check.completedAt) continue
    const time = Date.parse(check.completedAt)
    if (last === undefined || time > lastTime) {
      last = check.completedAt
      lastTime = time
    }
  }
  const span = duration(first, last)
  return span ? `started ${started} · ${span}` : `started ${started}`
}
