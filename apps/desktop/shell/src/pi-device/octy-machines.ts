// Octy's machines tool (adea#313): the workspace's Octy, run by this machine's Pi host, lists the
// workspace's machines and asks them for Dev work. Each request is sealed by this machine like any
// relay command and carries Octy's own assertion (octy-identity.ts), so the machine asked checks
// Octy's grant there (octy-gate.ts), never this machine's. Only the machine the workspace names as
// Octy's now sends anything; any other refuses with OCTY_NOT_HOST before a key is touched.
//
// The Pi host reaches this through a loopback bridge (`startOctyMachinesBridge`): 127.0.0.1 only,
// on a port the OS picks, with a fresh 32-byte token per launch that reaches the host over its
// stdin secrets (host.ts `piHostSecrets`). A request without that token, or one a web page sent
// (it carries an Origin), is refused. The bridge only forwards: what Octy may do on a machine is
// that machine's grant, and the operation list is PEER_DEV_OPERATIONS, checked here and there.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

import { sealContent, type ContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  generateRelayEncryptionKeyPair,
  openAuthenticatedRelayResult,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { devOperationDefinitions } from '../../../../../packages/types/src/dev-runtime-registry'
import {
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_MAX_BODY_BYTES,
  PEER_DEV_OCTY_ASKED,
  PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
  PEER_DEV_REQUEST_PATH,
  PEER_TERMINAL_MAX_WRITE_BYTES,
  isPeerDevOperation,
  parsePeerDevRequest,
  parsePeerResource,
  peerDevTier,
  peerJsonBytes,
  type PeerDevRequest,
} from '../../../../../packages/types/src/peer-dev'
import {
  formatSealedText,
  type SealedTextField,
} from '../../../../../packages/types/src/sealed-text'
import type { ControlAccess } from './control-grants'
import type { OctyHost } from './octy-gate'
import { certifyOctyKey, signOctyDevRequest, type OctyIdentityStore } from './octy-identity'
import { isRecord } from '../is-record'

/** Octy's access on one machine: its grant there, or why it could not be read. */
export type OctyMachineAccess = 'off' | ControlAccess | 'pending' | 'unknown'

export type OctyMachine = Readonly<{
  /** The machine's relay device id, which `run` takes. */
  machineId: string
  name: string
  /** Whether it is the machine that runs Octy. */
  thisMachine: boolean
  octy: OctyMachineAccess
}>

/**
 * A change was sent and its answer never came back or could not be read. Octy's agent host knows
 * this code: Octy checks the machine before it asks again, so the change is not made twice.
 */
const OUTCOME_UNKNOWN: OctyMachinesAnswer = {
  status: 504,
  body: { code: 'OCTY_MACHINES_OUTCOME_UNKNOWN' },
}

/** Server errors a machine only answers before it runs a request (direct-dev.ts). */
const NOT_RUN_CODES: ReadonlySet<string> = new Set([
  'RELAY_DEVICE_BUSY',
  'CONTROL_GRANTS_UNAVAILABLE',
])

/** An answer: the machine's own (status and body as it sealed them), or why there was none. */
export type OctyMachinesAnswer = Readonly<{ status: number; body: unknown }>

/** The parts of one of Adea's runtime nodes this reads. */
export type OctyRuntimeNode = Readonly<{
  id?: unknown
  controlPlaneRuntimeNodeRefId?: unknown
  displayName?: unknown
  pairingState?: unknown
}>

export type OctyMachines = Readonly<{
  list(): Promise<OctyMachinesAnswer>
  run(input: unknown): Promise<OctyMachinesAnswer>
  /** Records one of Octy's finished deliverables for the Results shelf (adea#447). */
  publish(input: unknown): Promise<OctyMachinesAnswer>
}>

const refused = (
  status: number,
  code: string,
  words?: Readonly<{ message?: string; expected?: string }>
): OctyMachinesAnswer => ({
  status,
  body: {
    code,
    ...(words?.message ? { message: words.message } : {}),
    ...(words?.expected ? { expected: words.expected } : {}),
  },
})
const CODE = /^[A-Z_]{1,64}$/
const PROBE = 'dev.machine.octyGet'

/** Octy's access on a machine from its answer to `dev.machine.octyGet`. */
export function octyAccessFromAnswer(answer: OctyMachinesAnswer): OctyMachineAccess {
  const body = isRecord(answer.body) ? answer.body : {}
  if (answer.status === 200) {
    const value = body.ok === true && isRecord(body.value) ? body.value.access : undefined
    return value === 'off' || value === 'view' || value === 'full' ? value : 'unknown'
  }
  if (body.code === 'CONTROL_GRANT_REQUIRED' || body.code === 'CONTROL_GRANT_REVOKED') return 'off'
  if (body.code === 'CONTROL_GRANT_PENDING') return 'pending'
  return 'unknown'
}

/** The bodies of the peer operations the Dev Runtime registry does not describe. */
const PEER_BODIES: Readonly<Record<string, string>> = {
  'peer.terminal.write':
    '{ terminalId: string; generation: integer; text: string } (or data: base64 instead of text)',
  'peer.terminal.read':
    '{ terminalId: string; generation: integer; fromSequence: string (uint64, "0" first); waitMs?: number }',
  'peer.hello': '{}',
}

/** The body an operation takes, as the Dev Runtime registry writes it, so Octy can fix a call. */
export function octyExpectedBody(operation: unknown): string | undefined {
  if (typeof operation !== 'string') return undefined
  const peer = PEER_BODIES[operation]
  if (peer) return peer
  const definition = (devOperationDefinitions as Record<string, { body?: unknown } | undefined>)[
    operation
  ]
  return typeof definition?.body === 'string' ? definition.body : undefined
}

/**
 * One of Octy's calls as the Dev request a machine reads, or why it is not one (adea#448).
 *
 * Octy writes plain text to a terminal (`text`); the machine takes it as base64 `data`. A Dev
 * operation bound to a resource names it in its body, so the binding is filled in from the body
 * when Octy left it out: the registry's resource kind, the body's id, and its expectedGeneration.
 */
export function octyRunRequest(
  value: unknown
): Readonly<{ request: PeerDevRequest; machineId: string }> | Readonly<{ message: string }> {
  const call = isRecord(value) ? value : {}
  const unknownKey = Object.keys(call).find((key) => !RUN_KEYS.has(key))
  if (unknownKey) return { message: `${unknownKey}: not a field of a machine call` }
  if (typeof call.machineId !== 'string' || call.machineId.length === 0)
    return { message: 'machineId: expected the machineId list_machines gives' }
  if (!isPeerDevOperation(call.operation))
    return { message: 'operation: not a Dev operation another machine can be asked for' }
  const operation = call.operation
  if (call.body !== undefined && !isRecord(call.body))
    return { message: 'body: expected a JSON object' }
  let body: Record<string, unknown> = { ...(call.body as Record<string, unknown> | undefined) }
  if (operation === 'peer.terminal.write' && typeof body.text === 'string') {
    if (body.data !== undefined) return { message: 'body: give text or data, not both' }
    const bytes = Buffer.from(body.text, 'utf8')
    if (bytes.byteLength === 0) return { message: 'body.text: expected text to type' }
    if (bytes.byteLength > PEER_TERMINAL_MAX_WRITE_BYTES)
      return { message: `body.text: at most ${PEER_TERMINAL_MAX_WRITE_BYTES} bytes at a time` }
    const { text: _text, ...rest } = body
    body = { ...rest, data: bytes.toString('base64') }
  }
  if (peerJsonBytes(body) > PEER_DEV_MAX_BODY_BYTES) return { message: 'body: too large' }
  let resource = call.resource
  if (resource !== undefined && !parsePeerResource(resource))
    return { message: 'resource: expected { kind, id, generation }' }
  const definition = (
    devOperationDefinitions as Record<
      string,
      { resource?: { kind: string; idField: string } | null } | undefined
    >
  )[operation]
  const bound = definition?.resource
  if (resource === undefined && bound) {
    const id = body[bound.idField]
    const generation = body.expectedGeneration
    if (
      typeof id === 'string' &&
      typeof generation === 'number' &&
      Number.isSafeInteger(generation) &&
      generation >= 0
    )
      resource = { kind: bound.kind, id, generation }
  }
  const request = parsePeerDevRequest({
    v: 1,
    operation,
    body,
    ...(resource === undefined ? {} : { resource }),
  })
  if (!request) return { message: 'the call is not a Dev request this machine can send' }
  return { request, machineId: call.machineId }
}

const CONVERSATION_REF = /^conv_[0-9a-f]{64}$/
const RESULT_TITLE_MAX = 120
const RESULT_SUMMARY_MAX = 500
const RESULT_REFERENCE_MAX = 1024

/** One of Octy's results as the Pi host hands it over. */
type OctyResult = Readonly<{
  title: string
  summary?: string
  url?: string
  machineId?: string
  path?: string
  conversationRef?: string
}>

/** A result, strictly, or undefined: a one-line title, and a link or a file on a machine. */
export function parseOctyResult(value: unknown): OctyResult | undefined {
  if (!isRecord(value)) return undefined
  const allowed = new Set(['title', 'summary', 'url', 'machineId', 'path', 'conversationRef'])
  if (Object.keys(value).some((key) => !allowed.has(key))) return undefined
  const { title, summary, url, machineId, path, conversationRef } = value
  if (typeof title !== 'string') return undefined
  const line = title.trim()
  if (!line || line.length > RESULT_TITLE_MAX || /[\r\n]/.test(line)) return undefined
  if (summary !== undefined && (typeof summary !== 'string' || summary.length > RESULT_SUMMARY_MAX))
    return undefined
  if (
    conversationRef !== undefined &&
    (typeof conversationRef !== 'string' || !CONVERSATION_REF.test(conversationRef))
  )
    return undefined
  const base = {
    title: line,
    ...(typeof summary === 'string' && summary.trim() ? { summary: summary.trim() } : {}),
    ...(typeof conversationRef === 'string' ? { conversationRef } : {}),
  }
  if (url !== undefined) {
    if (machineId !== undefined || path !== undefined) return undefined
    if (typeof url !== 'string' || url.length > RESULT_REFERENCE_MAX) return undefined
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined
      return { ...base, url: parsed.toString() }
    } catch {
      return undefined
    }
  }
  if (
    typeof machineId !== 'string' ||
    machineId.length === 0 ||
    machineId.length > 128 ||
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.length > RESULT_REFERENCE_MAX ||
    path.split('/').some((part) => part === '..') ||
    [...path].some((character) => character.charCodeAt(0) < 32)
  )
    return undefined
  return { ...base, machineId, path }
}

