// Named M12 security/adversarial lane for the Dev Runtime (#426): the M10
// shell-channel boundary, browser lane hardening, vault, and terminal input
// authority suites. Suites run serially with explicit per-test timeouts and
// the lane exits nonzero when any suite fails, after writing its retained
// summary artifact.
import { spawnSync } from 'node:child_process'
import { Effect } from 'effect'

import { runLaneMain, writeLaneSummaryEffect } from './dev-runtime-lane-report.ts'
import { hostSync } from '../tooling/host-effect.ts'

/** One suite's outcome, as the summary artifact records it. */
interface SuiteResult {
  suite: string
  exitCode: number
}

const command = 'bun run test:security:dev-runtime'

const suites: readonly string[] = [
  'apps/desktop/tests/dev-runtime-command-matrix.test.ts',
  'apps/desktop/tests/shell-channel.test.ts',
  'apps/desktop/tests/dev-runtime-browser.test.ts',
  'apps/desktop/tests/dev-runtime-vault.test.ts',
  'apps/desktop/tests/terminal-input-authority.test.ts',
]

/** Runs the suites in order, stops at the first failure, writes the summary; the value is the exit code. */
const securityLaneEffect = (startedAt: Date = new Date()) =>
  Effect.gen(function* () {
    const results: SuiteResult[] = []
    for (const suite of suites) {
      const run = yield* hostSync(() =>
        spawnSync('bun', ['test', '--timeout', '120000', suite], {
          stdio: 'inherit',
          env: process.env,
        })
      )
      results.push({ suite, exitCode: run.status ?? 1 })
      if (run.status !== 0) {
        console.error(`Dev Runtime security suite failed: ${suite}`)
        break
      }
    }

    const failed = results.find((result) => result.exitCode !== 0)
    yield* writeLaneSummaryEffect('security', {
      command,
      status: failed ? 'failed' : 'passed',
      startedAt,
      details: { suites: results },
    })
    return failed ? failed.exitCode : 0
  })

if (import.meta.main) await runLaneMain(securityLaneEffect())
