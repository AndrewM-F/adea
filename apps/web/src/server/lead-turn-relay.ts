import {
  attestAuthenticatedRelayResult,
  decodeBase64Url,
  relaySigningKeyId,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { isRecord } from './control-plane-client'
import type { LeadSdkCall } from './lead-turn-composition'
import { LeadRuntimeRefusal, leadRefusalReason } from './lead-runtime-refusal'
import { parseLeadSdkResponse } from './lead-turn-sdk-port'
import type { RelayPrimaryDevice } from './pi-device-relay-primary'

/** A relayed answer older than this is not taken as the device's current word. */
export const RELAY_LEAD_ANSWER_MAX_AGE_MS = 120_000
const MAX_ANSWERS = 16
const OPERATION = /^[a-z][a-z.-]{2,63}$/
const DELEGATION_ID = /^dlg_[0-9A-HJKMNP-TV-Z]{26}$/

/** Answers about one child are kept per child, so one step can carry several children's. */
function answerKey(operation: string, delegationId: unknown) {
  return typeof delegationId === 'string' ? `${operation}#${delegationId}` : operation
}

/** One device answer a session relays: the Control Plane operation it answered, signed and sealed. */
export type RelayLeadAnswer = Readonly<{ status: number; body: unknown }>

/**
 * Checks the answers a session relays from its machine, and returns each by the Control Plane
 * operation it answers, and the child it is about when it names one, with the one machine that
 * signed them all. The keyring must verify against the primary device Adea paired first; each
 * answer must be signed by the same paired machine of the workspace in that keyring, recent, and
 * match the plaintext the session presents. A session therefore cannot forge a state, a binding or an answer;
 * Adea never holds a key that opens a sealed payload. Undefined when anything fails.
 */
export async function attestedLeadAnswers(input: {
  answers: unknown
  keyring: unknown
  primary: RelayPrimaryDevice | null
  /** The workspace's paired machines, by relay device id. */
  deviceIds: ReadonlySet<string>
  /** The Control Plane workspace. */
  workspaceId: string
  now: Date
}): Promise<
  Readonly<{ deviceId: string; answers: ReadonlyMap<string, RelayLeadAnswer> }> | undefined
> {
  if (
    !input.primary ||
    !Array.isArray(input.answers) ||
    input.answers.length === 0 ||
    input.answers.length > MAX_ANSWERS
  )
    return undefined
  let keyring: AuthorizedSenderKeyring
  try {
    keyring = await verifyAuthorizedSenderKeyring({
      keyring: input.keyring,
      workspaceId: input.workspaceId,
      pinned: {
        primaryDeviceId: input.primary.primaryDeviceId,
        keyId: await relaySigningKeyId('device', input.primary.primarySigningPublicKey),
        publicKey: input.primary.primarySigningPublicKey,
      },
    })
  } catch {
    return undefined
  }
  const answers = new Map<string, RelayLeadAnswer>()
  let deviceId: string | undefined
  for (const candidate of input.answers) {
    if (
      !isRecord(candidate) ||
      typeof candidate.operation !== 'string' ||
      !OPERATION.test(candidate.operation) ||
      (candidate.delegationId !== undefined &&
        (typeof candidate.delegationId !== 'string' ||
          !DELEGATION_ID.test(candidate.delegationId))) ||
      answers.has(answerKey(candidate.operation, candidate.delegationId)) ||
      typeof candidate.plaintext !== 'string' ||
      !isRecord(candidate.result) ||
      typeof candidate.result.targetDeviceId !== 'string' ||
      !input.deviceIds.has(candidate.result.targetDeviceId) ||
      // One step is one machine's word: answers from two machines never mix.
      (deviceId !== undefined && candidate.result.targetDeviceId !== deviceId)
    )
      return undefined
    deviceId = candidate.result.targetDeviceId
    let plaintext: Uint8Array
    try {
      plaintext = decodeBase64Url(candidate.plaintext)
      const header = await attestAuthenticatedRelayResult({
        envelope: candidate.result,
        plaintext,
        deviceId: candidate.result.targetDeviceId,
        workspaceId: input.workspaceId,
        keyring,
        now: input.now,
      })
      const age = input.now.getTime() - Date.parse(header.issuedAt)
      if (header.payloadType !== 'device_response' || !(age <= RELAY_LEAD_ANSWER_MAX_AGE_MS))
        return undefined
    } catch {
      return undefined
    }
    let answer: unknown
    try {
      answer = JSON.parse(new TextDecoder().decode(plaintext))
    } catch {
      return undefined
    }
    if (
      !isRecord(answer) ||
      typeof answer.status !== 'number' ||
      !Number.isInteger(answer.status) ||
      answer.status < 100 ||
      answer.status > 599
    )
      return undefined
    answers.set(answerKey(candidate.operation, candidate.delegationId), {
      status: answer.status,
      body: answer.body ?? null,
    })
  }
  return deviceId === undefined ? undefined : { deviceId, answers }
}

/**
 * The lead runtime's calls, answered from attested device answers instead of a network hop. A
 * call with no answer is unavailable; a refusal keeps only the agreed readiness vocabulary.
 */
export function relayedLeadCall(answers: ReadonlyMap<string, RelayLeadAnswer>): LeadSdkCall {
  return async (method, operation, parameters) => {
    const answer = answers.get(answerKey(operation, parameters.delegationId))
    if (!answer) throw new Error('RUNTIME_UNAVAILABLE')
    if (answer.status < 200 || answer.status > 299) {
      const error = isRecord(answer.body) && isRecord(answer.body.error) ? answer.body.error : {}
      const reason = leadRefusalReason(
        {
          code: error.code,
          status: answer.status,
          retryable: error.retryable,
          errorClass: error.class,
          reasonCode: isRecord(error.details) ? error.details.reasonCode : undefined,
        },
        true
      )
      if (reason) throw new LeadRuntimeRefusal(reason)
      throw new Error('RUNTIME_UNAVAILABLE')
    }
    try {
      return parseLeadSdkResponse(method, answer.body)
    } catch {
      throw new Error('RUNTIME_RESPONSE_INVALID')
    }
  }
}