const MEDIA_TYPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.md$/i, 'text/markdown'],
  [/\.txt$/i, 'text/plain'],
  [/\.html?$/i, 'text/html'],
  [/\.pdf$/i, 'application/pdf'],
  [/\.csv$/i, 'text/csv'],
  [/\.json$/i, 'application/json'],
  [/\.png$/i, 'image/png'],
  [/\.jpe?g$/i, 'image/jpeg'],
  [/\.svg$/i, 'image/svg+xml'],
]

/**
 * The Adea artifact a result is recorded as. Nothing is copied: the file stays on its machine and
 * the record names it (`location` on that machine's runtime node, `provenance` with its file name),
 * or names the link. Its path never leaves this machine. Publishing the same result again is the same record (`sourceArtifactRef`).
 */
export function octyResultArtifact(
  result: OctyResult,
  runtimeNodeId: string,
  sourceRuntimeNodeId: string
): Record<string, unknown> {
  const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex')
  const name = result.path?.split('/').filter(Boolean).at(-1)
  const filename = result.title.replace(/[/\\]/g, '-').slice(0, 255)
  return {
    filename,
    mediaType:
      (name && MEDIA_TYPES.find(([pattern]) => pattern.test(name))?.[1]) ??
      (result.url ? 'text/uri-list' : 'application/octet-stream'),
    sourceArtifactRef: `octy-result:${digest}`,
    checksumSha256: digest,
    sizeBytes: 0,
    sourcePrincipal: { kind: 'runtime_node', runtimeNodeId: sourceRuntimeNodeId },
    location: { type: 'runtime_node', runtimeNodeId, reference: `octy-result/${digest}` },
    availability: 'available',
    provenance: {
      kind: 'octy_result',
      ...(result.conversationRef ? { conversationRef: result.conversationRef } : {}),
      ...(result.summary ? { summary: result.summary } : {}),
      ...(result.url ? { url: result.url } : {}),
      ...(result.machineId ? { machineId: result.machineId } : {}),
      ...(name ? { name } : {}),
    },
  }
}

