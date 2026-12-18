// Check the real acceptance transform before a merge request reaches the fleet. No worker is
// generated or launched, and the source pin remains an explicit reviewed input.
import { Effect } from 'effect'
import { readFileSync } from 'node:fs'
import { acceptanceEntryFrom } from '../../apps/desktop/shell/scripts/acceptance-entry.ts'
import { hostSync, runHostMain } from '../tooling/host-effect.ts'

const worker = new URL('../../apps/desktop/shell/src/bun/index.ts', import.meta.url)

/** Reads the worker source and applies the exact transform; reports instead of throwing. */
export const checkAcceptanceWorkerEffect = Effect.gen(function* () {
  const source = yield* hostSync(() => readFileSync(worker, 'utf8'))
  yield* hostSync(() => acceptanceEntryFrom(source))
  console.log('Acceptance worker source and transform anchors match.')
}).pipe(
  Effect.catch((failure) =>
    Effect.sync(() => {
      console.error('Acceptance worker check failed:', (failure.original as Error).message)
      console.error(
        'Review the worker and exact transform in apps/desktop/shell/scripts/acceptance-entry.ts.'
      )
      process.exitCode = 1
    })
  )
)

await runHostMain(checkAcceptanceWorkerEffect)
