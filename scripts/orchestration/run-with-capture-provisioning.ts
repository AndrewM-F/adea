// Runs one command with the throwaway capture provisioning instance supplied, the way the canonical
// integration lane supplies it. Package scripts that run integration tests directly call this, so the
// migration-snapshot capture proofs and the clean-destination restore tests find
// MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL instead of failing on its absence.
//
//   node scripts/orchestration/run-with-capture-provisioning.ts -- <command> [args...]
//
// Only the capture variable is added. DATABASE_URL and DATABASE_MIGRATION_URL pass through unchanged, so
// the application and migration roles keep their separate boundaries. Without Docker the command runs
// without the variable: the tests that require it fail with their own message rather than skipping. The
// command's exit status is returned, and the instance is removed on success and on failure.
import { spawnSync } from 'node:child_process'

import { Effect } from 'effect'

import {
  captureProvisioningDatabaseUrlVariable,
  type CaptureProvisioningHandle,
  startCaptureProvisioning,
} from '../smoke/capture-provisioning.ts'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** How the command ended: its exit status, or the signal that ended it. */
interface CommandOutcome {
  status: number
  signal: NodeJS.Signals | null
}

const messageOf = (failure: unknown) =>
  ((failure instanceof HostOperationFailure ? failure.original : failure) as Error).message

/** Runs the command with the capture instance supplied, removing the instance whatever the outcome. */
const runWithCaptureProvisioningEffect = (rest: readonly string[]) =>
  Effect.gen(function* () {
    // Node keeps the `--` separator in argv and Bun removes it, so both forms are accepted.
    const command = rest[0] === '--' ? rest.slice(1) : rest
    if (command.length === 0) {
      console.error(
        'usage: node scripts/orchestration/run-with-capture-provisioning.ts -- <command> [args...]'
      )
      return { status: 2, signal: null } satisfies CommandOutcome
    }

    // The handle is registered before the instance answers, so a start that fails part way is still removed.
    let provisioning = null as CaptureProvisioningHandle | null
    let removalFailed = false
    const removeInstance = Effect.suspend(() => {
      const handle = provisioning
      if (!handle) return Effect.void
      return hostSync(() => handle.stop()).pipe(
        Effect.catch((failure) =>
          Effect.sync(() => {
            console.error(
              `removing the capture provisioning container failed: ${messageOf(failure)}`
            )
            removalFailed = true
          })
        )
      )
    })

    const outcome = yield* Effect.gen(function* () {
      provisioning = yield* hostSync(() =>
        startCaptureProvisioning((handle: CaptureProvisioningHandle | null) => {
          provisioning = handle
        })
      )
      const environment = { ...process.env }
      if (provisioning) {
        // A started instance that answered is what carries a URL; the one that did not is stopped instead.
        environment[captureProvisioningDatabaseUrlVariable] = provisioning.databaseUrl!
      } else {
        console.warn(
          `Docker is unavailable; ${captureProvisioningDatabaseUrlVariable} is not provisioned`
        )
      }
      const result = yield* hostSync(() =>
        spawnSync(command[0], command.slice(1), { env: environment, stdio: 'inherit' })
      )
      if (result.error) return yield* Effect.fail(new HostOperationFailure(result.error))
      return { status: result.status ?? 1, signal: result.signal } satisfies CommandOutcome
    }).pipe(
      Effect.catch((failure) =>
        Effect.sync((): CommandOutcome => {
          console.error(messageOf(failure))
          return { status: 1, signal: null }
        })
      ),
      Effect.ensuring(removeInstance)
    )
    return removalFailed ? { status: 1, signal: outcome.signal } : outcome
  })

// The runner stays synchronous: the command owns the terminal while it runs, as it did before.
const outcome: CommandOutcome = runHostSync(runWithCaptureProvisioningEffect(process.argv.slice(2)))
// A command that ended by a signal ends the runner by the same signal, after the instance is removed. A
// synchronous exit here would drop a signal the runner received during the wait, so the signal is re-raised.
if (outcome.signal) process.kill(process.pid, outcome.signal)
else process.exit(outcome.status)
