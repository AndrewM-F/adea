import {
  AuthenticatedRelayResultEnvelopeSchema,
  attestAuthenticatedRelayResult,
  decodeBase64Url,
  relaySigningKeyId,
  AuthorizedSenderKeyringSchema,
  keyringHead,
  verifyAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { createHash } from 'node:crypto'
import { Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

import { canonicalJson } from './control-plane-client'
import { isRecord } from './is-record'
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

/** Matches CP's refusal query digest against an independently authorized retained binding. */
export function publicationRefusalMatches(
  refusal: {
    code: 'PI_LEAD_PUBLICATION_REFUSED' | 'PI_CHILD_PUBLICATION_REFUSED'
    refusalId: string
  },
  subject: {
    workspaceId: string
    dispatchId: string
    preparationRef: string
    delegationId?: string
  }
) {
  const child = refusal.code === 'PI_CHILD_PUBLICATION_REFUSED'
  if (child !== (subject.delegationId !== undefined)) return false
  const query = {
    schemaVersion: 'pi-publication-refusal-query/v1',
    kind: child ? 'child' : 'lead',
    workspaceId: subject.workspaceId,
    principalId: 'svc_pi-relay',
    dispatchId: subject.dispatchId,
    preparationRef: subject.preparationRef,
    delegationId: subject.delegationId ?? null,
  }
  return (
    refusal.refusalId ===
    `sha256:${createHash('sha256').update(canonicalJson(query)).digest('hex')}`
  )
}

/** Bounded diagnostics from an already attested machine publication refusal. */
export function publicationRefusalFromAnswer(operation: string, answer: RelayLeadAnswer) {
  const code: 'PI_LEAD_PUBLICATION_REFUSED' | 'PI_CHILD_PUBLICATION_REFUSED' | undefined =
    operation === 'pi-durable.lead.publication.current'
      ? 'PI_LEAD_PUBLICATION_REFUSED'
      : operation === 'pi-durable.child.publication.current'
        ? 'PI_CHILD_PUBLICATION_REFUSED'
        : undefined
  if (!code || answer.status !== 409 || !isRecord(answer.body) || !isRecord(answer.body.error))
    return undefined
  const error = answer.body.error
  if (
    error.code !== code ||
    error.class !== 'conflict' ||
    error.retryable !== false ||
    !isRecord(error.details)
  )
    return undefined
  const details = error.details
  const diagnostics = details.diagnostics
  if (
    !isRecord(diagnostics) ||
    typeof diagnostics.refusalId !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(diagnostics.refusalId) ||
    typeof details.reasonCode !== 'string' ||
    !/^[A-Z][A-Z0-9_]{2,63}$/.test(details.reasonCode)
  )
    return undefined
  const refusedAt = diagnostics.refusedAt
  return {
    code,
    reasonCode: details.reasonCode,
    refusalId: diagnostics.refusalId,
    ...(typeof refusedAt === 'string' && Number.isFinite(Date.parse(refusedAt))
      ? { refusedAt }
      : {}),
  }
}

const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key))
const contextId = (value: unknown) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)

/** Reject extra plaintext rather than retaining arbitrary device-provided data as proof. */
function safeRefusalEvidence(operation: string, value: Record<string, unknown>) {
  if (!onlyKeys(value, ['status', 'body']) || !isRecord(value.body)) return false
  const body = value.body
  if (!onlyKeys(body, ['error', 'contractVersion', 'requestId', 'correlation', 'meta']))
    return false
  if (
    !isRecord(body.error) ||
    !onlyKeys(body.error, ['code', 'class', 'message', 'retryable', 'source', 'details'])
  )
    return false
  const expectedMessage =
    operation === 'pi-durable.lead.publication.current'
      ? 'Lead publication was refused for good'
      : 'Child publication was refused for good'
  if (body.error.message !== undefined && body.error.message !== expectedMessage) return false
  if (body.error.source !== undefined && body.error.source !== 'workflow') return false
  if (!isRecord(body.error.details) || !onlyKeys(body.error.details, ['reasonCode', 'diagnostics']))
    return false
  const diagnostics = body.error.details.diagnostics
  if (!isRecord(diagnostics) || !onlyKeys(diagnostics, ['refusalId', 'refusedAt'])) return false
  if (
    diagnostics.refusedAt !== undefined &&
    (typeof diagnostics.refusedAt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(diagnostics.refusedAt) ||
      !Number.isFinite(Date.parse(diagnostics.refusedAt)))
  )
    return false
  if (
    body.contractVersion !== undefined &&
    (!isRecord(body.contractVersion) ||
      !onlyKeys(body.contractVersion, ['major', 'minor']) ||
      !Number.isSafeInteger(body.contractVersion.major) ||
      !Number.isSafeInteger(body.contractVersion.minor))
  )
    return false
  if (body.requestId !== undefined && !contextId(body.requestId)) return false
  if (
    body.correlation !== undefined &&
    (!isRecord(body.correlation) ||
      !onlyKeys(body.correlation, ['traceId', 'causationCommandId', 'parentEventId']) ||
      !Object.values(body.correlation).every(contextId))
  )
    return false
  if (
    body.meta !== undefined &&
    (!isRecord(body.meta) ||
      !onlyKeys(body.meta, ['requestId', 'correlationId']) ||
      !Object.values(body.meta).every(contextId))
  )
    return false
  return (
    publicationRefusalFromAnswer(operation, { status: Number(value.status), body }) !== undefined
  )
}

