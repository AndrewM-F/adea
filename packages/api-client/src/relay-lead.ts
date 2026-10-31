import type { createRelayDeviceCall } from './relay-device-fetch.js'

/** The lead intent a session hands its machine: the turn's product evidence, its prompt sealed. */
export type RelayLeadIntent = Readonly<{
  schemaVersion: 'pi-lead-intent/v1'
  intentId: string
  /** The Control Plane workspace the machine serves. */
  workspaceId: string
  projectId: null
  messageRef: string
  authorityRevision: number
  principalRef: string
  canonicalActorPrincipalId: string
  scopeRef: string
  expiresAt: string
  /** Sealed under the workspace content key for the prompt's message; only the machine opens it. */
  sealedPrompt: Readonly<{ ckv: number; nonce: string; ciphertext: string }>
  profileId: string
  profileVersion: string
  profileRevision: number
  requestedModelSelections?: unknown
}>

/** One relayed answer as Adea records it: the operation it answers, any child, and its attestation. */
export type RelayLeadAnswer = Readonly<{
  operation: string
  delegationId?: string
  result: unknown
  plaintext: string
}>

/** A machine's answer to one lead call: its data, and the attested answer for Adea. */
export type RelayLeadResult = Readonly<{ data: Record<string, unknown>; answer: RelayLeadAnswer }>

/** A refusal from the machine, by its code only. */
export class RelayLeadError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    /** The machine's signed refusal, which Adea records like any other answer. */
    readonly answer?: RelayLeadAnswer
  ) {
    super(code)
    this.name = 'RelayLeadError'
  }
}

/** Every relay command runs on the machine as this in-process principal. */
const RELAY_PRINCIPAL_ID = 'svc_pi-relay'
const CONTRACT_VERSION = Object.freeze({ major: 3, minor: 0 })
/** The child-target read that names a child's remote owner, as Adea reads it. */
const CHILD_TARGET_CONTRACT_VERSION = Object.freeze({ major: 3, minor: 3 })
const LEAD = '/v3/pi-durable/lead-dispatches'
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/