/** What a machine seals a published result with, once the workspace seals its names. */
export type OctyResultSeal = Readonly<{
  /** The newest workspace content key. */
  contentKey: ContentKey
  /** The workspace as every seal names it. */
  workspaceId: string
  /** This machine's own key for `sourceArtifactRef` (identity.ts `deriveResultRefKey`). */
  refKey: Buffer
}>

/**
 * The same record with what it says sealed for the workspace's devices: its title as the artifact's
 * name, and its summary, link and file name as `provenance.details`. The plain digest would let
 * Adea test a guess at any of them, so a keyed one of this machine names the record instead.
 */
export async function sealedOctyResultArtifact(
  result: OctyResult,
  runtimeNodeId: string,
  sourceRuntimeNodeId: string,
  seal: OctyResultSeal
): Promise<Record<string, unknown>> {
  const id = randomUUID()
  const artifact = octyResultArtifact(result, runtimeNodeId, sourceRuntimeNodeId)
  const digest = createHmac('sha256', seal.refKey)
    .update(JSON.stringify([seal.workspaceId, result]))
    .digest('hex')
  const text = async (field: SealedTextField, value: string) =>
    formatSealedText({
      field,
      recordId: id,
      ...(await sealContent(
        seal.contentKey,
        { workspaceId: seal.workspaceId, messageId: id, field },
        value
      )),
    })
  const { summary, url, name, ...provenance } = artifact.provenance as Record<string, unknown>
  const details = {
    ...(summary ? { summary } : {}),
    ...(url ? { url } : {}),
    ...(name ? { name } : {}),
  }
  return {
    ...artifact,
    id,
    filename: await text('artifact-name', artifact.filename as string),
    sourceArtifactRef: `octy-result:${digest}`,
    checksumSha256: digest,
    location: { type: 'runtime_node', runtimeNodeId, reference: `octy-result/${digest}` },
    provenance: {
      ...provenance,
      ...(Object.keys(details).length > 0
        ? { details: await text('artifact-details', JSON.stringify(details)) }
        : {}),
    },
  }
}