/** An attested, final publication refusal, distinct from a retryable runtime outage. */
export class LeadPublicationRefusal extends Error {
  constructor(readonly refusal: NonNullable<ReturnType<typeof publicationRefusalFromAnswer>>) {
    super('PUBLICATION_WITHHELD')
    this.name = 'LeadPublicationRefusal'
  }
}

/**
 * Checks the answers a session relays from its machine, and returns each by the Control Plane
 * operation it answers, and the child it is about when it names one, with the one machine that
 * signed them all. The keyring must verify along its manager chain from the workspace's anchor; each
 * answer must be signed by the same paired machine of the workspace in that keyring, recent, and
 * match the plaintext the session presents. A session therefore cannot forge a state, a binding or an answer;
 * Adea never holds a key that opens a sealed payload. Undefined when anything fails.
 */
export function attestedLeadAnswersEffect(input: {
  answers: unknown
  keyring: unknown
  primary: RelayPrimaryDevice | null
  /** The workspace's paired machines, by relay device id. */
  deviceIds: ReadonlySet<string>
  /** The Control Plane workspace. */
  workspaceId: string
  now: Date
}): Effect.Effect<
  | Readonly<{
      deviceId: string
      answers: ReadonlyMap<string, RelayLeadAnswer>
      evidence: ReadonlyMap<
        string,
        Readonly<{ result: Record<string, unknown>; plaintext: string }>
      >
    }>
  | undefined
> {
  return Effect.gen(function* () {
    if (
      !input.primary ||
      !Array.isArray(input.answers) ||
      input.answers.length === 0 ||
      input.answers.length > MAX_ANSWERS
    )
      return undefined
    const keyring = yield* Effect.gen(function* () {
      // Adea's stored keyring, verified against the one before when it was published, is checked
      // from its own head, so a compacted manager chain still verifies.
      const parsed = AuthorizedSenderKeyringSchema.parse(input.keyring)
      const head = yield* settledStep(() => keyringHead(parsed))
      const keyId = yield* settledStep(() =>
        relaySigningKeyId('device', input.primary!.primarySigningPublicKey)
      )
      return yield* settledStep(() =>
        verifyAuthorizedSenderKeyring({
          keyring: parsed,
          head,
          workspaceId: input.workspaceId,
          pinned: {
            primaryDeviceId: input.primary!.primaryDeviceId,
            keyId,
            publicKey: input.primary!.primarySigningPublicKey,
          },
        })
      )
    }).pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
    if (!keyring) return undefined
    const answers = new Map<string, RelayLeadAnswer>()
    const evidence = new Map<
      string,
      Readonly<{ result: Record<string, unknown>; plaintext: string }>
    >()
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
      const encoded = candidate.plaintext
      const signedResult = candidate.result
      const signedDevice = candidate.result.targetDeviceId
      const plaintext = yield* Effect.gen(function* () {
        const decoded = decodeBase64Url(encoded)
        const header = yield* settledStep(() =>
          attestAuthenticatedRelayResult({
            envelope: signedResult,
            plaintext: decoded,
            deviceId: signedDevice,
            workspaceId: input.workspaceId,
            keyring,
            now: input.now,
          })
        )
        const age = input.now.getTime() - Date.parse(header.issuedAt)
        if (header.payloadType !== 'device_response' || !(age <= RELAY_LEAD_ANSWER_MAX_AGE_MS))
          return undefined
        return decoded
      }).pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
      if (!plaintext) return undefined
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
      const key = answerKey(candidate.operation, candidate.delegationId)
      answers.set(key, {
        status: answer.status,
        body: answer.body ?? null,
      })
      const publicationOperation =
        candidate.operation === 'pi-durable.lead.publication.current' ||
        candidate.operation === 'pi-durable.child.publication.current'
      if (!publicationOperation || safeRefusalEvidence(candidate.operation, answer))
        evidence.set(key, {
          result: AuthenticatedRelayResultEnvelopeSchema.parse(candidate.result),
          plaintext: candidate.plaintext,
        })
    }
    return deviceId === undefined ? undefined : { deviceId, answers, evidence }
  })
}

