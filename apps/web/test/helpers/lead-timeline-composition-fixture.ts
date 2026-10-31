import { createHash } from 'node:crypto'
import { PublicContractFixtures, SuccessResponseEnvelopeSchema } from '@adea-ai/contracts'
import { leadTurnDependencies } from '../../src/server/lead-turn-composition'
import type { LeadSdkMethod, LeadSdkPort } from '../../src/server/lead-turn-sdk-port'

/** The machine's answers are mocked; Adea's composition is the real one. */
export async function timelineCompositionFixture(input: {
  workspaceId: string
  intentId: string
  originalActorRef: string
  text?: string
}) {
  // Distinct admitted intents need distinct canonical attempts and dispatch receipts.
  const hex = input.intentId.replaceAll('-', '')
  if (!/^[a-f0-9]{32}$/.test(hex)) throw new Error('Fixture intent invalid')
  const canonicalId = hex.slice(0, 26).toUpperCase()
  const text = input.text ?? 'Accepted answer\n'
  // The machine seals its answer; the fixture carries the text as the ciphertext's bytes.
  const sealed = {
    ckv: 1,
    nonce: 'n'.repeat(16),
    ciphertext: Buffer.from(text).toString('base64url'),
  }
  const expiry = new Date(Date.now() + 300_000).toISOString()
  const prepared = {
    ...input,
    executionId: `exe_${canonicalId}`,
    attemptId: `att_${canonicalId}`,
    selectionRef: `msel_${hex}`,
    selectionRevision: 1,
    preparationRef: `prep_${hex}`,
    expiresAt: expiry,
  }
  const binding = {
    schemaVersion: 'pi-lead-dispatch/v1',
    intentId: input.intentId,
    dispatchId: `dispatch_${hex}`,
    executionId: prepared.executionId,
    attemptId: prepared.attemptId,
    runtimeSessionId: `ses_${canonicalId}`,
  }
  let publication = {
    ...prepared,
    ...binding,
    schemaVersion: 'pi-lead-publication/v1',
    canonicalActorPrincipalId: input.originalActorRef,
    authorityRevision: 1,
    resultContentDigest: `sha256:${createHash('sha256')
      .update(
        JSON.stringify({ ciphertext: sealed.ciphertext, ckv: sealed.ckv, nonce: sealed.nonce })
      )
      .digest('hex')}`,
  }
  const originalPublication = { ...publication }
  const calls: { method: LeadSdkMethod; parameters: Record<string, unknown> }[] = []
  let denied = false
  let malformed: LeadSdkMethod | undefined
  let envelopeFault: 'request' | 'unknown' | 'missingData' | undefined
  let envelopeFaultMethod: LeadSdkMethod = 'dispatchPiDurableLead'
  const port: LeadSdkPort = {
    supported: true,
    preparationSchema: { parse: (value) => value },
    lookupResponseSchema: { parse: (value) => value },
  }
  const { contractVersion, requestId, correlation } = PublicContractFixtures.request
  const dependencies = leadTurnDependencies(
    input.workspaceId,
    async (method, _operation, parameters) => {
      calls.push({ method, parameters })
      if (method === 'getPiDurableLeadPublication' && denied) throw new Error('denied')
      const funding = { ...prepared, schemaVersion: 'model-funding-display/v1', state: 'ready' }
      const data =
        method === 'preparePiDurableLead'
          ? { ...prepared, schemaVersion: 'pi-lead-preparation/v1', funding, replayed: false }
          : method === 'getModelSelectionFunding'
            ? { funding }
            : method === 'getPiDurableLeadPublication'
              ? { publication }
              : method === 'lookupPiDurableLead'
                ? {
                    schemaVersion: 'pi-lead-lookup/v1',
                    workspaceId: input.workspaceId,
                    intentId: input.intentId,
                    receipt: null,
                  }
                : method === 'getPiDurableLeadStatus'
                  ? {
                      ...binding,
                      state: 'completed',
                      status: {
                        observedAt: new Date().toISOString(),
                        result: { output: { sealed } },
                      },
                    }
                  : method === 'getPiDurableLeadProgress'
                    ? {
                        ...binding,
                        events: [],
                        nextSequence: Number(parameters.afterSequence),
                      }
                    : {
                        ...binding,
                        state: method === 'cancelPiDurableLead' ? 'cancelling' : 'running',
                        replayed: false,
                      }
      const response: Record<string, unknown> = {
        contractVersion,
        requestId,
        correlation,
        data: method === malformed ? { ...data, schemaVersion: 'wrong' } : data,
      }
      if (method === envelopeFaultMethod && envelopeFault === 'request')
        response.requestId = 'invalid-request'
      if (method === envelopeFaultMethod && envelopeFault === 'unknown')
        response.callerAuthority = 'untrusted'
      if (method === envelopeFaultMethod && envelopeFault === 'missingData') delete response.data
      // The installed base envelope grammar, as the SDK parses a relayed answer.
      return SuccessResponseEnvelopeSchema.strict().parse(response)
    },
    port
  )
  return {
    dependencies,
    prepared,
    binding,
    calls,
    text,
    resetPublication: () => {
      publication = { ...originalPublication }
    },
    denyPublication: (value: boolean) => {
      denied = value
    },
    changePublication: (value: Partial<typeof publication>) => {
      publication = { ...publication, ...value }
    },
    envelopeFailure: (
      value?: 'request' | 'unknown' | 'missingData',
      method: LeadSdkMethod = 'dispatchPiDurableLead'
    ) => {
      envelopeFault = value
      envelopeFaultMethod = method
    },
    malformedResponse: (method?: LeadSdkMethod) => {
      malformed = method
    },
  }
}
