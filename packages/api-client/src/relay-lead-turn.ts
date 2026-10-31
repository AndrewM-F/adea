import type { ApiLeadTurnResponse, ApiLeadTurnStatus } from './lead-turns.js'
import type { ApiModelFundingBinding, ApiModelFundingResponse } from './model-connections.js'
import {
  RelayLeadError,
  type createRelayLeadClient,
  type RelayLeadAnswer,
  type RelayLeadIntent,
} from './relay-lead.js'

type LeadClient = ReturnType<typeof createRelayLeadClient>

/** Runs sealed calls in order, stopping at a refusal, and keeps every signed answer. */
async function answered(calls: readonly (() => Promise<{ answer: RelayLeadAnswer }>)[]) {
  const answers: RelayLeadAnswer[] = []
  for (const call of calls) {
    try {
      answers.push((await call()).answer)
    } catch (error) {
      if (!(error instanceof RelayLeadError) || !error.answer) throw error
      answers.push(error.answer)
      break
    }
  }
  return answers
}

/**
 * A lead turn driven from this session on the machine, and recorded on Adea. The session hands the
 * machine its own intent, makes each sealed call, and relays the machine's signed answers to Adea,
 * which attests them before it records a state or publishes an answer. Refusals are relayed too,
 * so Adea shows the machine's own reason. Each step returns Adea's record of the turn.
 */
export function createRelayLeadTurn(options: {
  /** Adea's JSON API for the signed-in member. */
  request: <T>(path: string, init: RequestInit) => Promise<T>
  /** The Adea workspace. */
  workspaceId: string
  lead: LeadClient
  now?: () => Date
}) {
  const now = options.now ?? (() => new Date())
  const turn = (intentId: string) =>
    `/v1/workspaces/${encodeURIComponent(options.workspaceId)}/lead-turns/${encodeURIComponent(intentId)}`

  function record<T = ApiLeadTurnResponse>(
    intentId: string,
    step: string,
    answers: readonly RelayLeadAnswer[],
    extra: Record<string, unknown> = {}
  ) {
    return options.request<T>(`${turn(intentId)}/relay/${step}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, answers }),
    })
  }

  return {
    /** Hands the machine the member's admitted intent, then prepares the turn on it. */
    async prepare(intentId: string): Promise<ApiLeadTurnResponse> {
      const { intent, admittedAt } = await options.request<{
        intent: RelayLeadIntent
        admittedAt: string
      }>(`${turn(intentId)}/relay-intent`, { method: 'GET' })
      await options.lead.deliverIntent(intent)
      return record(
        intentId,
        'prepare',
        await answered([() => options.lead.prepare(intentId, admittedAt)])
      )
    },

    /** The payer the machine discloses for this exact execution, for the person to confirm. */
    async funding(intentId: string, binding: ApiModelFundingBinding) {
      return record<ApiModelFundingResponse>(
        intentId,
        'funding',
        await answered([() => options.lead.funding(binding)]),
        { binding }
      )
    },

    /** Confirms the prepared funding on the machine and starts the turn. */
    async start(intentId: string, prepared: ApiLeadTurnStatus): Promise<ApiLeadTurnResponse> {
      if (
        !prepared.executionId ||
        !prepared.attemptId ||
        !prepared.selectionRef ||
        !prepared.selectionRevision ||
        !prepared.preparationRef
      )
        throw new RelayLeadError('RELAY_LEAD_NOT_PREPARED', 0)
      const { admittedAt } = await options.request<{ admittedAt: string }>(
        `${turn(intentId)}/relay-intent`,
        { method: 'GET' }
      )
      const preparationRef = prepared.preparationRef
      return record(
        intentId,
        'dispatch',
        await answered([
          () =>
            options.lead.funding({
              executionId: prepared.executionId!,
              attemptId: prepared.attemptId!,
              selectionRef: prepared.selectionRef!,
              selectionRevision: prepared.selectionRevision!,
            }),
          () => options.lead.dispatch(intentId, preparationRef, admittedAt),
        ])
      )
    },

    /** Reads the turn's state on the machine; a completed answer is relayed for publication. */
    async status(intentId: string, current: ApiLeadTurnStatus): Promise<ApiLeadTurnResponse> {
      if (!current.dispatchId) {
        if (current.state !== 'dispatch_pending') return { leadTurn: current }
        return record(intentId, 'status', await answered([() => options.lead.lookup(intentId)]))
      }
      const dispatchId = current.dispatchId
      let completed = false
      const answers = await answered([
        async () => {
          const reply = await options.lead.status(dispatchId)
          completed = reply.data.state === 'completed'
          return reply
        },
      ])
      if (completed && current.preparationRef && !current.publishedMessageId) {
        const preparationRef = current.preparationRef
        answers.push(
          ...(await answered([() => options.lead.leadPublication(dispatchId, preparationRef)]))
        )
      }
      return record(intentId, 'status', answers)
    },

    /** Cancels the turn on the machine. A retry repeats the first request's instant. */
    async cancel(intentId: string, current: ApiLeadTurnStatus): Promise<ApiLeadTurnResponse> {
      if (!current.dispatchId) throw new RelayLeadError('RELAY_LEAD_NOT_DISPATCHED', 0)
      const dispatchId = current.dispatchId
      const issuedAt = current.cancelRequestedAt ?? now().toISOString()
      return record(
        intentId,
        'cancel',
        await answered([() => options.lead.cancel(dispatchId, issuedAt)])
      )
    },
  }
}
