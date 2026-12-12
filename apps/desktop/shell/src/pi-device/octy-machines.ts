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
import { randomBytes, timingSafeEqual } from 'node:crypto'

import {
  generateRelayEncryptionKeyPair,
  openAuthenticatedRelayResult,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_MAX_BODY_BYTES,
  PEER_DEV_OCTY_RELAY_SCHEMA_VERSION,
  PEER_DEV_REQUEST_PATH,
  parsePeerDevRequest,
  type PeerDevRequest,
} from '../../../../../packages/types/src/peer-dev'
import type { ControlAccess } from './control-grants'
import type { OctyHost } from './octy-gate'
import { certifyOctyKey, signOctyDevRequest, type OctyIdentityStore } from './octy-identity'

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
}>

const refused = (status: number, code: string): OctyMachinesAnswer => ({ status, body: { code } })
const CODE = /^[A-Z_]{1,64}$/
const PROBE = 'dev.machine.octyGet'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
    /** Octy's grant on this machine. */
    octyHere: () => OctyMachineAccess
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
        JSON.stringify({ method: 'POST', path: PEER_DEV_REQUEST_PATH, body, octy: assertion })
      ),
      returnKey,
      sender: {
        keyId: signing.keyId,
        principalId: own.principalId,
        privateKey: signing.privateKey,
      },
    })
    let response: Response
    try {
      response = await input.post(target.runtimeNodeId, JSON.stringify(envelope))
    } catch {
      return refused(502, 'RELAY_UNAVAILABLE')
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
      return refused(502, 'RELAY_RESULT_INVALID')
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
      const call = isRecord(value) ? value : {}
      const request = parsePeerDevRequest({
        v: 1,
        operation: call.operation,
        body: call.body ?? {},
        ...(call.resource === undefined ? {} : { resource: call.resource }),
      })
      if (
        !request ||
        typeof call.machineId !== 'string' ||
        Object.keys(call).some((key) => !RUN_KEYS.has(key))
      )
        return refused(400, 'PEER_DEV_INVALID')
      if (!(await isHost())) return refused(403, 'OCTY_NOT_HOST')
      const keyring = await input.keyring().catch(() => undefined)
      if (!keyring) return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
      const target = (await machines(keyring)).find(
        (candidate) => candidate.entry.deviceId === call.machineId
      )
      if (!target) return refused(404, 'OCTY_MACHINE_UNKNOWN')
      return send(keyring, target, request).catch(() => refused(502, 'RELAY_UNAVAILABLE'))
    },
  }
}

const RUN_KEYS = new Set(['machineId', 'operation', 'body', 'resource'])

export const OCTY_MACHINES_LIST_PATH = '/v1/octy/machines/list'
export const OCTY_MACHINES_RUN_PATH = '/v1/octy/machines/run'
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
      if (pathname !== OCTY_MACHINES_LIST_PATH && pathname !== OCTY_MACHINES_RUN_PATH)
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
          pathname === OCTY_MACHINES_LIST_PATH ? await machines.list() : await machines.run(body)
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