export function attestedLeadAnswers(...args: Parameters<typeof attestedLeadAnswersEffect>) {
  return runEffectPromise(attestedLeadAnswersEffect(...args))
}

/** A schema error's issues as `path:code` pairs, at most eight, without their values. */
function schemaIssues(error: unknown): string[] {
  const issues = isRecord(error) && Array.isArray(error.issues) ? error.issues : []
  return issues
    .slice(0, 8)
    .map((issue: unknown) =>
      isRecord(issue)
        ? `${Array.isArray(issue.path) ? issue.path.map(String).join('.').slice(0, 80) : ''}:${
            typeof issue.code === 'string' ? issue.code.slice(0, 40) : 'invalid'
          }`
        : 'invalid'
    )
}

/**
 * Fields the Pi host's relay adds to a lead answer for a turn that recorded them (control-plane
 * v10.18.2 `local-control-plane/src/pi-host/relay-lead.ts`: the turn's `conversationRef` and
 * `conversationProjectId`). No SDK lead schema has them and several are strict, so a relayed
 * prepare read RUNTIME_RESPONSE_INVALID with `data.conversationRef` unrecognized (Dec 20 omarchy
 * run). Adea already holds the turn's conversation; they are dropped before the SDK's check.
 */
/**
 * A status read also carries `memoryProposals`: the memory the lead proposed in the turn, sealed for
 * the person's session (control-plane !616). The SDK's status `data` is strict, so a signed-in turn
 * that proposed memory read RUNTIME_RESPONSE_INVALID at every status step (adea#440). Adea cannot
 * open it; the session files it for review on the memory routes. `jobTitles` are the titles of the
 * turn's jobs, sealed for the session in the same way (docs/specs/sealed-names.md).
 */
const RELAY_TURN_FIELDS = [
  'conversationRef',
  'conversationProjectId',
  'memoryProposals',
  'jobTitles',
] as const

/** A relayed answer without the relay's turn fields on its `data`; the same object without any. */
export function withoutRelayTurnFields(body: unknown): unknown {
  if (!isRecord(body) || !isRecord(body.data)) return body
  if (!RELAY_TURN_FIELDS.some((key) => key in (body.data as Record<string, unknown>))) return body
  const data: Record<string, unknown> = { ...body.data }
  for (const key of RELAY_TURN_FIELDS) delete data[key]
  return { ...body, data }
}

/**
 * The lead runtime's calls, answered from attested device answers instead of a network hop. A
 * call with no answer is unavailable; a refusal keeps only the agreed readiness vocabulary.
 */
export function relayedLeadCall(
  answers: ReadonlyMap<string, RelayLeadAnswer>,
  onPublicationRefusal?: (key: string) => void
): LeadSdkCall {
  return async (method, operation, parameters) => {
    const answer = answers.get(answerKey(operation, parameters.delegationId))
    if (!answer) throw new Error('RUNTIME_UNAVAILABLE')
    if (answer.status < 200 || answer.status > 299) {
      const publicationRefusal = publicationRefusalFromAnswer(operation, answer)
      if (publicationRefusal) {
        onPublicationRefusal?.(answerKey(operation, parameters.delegationId))
        throw new LeadPublicationRefusal(publicationRefusal)
      }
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
      return parseLeadSdkResponse(method, withoutRelayTurnFields(answer.body))
    } catch (error) {
      // Which parts of a device's answer missed the SDK's schema, by path and issue code only, never
      // a value (adea#454: a relayed prepare read RUNTIME_RESPONSE_INVALID with no trace of why).
      console.warn('lead relay: a device answer did not match the SDK schema', {
        operation,
        issues: schemaIssues(error),
      })
      throw new Error('RUNTIME_RESPONSE_INVALID', { cause: error })
    }
  }
}
