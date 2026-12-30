import { sweepExternalAgentSharedFiles } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { runEffectRequestStep } from './effect/boundary'
import { RequestDatabase } from './effect/database'

/** Hourly: delete shared external-agent files whose 15-minute lifetime has ended. */
export async function runScheduledExternalAgentFileSweep(): Promise<number> {
  const removed = await runEffectRequestStep(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        return yield* database.use((db) => sweepExternalAgentSharedFiles(db, new Date()))
      })
    )
  )
  console.info(JSON.stringify({ event: 'external_agent_file_sweep', removed }))
  return removed
}
