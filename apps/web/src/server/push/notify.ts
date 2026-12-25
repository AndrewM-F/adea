import 'server-only'

import {
  forgetPushAddresses,
  leadTurnPushTargets,
  prunePush,
  recordPushNotice,
  takeHeldPushSummaries,
  type AgentHqDatabase,
  type LeadTurnPushFact,
  type PushDelivery,
  type PushNoticeInput,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { runAfterResponse } from '../background-task'
import { provideRequestDatabase } from '../database'
import { runEffectRequestStep } from '../effect/boundary'
import { requestDatabaseOpener } from '../effect/database'
import { runtimeEnvironment } from '../effect/runtime-config'
import { pushKeys, pushPlatformsOf, sendPush } from './send'

/**
 * Tells people about their work on the phones and browsers that asked (adea#431). A failure here
 * never reaches the request that caused it: the work itself is recorded elsewhere, and Octy shows it
 * whenever it is opened.
 */

/** Runs `task` with its own database client, which closes when it ends. */
const withDatabase = <Value>(task: (database: AgentHqDatabase) => Promise<Value>) =>
  runEffectRequestStep(
    provideRequestDatabase(
      Effect.gen(function* () {
        const openDatabase = yield* requestDatabaseOpener
        return yield* Effect.promise(() => task(openDatabase()))
      })
    )
  )

async function deliver(
  database: AgentHqDatabase,
  deliveries: readonly PushDelivery[]
): Promise<number> {
  const keys = pushKeys(runtimeEnvironment())
  const outcomes = await Promise.all(deliveries.map((push) => sendPush(keys, push)))
  await forgetPushAddresses(
    database,
    deliveries.filter((_, index) => outcomes[index] === 'gone')
  )
  return outcomes.filter((outcome) => outcome === 'sent').length
}

/** Records each fact once and sends it to the devices that asked. Returns how many pushes went. */
export async function notifyPeople(
  database: AgentHqDatabase,
  notices: readonly PushNoticeInput[]
): Promise<number> {
  const deliveries: PushDelivery[] = []
  for (const notice of notices) deliveries.push(...(await recordPushNotice(database, notice)))
  return deliver(database, deliveries)
}

/** Nothing is read or written for notifications while no push service has its keys. */
const configured = () => pushPlatformsOf(pushKeys(runtimeEnvironment())).length > 0

export function notifyAfterResponse(notices: readonly PushNoticeInput[]): void {
  if (!notices.length || !configured()) return
  runAfterResponse(() => withDatabase((database) => notifyPeople(database, notices)))
}

/**
 * Facts this isolate already handed on. A turn that waits for its person is read every few seconds,
 * and each read says the same; the store would refuse the repeat, but at the cost of a query.
 */
const recent = new Set<string>()
const RECENT_LIMIT = 500

/** What a turn's machine just reported, for the person who started the turn. */
export function notifyLeadTurn(
  workspaceId: string,
  intentId: string,
  facts: readonly LeadTurnPushFact[]
): void {
  if (!facts.length || !configured()) return
  const fresh = facts.filter(({ eventKey }) => !recent.has(eventKey))
  if (!fresh.length) return
  for (const { eventKey } of fresh) {
    if (recent.size >= RECENT_LIMIT) recent.clear()
    recent.add(eventKey)
  }
  runAfterResponse(async () => {
    try {
      await withDatabase(async (database) =>
        notifyPeople(database, await leadTurnPushTargets(database, workspaceId, intentId, fresh))
      )
    } catch (error) {
      // Not told yet: the next read of the turn tries again.
      for (const { eventKey } of fresh) recent.delete(eventKey)
      throw error
    }
  })
}

/** The hourly run: summaries that quiet hours or a burst held back, then old rows. Counts only. */
export async function runScheduledPush(): Promise<void> {
  if (!configured()) return
  try {
    const run = await withDatabase(async (database) => {
      const held = await takeHeldPushSummaries(database)
      const sent = await deliver(database, held)
      return { summaries: held.length, sent, ...(await prunePush(database)) }
    })
    console.info(JSON.stringify({ event: 'push_schedule', ...run }))
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'push_schedule_failure',
        message: error instanceof Error ? error.message : String(error),
      })
    )
    throw error
  }
}