export function createOctyMachines(
  input: Readonly<{
    /** The Adea workspace: its routes, and the id Octy's grants are kept under. */
    workspaceId: string
    /** The workspace as envelopes and Octy's certificate name it. */
    relayWorkspaceId: string
    /** This machine's relay device id. */
    deviceId: string
    relaySecrets: Readonly<{ signingSeed: string }>
    octyKeys: Pick<OctyIdentityStore, 'signer'>
    /** Which machine runs Octy now, as the controlled machines read it (index.ts). */
    octyHost: () => Promise<OctyHost>
    /** The sender keyring this machine accepted. */
    keyring: () => Promise<AuthorizedSenderKeyring | undefined>
    /** The workspace's runtime nodes, as Adea lists them. */
    nodes: () => Promise<readonly OctyRuntimeNode[]>
    /** Posts one sealed envelope to Adea's relay route for a runtime node. */
    post: (runtimeNodeId: string, envelope: string) => Promise<Response>
    /** The running agent host asks the person, or matches a standing rule, before a change. */
    asksBeforeChanges: boolean
    /** Octy's grant on this machine. */
    octyHere: () => OctyMachineAccess
    /** Records an artifact in the Adea workspace (`POST .../artifacts`), for Results. */
    createArtifact?: (artifact: Record<string, unknown>) => Promise<Response>
    /**
     * What to seal a result with, or undefined while the workspace writes names readable. A
     * failure stops the publish: a result is never sent readable for want of an answer.
     */
    resultSeal: () => Promise<OctyResultSeal | undefined>
    now?: () => Date
  }>
): OctyMachines {
  const now = input.now ?? (() => new Date())
  let device: Promise<RelaySigningKeyPair> | undefined
  const deviceKey = () => {
    device ??= relaySigningKeyPairFromSeed('device', input.relaySecrets.signingSeed)
    return device
  }

  const isHost = async () => {
    const host = await input.octyHost().catch(() => undefined)
    return typeof host === 'object' && host.deviceId === input.deviceId
  }

  /** The machines Octy can be sent to: live devices the keyring lists that Adea has paired. */
  const machines = async (keyring: AuthorizedSenderKeyring) => {
    const nodes = await input.nodes().catch(() => [] as readonly OctyRuntimeNode[])
    return keyring.entries.flatMap((entry) => {
      if (
        entry.kind !== 'device' ||
        entry.revokedAt !== undefined ||
        !entry.deviceId ||
        !entry.encryptionKeyId ||
        !entry.encryptionPublicKey
      )
        return []
      const node = nodes.find(
        (candidate) =>
          candidate.controlPlaneRuntimeNodeRefId === entry.deviceId &&
          candidate.pairingState === 'paired' &&
          typeof candidate.id === 'string'
      )
      if (!node) return []
      return [
        {
          entry,
          runtimeNodeId: node.id as string,
          name:
            typeof node.displayName === 'string' && node.displayName.length > 0
              ? node.displayName.slice(0, 128)
              : entry.deviceId,
        },
      ]
    })
  }

  const send = async (
    keyring: AuthorizedSenderKeyring,
    target: Awaited<ReturnType<typeof machines>>[number],
    request: PeerDevRequest
  ): Promise<OctyMachinesAnswer> => {
    const signing = await deviceKey()
    const own = keyring.entries.find(
      (entry) => entry.senderKeyId === signing.keyId && entry.revokedAt === undefined
    )
    if (!own) return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
    const octy = await input.octyKeys.signer(input.workspaceId)
    const cert = await certifyOctyKey({
      workspaceId: input.relayWorkspaceId,
      deviceId: input.deviceId,
      octyPublicKey: octy.publicKey,
      device: signing,
    })
    const commandId = `cmd_${randomBytes(16).toString('hex')}`
    // Signed over the request exactly as the machine will read it back from the plaintext.
    const body = JSON.parse(JSON.stringify(request)) as PeerDevRequest
    const assertion = await signOctyDevRequest({
      workspaceId: input.relayWorkspaceId,
      commandId,
      request: body,
      octy,
      cert,
    })
    const at = now()
    const returnKey = await generateRelayEncryptionKeyPair()
    const envelope = await sealAuthenticatedRelayCommand({
      recipient: {
        keyId: target.entry.encryptionKeyId!,
        publicKey: target.entry.encryptionPublicKey!,
      },
      targetDeviceId: target.entry.deviceId!,
      workspaceId: input.relayWorkspaceId,
      commandId,
      payloadType: 'device_request',
      payloadSchemaVersion: PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
      issuedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + PEER_DEV_COMMAND_LIFETIME_MS).toISOString(),
      plaintext: new TextEncoder().encode(
        JSON.stringify({
          method: 'POST',
          path: PEER_DEV_REQUEST_PATH,
          body,
          octy: assertion,
          ...(input.asksBeforeChanges && peerDevTier(request.operation) === 'operate'
            ? { octyAsked: PEER_DEV_OCTY_ASKED }
            : {}),
        })
      ),
      returnKey,
      sender: {
        keyId: signing.keyId,
        principalId: own.principalId,
        privateKey: signing.privateKey,
      },
    })
    // From here on the machine may have run the request, whatever becomes of its answer.
    const lost = (code: string) =>
      peerDevTier(request.operation) === 'read' ? refused(502, code) : OUTCOME_UNKNOWN
    let response: Response
    try {
      response = await input.post(target.runtimeNodeId, JSON.stringify(envelope))
    } catch {
      return lost('RELAY_UNAVAILABLE')
    }
    const answered: unknown = await response.json().catch(() => null)
    if (response.status !== 200) {
      const code = isRecord(answered)
        ? typeof answered.code === 'string'
          ? answered.code
          : isRecord(answered.error) && typeof answered.error.code === 'string'
            ? answered.error.code
            : undefined
        : undefined
      if (response.status >= 500 && !(code && NOT_RUN_CODES.has(code)))
        return lost(code && CODE.test(code) ? code : 'RELAY_UNAVAILABLE')
      return refused(
        response.status >= 200 && response.status <= 599 ? response.status : 502,
        code && CODE.test(code) ? code : 'RELAY_UNAVAILABLE'
      )
    }
    try {
      const opened = await openAuthenticatedRelayResult({
        envelope: answered,
        command: envelope,
        keyring,
        returnPrivateKey: returnKey.privateKey,
        now: now(),
      })
      const value = JSON.parse(new TextDecoder().decode(opened.plaintext)) as {
        status?: unknown
        body?: unknown
      } | null
      if (
        typeof value?.status !== 'number' ||
        !Number.isInteger(value.status) ||
        value.status < 100 ||
        value.status > 599
      )
        throw new Error('invalid')
      return { status: value.status, body: value.body ?? null }
    } catch {
      return lost('RELAY_RESULT_INVALID')
    }
  }

  return {
    async list() {
      if (!(await isHost())) return refused(403, 'OCTY_NOT_HOST')
      const keyring = await input.keyring().catch(() => undefined)
      if (!keyring) return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
      const found = await machines(keyring)
      const listed: OctyMachine[] = await Promise.all(
        found.map(async (target) => {
          const thisMachine = target.entry.deviceId === input.deviceId
          // Octy reads its own grant on each machine; that read never asks the machine's person.
          const octy: OctyMachineAccess = thisMachine
            ? input.octyHere()
            : octyAccessFromAnswer(
                await send(keyring, target, {
                  v: 1,
                  operation: PROBE,
                  body: { workspaceId: input.workspaceId },
                }).catch(() => refused(502, 'RELAY_UNAVAILABLE'))
              )
          return { machineId: target.entry.deviceId!, name: target.name, thisMachine, octy }
        })
      )
      return { status: 200, body: { machines: listed } }
    },
    async run(value) {
      const parsed = octyRunRequest(value)
      const operation = isRecord(value) ? value.operation : undefined
      if ('message' in parsed) {
        const expected = octyExpectedBody(operation)
        return refused(400, 'PEER_DEV_INVALID', {
          message: parsed.message,
          ...(expected ? { expected } : {}),
        })
      }
      // Only a read goes out from a host that cannot ask the person first (adea#448).
      if (!input.asksBeforeChanges && peerDevTier(parsed.request.operation) !== 'read')
        return refused(403, 'OCTY_APPROVAL_REQUIRED', {
          message: 'The agent host on this machine cannot ask for approval. Update ADEA there.',
        })
      if (!(await isHost())) return refused(403, 'OCTY_NOT_HOST')
      const keyring = await input.keyring().catch(() => undefined)
      if (!keyring) return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
      const target = (await machines(keyring)).find(
        (candidate) => candidate.entry.deviceId === parsed.machineId
      )
      if (!target) return refused(404, 'OCTY_MACHINE_UNKNOWN')
      const answer = await send(keyring, target, parsed.request).catch(() =>
        refused(502, 'RELAY_UNAVAILABLE')
      )
      return withExpectedBody(answer, parsed.request.operation)
    },
    async publish(value) {
      const result = parseOctyResult(value)
      if (!result)
        return refused(400, 'OCTY_RESULT_INVALID', {
          message: 'Give a one-line title, and an https url or a machineId with an absolute path.',
        })
      if (!input.createArtifact) return refused(503, 'OCTY_RESULTS_UNAVAILABLE')
      if (!(await isHost())) return refused(403, 'OCTY_NOT_HOST')
      const keyring = await input.keyring().catch(() => undefined)
      if (!keyring) return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
      const known = await machines(keyring)
      const here = known.find((candidate) => candidate.entry.deviceId === input.deviceId)
      const holder = result.machineId
        ? known.find((candidate) => candidate.entry.deviceId === result.machineId)
        : here
      if (!holder) return refused(404, 'OCTY_MACHINE_UNKNOWN')
      if (!here) return refused(503, 'OCTY_RESULTS_UNAVAILABLE')
      let response: Response
      try {
        const seal = await input.resultSeal()
        response = await input.createArtifact(
          seal
            ? await sealedOctyResultArtifact(result, holder.runtimeNodeId, here.runtimeNodeId, seal)
            : octyResultArtifact(result, holder.runtimeNodeId, here.runtimeNodeId)
        )
      } catch {
        return refused(502, 'OCTY_RESULTS_UNAVAILABLE')
      }
      const answered: unknown = await response.json().catch(() => null)
      if (response.status === 200 || response.status === 201) {
        const artifact = isRecord(answered) && isRecord(answered.artifact) ? answered.artifact : {}
        return {
          status: 201,
          body: typeof artifact.id === 'string' ? { resultId: artifact.id } : {},
        }
      }
      const code = isRecord(answered) && typeof answered.code === 'string' ? answered.code : ''
      return refused(
        response.status >= 400 && response.status <= 599 ? response.status : 502,
        CODE.test(code.toUpperCase()) ? code.toUpperCase() : 'OCTY_RESULTS_REFUSED'
      )
    },
  }
}