function opaqueId(prefix: string, now: number) {
  let time = Math.max(0, Math.floor(now))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  let randomPart = ''
  for (const byte of crypto.getRandomValues(new Uint8Array(16))) randomPart += CROCKFORD[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}

/** The same canonical form the Control Plane digests a command payload with. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

async function sha256Hex(value: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  )
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The machine and workspace a session's Control Plane envelopes go to. */
export type RelayControlOptions = Readonly<{
  /** A device call from `createRelayDeviceCall`, bound to the machine that serves the workspace. */
  call: ReturnType<typeof createRelayDeviceCall>
  /** The Control Plane workspace the machine serves. */
  workspaceId: string
  now?: () => number
}>

/**
 * Control Plane read and command envelopes, run on the machine as the relay principal and sealed
 * by the device call. Each answer must echo its request id and trace, and keeps its attestation.
 */
export function relayControlCalls(options: RelayControlOptions) {
  const now = options.now ?? Date.now
  const traceId = opaqueId('trc', now())

  async function post(path: string, operation: string, body: unknown, requestId?: string) {
    const reply = await options.call({ method: 'POST', path, body })
    // An answer about one child names it, so Adea can hold several children's answers at once.
    const subject = isRecord(body) ? (body.parameters ?? body.payload) : undefined
    const delegationId = isRecord(subject) ? subject.delegationId : undefined
    const answer = {
      operation,
      ...(typeof delegationId === 'string' ? { delegationId } : {}),
      ...reply.attestation,
    }
    if (reply.status < 200 || reply.status > 299) {
      const candidate = isRecord(reply.body)
        ? isRecord(reply.body.error)
          ? reply.body.error.code
          : reply.body.code
        : undefined
      throw new RelayLeadError(
        typeof candidate === 'string' && CODE.test(candidate) ? candidate : 'RELAY_LEAD_REFUSED',
        reply.status,
        answer
      )
    }
    // The answer must be for this request: the machine echoes its request id and trace.
    if (
      !isRecord(reply.body) ||
      (requestId !== undefined &&
        (reply.body.requestId !== requestId ||
          !isRecord(reply.body.correlation) ||
          reply.body.correlation.traceId !== traceId ||
          !isRecord(reply.body.data)))
    )
      throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', reply.status)
    return {
      data: (requestId === undefined ? reply.body : reply.body.data) as Record<string, unknown>,
      answer,
    }
  }

  function read(
    path: string,
    operation: string,
    parameters: Record<string, unknown>,
    contractVersion: Readonly<{ major: number; minor: number }> = CONTRACT_VERSION
  ) {
    const at = now()
    const requestId = opaqueId('req', at)
    return post(
      path,
      operation,
      {
        caller: { servicePrincipalId: RELAY_PRINCIPAL_ID },
        contractVersion,
        correlation: { traceId },
        operation,
        parameters,
        requestId,
        requestedAt: new Date(at).toISOString(),
        workspaceId: options.workspaceId,
      },
      requestId
    )
  }

  async function command(
    path: string,
    operation: string,
    payload: Record<string, unknown>,
    idempotencyKey: string,
    issuedAt?: string
  ) {
    const at = now()
    const requestId = opaqueId('req', at)
    return post(
      path,
      operation,
      {
        caller: { servicePrincipalId: RELAY_PRINCIPAL_ID },
        commandId: opaqueId('cmd', at),
        contractVersion: CONTRACT_VERSION,
        correlation: { traceId },
        idempotencyKey,
        // A retry repeats the first attempt's instant, so the machine sees the same command.
        issuedAt: issuedAt ?? new Date(at).toISOString(),
        operation,
        payload,
        payloadHash: await sha256Hex(canonicalJson(payload)),
        requestId,
        workspaceId: options.workspaceId,
      },
      requestId
    )
  }

  return { post, read, command }
}

/**
 * The lead surface of one machine, driven from a signed-in session over the device relay. The
 * session first hands the machine the turn's intent, its prompt sealed, inside a sealed command; the
 * machine keeps it and admits the turn for the sending principal. Every later call is a Control
 * Plane envelope sealed the same way, so Adea carries the turn without reading or forging it.
 */
export function createRelayLeadClient(options: RelayControlOptions) {
  const { post, read, command } = relayControlCalls(options)
  return {
    /** Hands the machine this turn's intent. Repeating the same intent is accepted. */
    async deliverIntent(intent: RelayLeadIntent): Promise<void> {
      if (intent.workspaceId !== options.workspaceId)
        throw new RelayLeadError('RELAY_INTENT_INVALID', 0)
      const { data } = await post('/v1/relay/lead-intents', 'relay.lead-intent', { intent })
      if (data.intentId !== intent.intentId)
        throw new RelayLeadError('RELAY_LEAD_RESPONSE_INVALID', 0)
    },
    prepare: (intentId: string, issuedAt?: string) =>
      command(
        `${LEAD}/prepare`,
        'pi-durable.lead.prepare',
        { intentId },
        `lead-prepare:${intentId}`,
        issuedAt
      ),
    lookup: (intentId: string) => read(`${LEAD}/lookup`, 'pi-durable.lead.lookup', { intentId }),
    funding: (selection: {
      executionId: string
      attemptId: string
      selectionRef: string
      selectionRevision: number
    }) =>
      read('/v1/model-connections/selection/funding/get', 'model-selection.funding.get', selection),
    dispatch: (intentId: string, preparationRef: string, issuedAt?: string) =>
      command(
        `${LEAD}/dispatch`,
        'pi-durable.lead.dispatch',
        { intentId, preparationRef },
        `lead-turn:${intentId}`,
        issuedAt
      ),
    status: (dispatchId: string) =>
      read(`${LEAD}/status`, 'pi-durable.lead.status', { dispatchId }),
    progress: (dispatchId: string, afterSequence: number) =>
      read(`${LEAD}/progress`, 'pi-durable.lead.progress', { dispatchId, afterSequence }),
    cancel: (dispatchId: string, issuedAt?: string) =>
      command(
        `${LEAD}/cancel`,
        'pi-durable.lead.cancel',
        { dispatchId },
        `lead-cancel:${dispatchId}`,
        issuedAt
      ),
    children: (dispatchId: string, page: Record<string, unknown> = {}) =>
      read(`${LEAD}/children`, 'pi-durable.lead.children', { dispatchId, ...page }),
    childTarget: (dispatchId: string, delegationId: string) =>
      read(
        `${LEAD}/child-target`,
        'pi-durable.lead.child-target',
        { dispatchId, delegationId },
        CHILD_TARGET_CONTRACT_VERSION
      ),
    /** The machine's current publication authority for a completed lead, which Adea checks. */
    leadPublication: (dispatchId: string, preparationRef: string) =>
      read('/v1/pi-durable/lead-publication/current', 'pi-durable.lead.publication.current', {
        dispatchId,
        preparationRef,
      }),
    childPublication: (dispatchId: string, preparationRef: string, delegationId: string) =>
      read('/v1/pi-durable/child-publication/current', 'pi-durable.child.publication.current', {
        dispatchId,
        preparationRef,
        delegationId,
      }),
    /** One cancel per request instant; the machine keeps a child's cancellation idempotent. */
    childCancel: (dispatchId: string, delegationId: string, issuedAt: string) =>
      command(
        `${LEAD}/child-cancel`,
        'pi-durable.lead.child-cancel',
        { dispatchId, delegationId },
        `lead-child-cancel:${dispatchId}:${delegationId}:${Date.parse(issuedAt)}`,
        issuedAt
      ),
  }
}
