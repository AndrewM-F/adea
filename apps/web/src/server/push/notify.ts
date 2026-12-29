import 'server-only'

import {
  forgetPushAddresses,
  holdPushes,
  leadTurnPushTargets,
  prunePush,
  pushGlanceTargets,
  recordPushNotice,
  takeHeldPushSummaries,
  type AgentHqDatabase,
  type LeadTurnPushFact,
  type PushAddress,
  type PushDelivery,
  type PushNoticeInput,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { runAfterResponse } from '../background-task'
import { provideRequestDatabase } from '../database'
import { runEffectRequestStep } from '../effect/boundary'
import { requestDatabaseOpener } from '../effect/database'
import { runtimeEnvironment } from '../effect/runtime-config'
import {
  pushKeys,
  pushPlatformsOf,
  sendGlance,
  sendPush,
  type PushKeys,
  type PushOutcome,
} from './send'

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

/** Sends notices; the ones a busy service did not take are kept for later. */
const deliver = async (database: AgentHqDatabase, deliveries: readonly PushDelivery[]) =>
  holdPushes(database, await sendAll(database, deliveries, sendPush))

/** Sends to each address, forgets the dead ones and returns what a busy service did not take. */
async function sendAll<Push extends PushAddress>(
  database: AgentHqDatabase,
  deliveries: readonly Push[],
  send: (keys: PushKeys, push: Push) => Promise<PushOutcome>
): Promise<readonly Push[]> {
  const keys = pushKeys(runtimeEnvironment())
  const outcomes = await Promise.all(deliveries.map((push) => send(keys, push)))
  await forgetPushAddresses(
    database,
    deliveries.filter((_, index) => outcomes[index] === 'gone')
  )
  return deliveries.filter((_, index) => outcomes[index] === 'busy')
}

/** Records each fact once and sends it to the devices that asked; `recorded` hears how many. */
async function notifyPeople(
  database: AgentHqDatabase,
  notices: readonly PushNoticeInput[],
  recorded?: (devices: number) => void
): Promise<void> {
  const deliveries: PushDelivery[] = []
  for (const notice of notices) deliveries.push(...(await recordPushNotice(database, notice)))
  recorded?.(deliveries.length)
  await deliver(database, deliveries)
  await refreshGlances(
    database,
    notices.map(({ userId }) => userId)
  )
}

/** Has the phones that count these people's work on screen ask for it again (adea#498). */
async function refreshGlances(database: AgentHqDatabase, userIds: readonly string[]) {
  if (!reachesPhones()) return
  const phones = await pushGlanceTargets(database, userIds)
  if (phones.length) await sendAll(database, phones, sendGlance)
}

/** The services with keys. Nothing is read or written for notifications while there are none. */
const services = () => pushPlatformsOf(pushKeys(runtimeEnvironment()))
const configured = () => services().length > 0
const reachesPhones = () => services().some((platform) => platform !== 'web')

/** A person's work started: no notice, but the count on their phones changed. */
export function refreshGlancesAfterResponse(userId: string): void {
  if (!reachesPhones()) return
  runAfterResponse(() => withDatabase((database) => refreshGlances(database, [userId])))
}

export function notifyAfterResponse(notices: readonly PushNoticeInput[]): void {
  if (!notices.length || !configured()) return
  runAfterResponse(() => withDatabase((database) => notifyPeople(database, notices)))
}

/**
 * As `notifyAfterResponse`, for a caller that asks again until it is recorded: resolves then, with
 * how many devices it goes to. The sending outlives the request, also one that is cut off.
 */
export function notifyOnceRecorded(notices: readonly PushNoticeInput[]): Promise<number> {
  const recorded = Promise.withResolvers<number>()
  runAfterResponse(() =>
    withDatabase((database) => notifyPeople(database, notices, recorded.resolve)).catch(
      recorded.reject
    )
  )
  return recorded.promise
}

/**
 * Facts this isolate already handed on. A turn that waits for its person is read every few seconds,
 * and each read says the same; the store would refuse the repeat, but at the cost of a query.
 */
const recent = new Set<string>()
const RECENT_LIMIT = 500
const nameOf = ({ eventKey, again }: LeadTurnPushFact) => again ?? eventKey

/** What a turn's machine just reported, for the person who started the turn. */
export function notifyLeadTurn(
  workspaceId: string,
  intentId: string,
  facts: readonly LeadTurnPushFact[]
): void {
  if (!facts.length || !configured()) return
  const fresh = facts.filter((fact) => !recent.has(nameOf(fact)))
  if (!fresh.length) return
  for (const fact of fresh) {
    if (recent.size >= RECENT_LIMIT) recent.clear()
    recent.add(nameOf(fact))
  }
  runAfterResponse(async () => {
    try {
      await withDatabase(async (database) =>
        notifyPeople(database, await leadTurnPushTargets(database, workspaceId, intentId, fresh))
      )
    } catch (error) {
      // Not told yet: the next read of the turn tries again.
      for (const fact of fresh) recent.delete(nameOf(fact))
      throw error
    }
  })
}

/** The hourly run: summaries that quiet hours, a burst or a busy service held back, then old rows. Counts only. */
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