const RUN_KEYS = new Set(['machineId', 'operation', 'body', 'resource'])

/**
 * A refusal of a call's shape, from this machine or the one asked, says what the operation's body
 * is, so Octy can fix the call rather than guess (adea#448).
 */
function withExpectedBody(answer: OctyMachinesAnswer, operation: string): OctyMachinesAnswer {
  const body = isRecord(answer.body) ? answer.body : undefined
  if (!body || body.expected !== undefined) return answer
  const shapeRefused =
    (answer.status === 400 && body.code === 'PEER_DEV_INVALID') ||
    (body.ok === false &&
      isRecord(body.error) &&
      (body.error.code === 'invalid_state' || body.error.code === 'invalid_request'))
  const expected = shapeRefused ? octyExpectedBody(operation) : undefined
  return expected ? { status: answer.status, body: { ...body, expected } } : answer
}

export const OCTY_MACHINES_LIST_PATH = '/v1/octy/machines/list'
export const OCTY_MACHINES_RUN_PATH = '/v1/octy/machines/run'
/** The same bridge records Octy's finished deliverables for Results (adea#447). */
export const OCTY_RESULTS_PUBLISH_PATH = '/v1/octy/results/publish'
/** A request body: one Dev request and a machine id, with room for the JSON around the body. */
const BRIDGE_MAX_BODY_BYTES = PEER_DEV_MAX_BODY_BYTES + 4_096

