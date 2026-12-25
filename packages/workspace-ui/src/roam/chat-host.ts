// Which host a new conversation starts on. It is chosen once, for its first message, and never again:
// a conversation that began on the Pi host stays there, whatever changes later. Only the lead's
// one-to-one chats that the person pays for themselves start on Roam, and only with a usable key.
import type { RoamConversationOps } from '@adea-ai/types/roam/conversation'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamProvider, RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamModelChoice, RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'

import type { KeptHost } from '../composer-keep'
import type { NewConversationStart } from '../new-conversation'
import { roamFailure, spendBlocked } from './session-words'
import { askUsableRoamKey, hasUsableRoamKey } from './usable-key'

export type RoamChatOps = RoamConversationOps & RoamProviderOps & RoamSessionOps & RoamSpendOps
type Roam = RoamConnection<RoamChatOps>
type Started = Readonly<{ session: string; conversation: string }>

/** How Roam pays, for each way the person can pay themselves. Adea's own funding has none. */
const METHOD: Readonly<Record<string, string>> = {
  byo_api: 'api_key',
  external_subscription: 'oauth',
}

const providersNow = (roam: Roam, waitMs: number): Promise<readonly RoamProvider[]> =>
  new Promise((resolve) => {
    let stop: (() => void) | undefined
    const answer = (providers: readonly RoamProvider[]) => {
      clearTimeout(timer)
      resolve(providers)
      queueMicrotask(() => stop?.())
    }
    const timer = setTimeout(answer, waitMs, [])
    stop = roam.watch(
      'providers.watch',
      {},
      { onEvent: ({ providers }) => answer(providers), onEnd: () => answer([]) }
    )
  })

/** Its words are what the composer shows. */
class NotSent extends Error {
  readonly shown: string
  constructor(shown: string, cause?: unknown) {
    super('Not sent', { cause })
    this.shown = shown
  }
}

/** The model for the chat on Roam, or undefined when it belongs on the Pi host. */
async function modelOnRoam(
  roam: Roam,
  start: NewConversationStart,
  waitMs: number
): Promise<RoamModelChoice | undefined> {
  const { leadModel: wanted, submission } = start
  if (!wanted || start.groupAgentIds || start.projectId) return undefined
  // Files and mentions of the Pi host mean nothing to Roam.
  if (submission.artifactIds.length > 0 || submission.mentions.length > 0) return undefined
  const method = METHOD[wanted.fundingSource]
  const { payer } = start.requestedChoices
  if (!method || (payer && payer !== wanted.fundingSource)) return undefined
  if (!(await askUsableRoamKey(roam, wanted.provider, waitMs))) return undefined
  const signal = AbortSignal.timeout(waitMs)
  // Refused where the workspace pays or nothing is counted.
  const spend = await roam.call('spend.state', {}, { signal })
  // The chat must not go on past the limit on the other host. Nothing is sent, so nothing is kept.
  if (spend.state === 'reached') throw new NotSent(spendBlocked(spend) ?? '')
  const usable = (await providersNow(roam, waitMs)).filter(
    (each) => each.method === method && hasUsableRoamKey([each], wanted.provider)
  )
  const { providers } = await roam.call('sessions.models', {}, { signal })
  const provider = providers.find(
    ({ id, models }) =>
      usable.some((each) => each.provider === id) &&
      models.some((model) => model.id === wanted.providerModel)
  )
  return (
    provider && {
      provider: provider.id,
      model: wanted.providerModel,
      thinking: wanted.thinkingLevel ?? 'off',
    }
  )
}

/** Starts conversations on Roam where that is right. */
export function createChatHost(
  waitMs = 5_000,
  kept?: Readonly<{ get(): KeptHost | undefined; set(value: KeptHost | undefined): void }>
) {
  // The composer keeps one key per unchanged message. Its retry goes where the first try went, or a
  // message whose answer was lost could run, and be paid for, on both hosts. The composer's key is
  // there after a restart, so `kept` holds this beside it.
  let last: { key: string; started: Promise<Started | undefined> } | undefined

  const begin = async (roam: Roam, start: NewConversationStart) => {
    const model = await modelOnRoam(roam, start, waitMs)
    return model && (await roam.call('sessions.create', { model }))
  }

  return {
    /** Undefined when the conversation belongs on the Pi host. Rejects when Roam did not take the
     * message; it may have, so only the same message is tried again, there. */
    async start(
      workspaceId: string,
      roam: Roam,
      start: NewConversationStart
    ): Promise<Started | undefined> {
      const requestId = start.submission.idempotencyKey
      const key = `${workspaceId}\n${requestId}`
      // Nothing has been sent before the session is there, so any failure until then is a no.
      if (last?.key !== key) {
        const before = kept?.get()
        last = {
          key,
          started: before?.key === key ? Promise.resolve(before.started) : begin(roam, start),
        }
      }
      const mine = last
      const started = await mine.started.catch((error: unknown) => {
        if (!(error instanceof NotSent)) return void (mine.started = Promise.resolve(undefined))
        // At the limit nothing was chosen: the next try asks again.
        if (last === mine) last = undefined
        throw error
      })
      kept?.set({ key, started })
      if (!started) return undefined
      try {
        await roam.call('conversation.send', {
          ...started,
          parts: [start.submission.bodyText],
          whenBusy: 'followUp',
          requestId,
        })
        return started
      } catch (error) {
        if (error instanceof RoamError && error.reason === 'workspace_spend_unavailable') {
          // Refused before Roam saw it, because the workspace pays.
          mine.started = Promise.resolve(undefined)
          kept?.set({ key })
          void roam.call('sessions.archive', { session: started.session }).catch(() => {})
          return undefined
        }
        if (error instanceof RoamError && error.code === 'not_found') {
          // Deleted since, from the list: the next press starts another.
          if (last === mine) last = undefined
          kept?.set(undefined)
        }
        throw new NotSent(roamFailure(error, 'send it'), error)
      }
    },
  }
}

export type RoamChatHost = ReturnType<typeof createChatHost>
