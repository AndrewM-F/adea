import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import { octyProactiveIdempotencyKey, type AgentSummary } from '@adea-ai/types'
import { createEffect, onCleanup } from 'solid-js'

import { readBackgroundHold } from './background-admission'
import {
  builtInSpec,
  deliverable,
  deliveriesOfRun,
  missingBuiltIns,
  proactiveAdmission,
  SUGGESTION_ROUNDS,
  suggestionMayReturn,
  suggestionRef,
  type ProactiveDelivery,
} from './octy-proactive-model'
import type { AutomationsService, BackgroundWorkHold } from './platform'

/**
 * Octy's brief and check-ins, end to end on the desktop (adea#446): makes sure the agent host has
 * both built-in automations (proposed, off until the person turns them on in Automations), and
 * posts what their finished runs say in Octy's own conversation. Each post is keyed by its
 * occurrence, so a second machine or a retry converges on the same message. Posting is the
 * unattended part a person did not ask for right then, so it goes through `backgroundAdmission`:
 * while Octy's background work is paused, or its hold cannot be read, nothing is posted.
 */

const POLL_MS = 60_000
const RUNS_READ = 10
/** Runs this window has settled (posted, or held back for good), so a reload does not redo them. */
const SETTLED_KEY = 'adea.octy-proactive.v1'
const SETTLED_LIMIT = 200

function settledRuns(workspaceId: string): Set<string> {
  try {
    const all = JSON.parse(globalThis.localStorage?.getItem(SETTLED_KEY) ?? '{}') as Record<
      string,
      string[]
    >
    return new Set(Array.isArray(all[workspaceId]) ? all[workspaceId] : [])
  } catch {
    return new Set()
  }
}

function settle(workspaceId: string, runId: string) {
  try {
    const all = JSON.parse(globalThis.localStorage?.getItem(SETTLED_KEY) ?? '{}') as Record<
      string,
      string[]
    >
    const runs = [...(all[workspaceId] ?? []).filter((id) => id !== runId), runId]
    all[workspaceId] = runs.slice(-SETTLED_LIMIT)
    globalThis.localStorage?.setItem(SETTLED_KEY, JSON.stringify(all))
  } catch {
    // Without storage a reload reads the runs again; each post's key keeps it to one message.
  }
}

/** A post the conversation already has (the same occurrence, from here or another machine). */
const alreadyPosted = (error: unknown) => error instanceof ApiClientError && error.status === 409

/** A post the server will never take, whenever it is sent: its text or its key is not valid. */
const refusedForGood = (error: unknown) =>
  error instanceof ApiClientError && [400, 413, 422].includes(error.status)

export type OctyProactiveRunnerOptions = Readonly<{
  client: AgentHqApiClient
  automations: () => AutomationsService | undefined
  enabled: () => boolean
  workspaceId: () => string | undefined
  lead: () => AgentSummary | undefined
  /** The lead's own conversation, where the brief and check-ins land. */
  channelId: () => string | undefined
  /** The person's time zone, for the brief's schedule and its day. */
  timeZone?: () => string
  /** Reads the lead's background-work hold now; absent where the host keeps no holds. */
  backgroundHold?: () =>
    | ((workspaceId: string, lead: AgentSummary) => Promise<BackgroundWorkHold>)
    | undefined
  now?: () => number
  pollMs?: number
}>

export function createOctyProactiveRunner(options: OctyProactiveRunnerOptions) {
  const now = () => options.now?.() ?? Date.now()
  const timeZone = () =>
    options.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC'
  const ensured = new Set<string>()
  /** Runs settled in this window, beside the stored ones (which a missing storage cannot keep). */
  const settledHere = new Set<string>()
  const markSettled = (workspaceId: string, runId: string) => {
    settledHere.add(`${workspaceId}\u0000${runId}`)
    settle(workspaceId, runId)
  }
  let busy = false

  /** Proposes the built-ins the host does not have yet; the host keeps one of each. */
  async function ensure(service: AutomationsService, workspaceId: string) {
    if (ensured.has(workspaceId)) return
    const automations = await service.list(workspaceId)
    for (const kind of missingBuiltIns(automations))
      await service.save(workspaceId, builtInSpec(kind, timeZone()), undefined, { builtIn: kind })
    ensured.add(workspaceId)
  }

  /**
   * Posts one occurrence. A key that is taken answers with the message that has it, so a suggestion
   * the person took down a week ago or more is suggested again under the next key. Every computer
   * walks the same keys, so two of them never suggest the same thing twice.
   */
  async function post(workspaceId: string, channelId: string, delivery: ProactiveDelivery) {
    const rounds = delivery.ref.kind === 'suggestion' ? SUGGESTION_ROUNDS : 1
    for (let round = 1; round <= rounds; round += 1) {
      const ref = suggestionRef(delivery.ref, round)
      const { message } = await options.client.createMessage(workspaceId, channelId, {
        bodyText: delivery.text,
        idempotencyKey: octyProactiveIdempotencyKey(ref),
        mentions: [],
        proactive: ref,
      })
      if (!suggestionMayReturn(message, now())) return
    }
  }

  /** One pass (the caller checks `enabled`): each finished, recent, unsettled built-in run posts. */
  async function pass() {
    const workspaceId = options.workspaceId()
    const lead = options.lead()
    const channelId = options.channelId()
    const service = options.automations()
    if (busy || !workspaceId || !lead || !channelId || !service) return
    busy = true
    try {
      if (!(await service.available(workspaceId))) return
      await ensure(service, workspaceId)
      const settled = settledRuns(workspaceId)
      for (const automation of await service.list(workspaceId)) {
        const kind = automation.builtInKind
        if (!kind) continue
        // The host lists the newest first; the conversation reads oldest first.
        const runs = (await service.runs(workspaceId, automation.automationId))
          .slice(0, RUNS_READ)
          .toReversed()
        for (const run of runs) {
          if (
            settled.has(run.runId) ||
            settledHere.has(`${workspaceId}\u0000${run.runId}`) ||
            run.state === 'queued' ||
            run.state === 'running'
          )
            continue
          const deliveries = deliverable(run, now())
            ? deliveriesOfRun(automation, run, timeZone())
            : []
          if (deliveries.length > 0) {
            // Read for this decision, never cached: a pause that landed first holds the post.
            const read = options.backgroundHold?.()
            const hold = await readBackgroundHold(read && (() => read(workspaceId, lead)))
            const admission = proactiveAdmission(hold, kind)
            // Unknown: try again on the next pass. Paused: this run's news is dropped for good.
            if (!admission.admitted) {
              if (admission.reason === 'background_paused') markSettled(workspaceId, run.runId)
              continue
            }
            for (const delivery of deliveries) {
              try {
                await post(workspaceId, channelId, delivery)
              } catch (error) {
                // One the server never takes is let go, so it does not hold back the newer ones.
                if (!alreadyPosted(error) && !refusedForGood(error)) throw error
              }
            }
          }
          markSettled(workspaceId, run.runId)
        }
      }
    } catch {
      // The host or Adea is not there now: the next pass tries again from what is settled.
    } finally {
      busy = false
    }
  }

  createEffect(
    () => [options.enabled(), options.workspaceId(), options.channelId()] as const,
    ([enabled]) => {
      if (enabled) void pass()
    }
  )
  const timer = setInterval(() => {
    if (options.enabled()) void pass()
  }, options.pollMs ?? POLL_MS)
  onCleanup(() => clearInterval(timer))

  return { pass }
}