export type OctyMachinesBridge = Readonly<{ url: string; token: string; stop(): void }>

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })

function sameToken(given: string | null, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`)
  const actual = Buffer.from(given ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * The loopback endpoint the Pi host's machines tool calls. `machines` is read on each request;
 * while it is undefined every call answers 503. Each answer is 200 with the outcome
 * (`{ status, body }`); anything else is the bridge's own refusal.
 */
export function startOctyMachinesBridge(
  input: Readonly<{ machines: () => OctyMachines | undefined }>
): OctyMachinesBridge {
  const token = randomBytes(32).toString('base64url')
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: BRIDGE_MAX_BODY_BYTES,
    idleTimeout: 60,
    fetch: async (request) => {
      const { pathname } = new URL(request.url)
      if (
        pathname !== OCTY_MACHINES_LIST_PATH &&
        pathname !== OCTY_MACHINES_RUN_PATH &&
        pathname !== OCTY_RESULTS_PUBLISH_PATH
      )
        return reply(404, { code: 'NOT_FOUND' })
      if (request.method !== 'POST') return reply(405, { code: 'METHOD_NOT_ALLOWED' })
      // The Pi host never sends an Origin; a web page always does.
      if (request.headers.has('origin')) return reply(403, { code: 'ORIGIN_REFUSED' })
      if (!sameToken(request.headers.get('authorization'), token))
        return reply(401, { code: 'UNAUTHORIZED' })
      const machines = input.machines()
      if (!machines) return reply(503, { code: 'OCTY_MACHINES_UNAVAILABLE' })
      let body: unknown
      try {
        const text = await request.text()
        if (text.length > BRIDGE_MAX_BODY_BYTES) return reply(413, { code: 'PEER_DEV_TOO_LARGE' })
        body = JSON.parse(text)
      } catch {
        return reply(400, { code: 'PEER_DEV_INVALID' })
      }
      try {
        const outcome =
          pathname === OCTY_MACHINES_LIST_PATH
            ? await machines.list()
            : pathname === OCTY_RESULTS_PUBLISH_PATH
              ? await machines.publish(body)
              : await machines.run(body)
        return reply(200, outcome)
      } catch {
        return reply(503, { code: 'OCTY_MACHINES_UNAVAILABLE' })
      }
    },
    error: () => reply(500, { code: 'INTERNAL' }),
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    stop() {
      void server.stop(true)
    },
  }
}
