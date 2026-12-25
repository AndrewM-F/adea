// Provider keys live only in the vault of this machine's Pi host. The shell answers every
// provider key call itself, against the loopback host, and never forwards one to the cloud: a key
// the user enters goes from the window to the host and nowhere else. A key the host cannot take
// (a provider it does not serve, or no Pi host running for the workspace) is refused, and so is
// every call while the host runs but is not ready (its GET /ready does not answer 200).
//
// The caller must present this machine's own desktop session, and the cloud must say that session
// may manage the workspace (owners and admins), so the cloud keeps deciding who may change keys
// even though it never sees one. The host is reached with a short-lived service credential signed
// by this machine's local key, which only this machine's host trusts. Responses are rebuilt from
// allow-listed metadata; the key is in one outbound request body and never in a response, a log or
// an error.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  isOctySpendCap,
  type OctySpendCapUsd,
} from '../../../../../packages/types/src/octy-spend-cap'

import type { ContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import { API_KEY_PROVIDER_IDS } from '@adea-ai/types/model-providers'

import type {
  DesktopSessionCredential,
  DesktopSessionLoader,
} from '../dev-runtime/channel/identity'
import { piHostAssertionIssuer, signPiDeviceAssertion } from './assertion'
import type { PiDeviceIdentity } from './identity'
import {
  MachineKeyError,
  type InheritedKey,
  type MachineProviderKeys,
} from './machine-provider-keys'
import type { PiDevicePairing } from './pairing'

/**
 * Providers the Pi host runs with one pasted key: the catalog Settings offers, equal to the host's
 * own set (control-plane `PI_API_KEY_PROVIDERS`). A key for any other provider is refused rather
 * than sent anywhere.
 */
export const PI_DEVICE_CREDENTIAL_PROVIDERS: ReadonlySet<string> = API_KEY_PROVIDER_IDS
/** The `kid` of the local service key; the host trusts it beside Adea's own. */
export const PI_DEVICE_LOCAL_KEY_ID = 'pi-device-local-v1'

export const CONTROL_PLANE_AUDIENCE = 'control-plane'
const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
export const CREDENTIAL_LIFETIME_MS = 60_000
export const HOST_TIMEOUT_MS = 10_000
export const MAX_BODY_BYTES = 128 * 1024
const PAGE_LIMIT = 100
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CREDENTIAL_ID = /^crd_[0-9A-HJKMNP-TV-Z]{26}$/
const PROVIDER = /^[a-z][a-z0-9.-]{0,127}$/
/** A second key's name: a short slug, which becomes part of its connector reference. */
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,96}$/
const STATUSES = new Set(['active', 'expired', 'revoked', 'secret_required'])
const ROUTE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys(?:\/([A-Za-z0-9_]{1,64})\/(rotate|revoke))?$/
/**
 * This machine's own keys (Settings › Machines › Providers), which every workspace on it inherits.
 * They sit under a workspace's path so the same owner check and the same bridge answer them.
 */
const MACHINE_ROUTE =
  /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys\/machine(?:\/(sync)|\/(crd_[0-9A-HJKMNP-TV-Z]{26})\/(rotate|revoke))?$/
/** Settings › Providers' Start button. */
const HOST_START_ROUTE = /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys\/host\/start$/
/** Settings › Machines › Octy: the host's status, and the person's switch that lets it run. */
const HOST_SWITCH_ROUTE = /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys\/host$/
/** A host status as the manager names it (`PiDeviceStatus`), safe to hand to the window. */
const HOST_STATUS = /^[a-z][a-z_]{0,63}$/

/** This machine's Pi host manager, as Settings › Providers sees it. */
export type PiHostControl = Readonly<{
  /** Why the host is or is not serving (`PiDeviceStatus`), or undefined before it first answered. */
  status: () => string | undefined
  /** Starts the host when it is not serving, and answers its status after. */
  start: () => Promise<string>
  /** Whether the person lets the host run here; on when the manager cannot say. */
  enabled?: () => boolean
  /** Turns the host on or off on this machine, and answers its status after. */
  setEnabled?: (enabled: boolean) => Promise<string>
  /** The workspace's spend cap in dollars (Settings › Octy › Who pays, spend-cap.ts). */
  spendCapUsd?: (workspaceId: string) => string
  /** Sets the workspace's spend cap to one of the presets; the host restarts with it. */
  setSpendCapUsd?: (workspaceId: string, capUsd: OctySpendCapUsd) => Promise<string>
}>

/** The Pi host this machine runs for one workspace, while it runs. */
export type PiDeviceLocalHost = Readonly<{
  workspaceId: string
  hostOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
  /** True only while the host's GET /ready answers 200. */
  ready: () => boolean
  /** A call to the host failed: re-check its readiness before the next one. */
  recheck: () => void
  /** Set while it serves a signed-in workspace: the session it was paired by, and its keys. */
  signedIn?: Readonly<{
    sessionId: string
    /** The workspace content keys this machine holds, newest first; empty before it was given any. */
    contentKeys: () => Promise<readonly ContentKey[]>
  }>
}>

export type LocalCredentialContext = Readonly<{
  host: () => PiDeviceLocalHost | undefined
  /** The canonical Keychain-backed session loader; it throws when the store fails. */
  session: DesktopSessionLoader
  /** Sends a request to the cloud: the cloud proxy, used only to ask who may manage keys. */
  cloud: (request: Request) => Promise<Response>
  /**
   * The caller is already the machine's owner (a call that came over the shell's authenticated
   * bridge), so no session or cloud answer is asked for. Never set for a request from the proxy.
   */
  localOwner?: boolean
  /** The host's manager: its status names why keys are unavailable, and Start asks it to start. */
  control?: PiHostControl
  /** This machine's public signing key, which names it while no host runs. */
  signingPublicKey?: () => string | undefined
  /** This machine's own keys, which every workspace inherits. Without it they are refused. */
  machineKeys?: MachineProviderKeys
  fetchImpl?: typeof fetch
  now?: () => number
}>

type Connection = Readonly<Record<string, string | number>>

/**
 * Answers every provider key call on this machine; returns undefined only for any other path, which
 * the caller forwards to the cloud.
 */
export async function handlePiDeviceCredentialRequest(
  request: Request,
  context: LocalCredentialContext
): Promise<Response | undefined> {
  const url = new URL(request.url)
  const hostStart = HOST_START_ROUTE.exec(url.pathname)
  if (hostStart) return startHost(request, hostStart[1]!, context)
  const hostSwitch = HOST_SWITCH_ROUTE.exec(url.pathname)
  if (hostSwitch) return switchHost(request, hostSwitch[1]!, context)
  const machine = MACHINE_ROUTE.exec(url.pathname)
  if (machine) return machineKeysRequest(request, machine, context)
  const route = ROUTE.exec(url.pathname)
  if (!route) return undefined
  const [, workspaceId, credentialId, action] = route
  const listing = request.method === 'GET' && !credentialId
  if (!listing && request.method !== 'POST') return failure(405, 'method_not_allowed')
  const text = listing ? '' : await boundedText(request)
  if (text === null) return failure(413, 'request_too_large')
  const body = listing ? null : parseJson(text)

  if (!credentialId && !listing) {
    if (!isRecord(body) || typeof body.provider !== 'string') return failure(400, 'invalid_request')
    if (!PI_DEVICE_CREDENTIAL_PROVIDERS.has(body.provider))
      return failure(
        422,
        'provider_not_supported_on_device',
        "This machine's Pi host cannot use keys for that provider, and ADEA does not store provider keys in the cloud"
      )
  }
  if (credentialId && !CREDENTIAL_ID.test(credentialId)) return failure(400, 'invalid_request')

  const running = context.host()
  const host =
    running && running.workspaceId === workspaceId && UUID.test(workspaceId!) ? running : undefined
  // A host that serves, but for another workspace, is named as such: "not running" would send the
  // person to a Start that cannot help while that workspace is the machine's current one.
  if (!host && running?.ready()) return hostUnavailable(context, 'host_other_workspace')
  if (!host || !host.ready()) return hostUnavailable(context)
  const client = hostClient(host, context)

  if (listing) {
    const access = await managerAccess(request, workspaceId!, context)
    if (access instanceof Response) return access
    try {
      const connections = await client.list()
      const inherited = inheritedFrom(context, host.workspaceId)
      return Response.json(
        {
          canManage: access,
          connections: connections.map((entry) =>
            inherited(entry) ? { ...entry, source: 'machine' } : entry
          ),
        },
        { headers: { 'cache-control': 'private, no-store' } }
      )
    } catch {
      return hostUnavailable(context)
    }
  }

  const access = await managerAccess(request, workspaceId!, context)
  if (access instanceof Response) return access
  if (!access) return failure(403, 'forbidden')

  if (!credentialId) {
    const input = isRecord(body) ? parseCreate(body, context.now?.() ?? Date.now()) : null
    if (!input) return failure(400, 'invalid_request')
    const metadata = {
      connectorRef: input.connectorRef,
      provider: input.provider,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    }
    return client.command(
      '/v1/credentials/create',
      'credential.create',
      `provider-key-create:${input.idempotencyKey}`,
      metadata,
      { ...metadata, secret: input.secret },
      201
    )
  }
  if (action === 'rotate') {
    const input = parseRotate(body)
    if (!input) return failure(400, 'invalid_request')
    const target = { credentialId, expectedRevision: input.expectedRevision }
    return client.command(
      '/v1/credentials/rotate',
      'credential.rotate',
      `provider-key-rotate:${input.idempotencyKey}`,
      target,
      { ...target, secret: input.secret },
      200
    )
  }
  if (
    !isRecord(body) ||
    Object.keys(body).join(',') !== 'idempotencyKey' ||
    typeof body.idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(body.idempotencyKey)
  )
    return failure(400, 'invalid_request')
  const target = { credentialId }
  return client.command(
    '/v1/credentials/revoke',
    'credential.revoke',
    `provider-key-revoke:${body.idempotencyKey}`,
    target,
    target,
    200
  )
}

/** Why the host is not serving, when the manager says and the name is plain. */
export function hostUnavailableReason(
  control: PiHostControl | undefined,
  status = control?.status()
): string | undefined {
  return status && HOST_STATUS.test(status) ? status : undefined
}

/** The host is not serving: the refusal names why (`reason`), when the manager says. */
function hostUnavailable(
  context: Pick<LocalCredentialContext, 'control'>,
  status?: string
): Response {
  const reason = hostUnavailableReason(context.control, status ?? context.control?.status())
  return failure(503, 'pi_device_unavailable', undefined, reason ? { reason } : undefined)
}

/** Start: only the workspace's managers may ask, as for any key change. */
async function startHost(
  request: Request,
  workspaceId: string,
  context: LocalCredentialContext
): Promise<Response> {
  if (request.method !== 'POST') return failure(405, 'method_not_allowed')
  await request.body?.cancel()
  if (!context.control) return hostUnavailable(context)
  const access = await managerAccess(request, workspaceId, context)
  if (access instanceof Response) return access
  if (!access) return failure(403, 'forbidden')
  let status: string
  try {
    status = await context.control.start()
  } catch {
    return hostUnavailable(context)
  }
  if (status !== 'running' && status !== 'host_starting') return hostUnavailable(context, status)
  return Response.json({ status }, { headers: { 'cache-control': 'private, no-store' } })
}

/**
 * The host's switch: GET answers its status, whether it may run and the workspace's spend cap; POST
 * `{ enabled }` turns it on or off, and `{ spendCapUsd }` sets the cap to one of the presets. Only
 * the workspace's managers may ask, as for Start.
 */
async function switchHost(
  request: Request,
  workspaceId: string,
  context: LocalCredentialContext
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST')
    return failure(405, 'method_not_allowed')
  const text = request.method === 'POST' ? await boundedText(request) : ''
  if (text === null) return failure(413, 'request_too_large')
  const control = context.control
  if (!control) return hostUnavailable(context)
  const access = await managerAccess(request, workspaceId, context)
  if (access instanceof Response) return access
  if (!access) return failure(403, 'forbidden')
  if (request.method === 'POST') {
    const body = parseJson(text)
    if (!isRecord(body)) return failure(400, 'invalid_request')
    if ('spendCapUsd' in body) {
      if (!isOctySpendCap(body.spendCapUsd) || 'enabled' in body)
        return failure(400, 'invalid_request')
      if (!control.setSpendCapUsd) return failure(501, 'not_supported')
      try {
        await control.setSpendCapUsd(workspaceId, body.spendCapUsd)
      } catch {
        return failure(503, 'pi_host_spend_cap_failed')
      }
    } else {
      if (typeof body.enabled !== 'boolean') return failure(400, 'invalid_request')
      if (!control.setEnabled) return failure(501, 'not_supported')
      try {
        await control.setEnabled(body.enabled)
      } catch {
        return failure(503, 'pi_host_switch_failed')
      }
    }
  }
  const status = hostUnavailableReason(control) ?? 'host_starting'
  return answer({
    status,
    enabled: control.enabled?.() ?? true,
    ...(control.spendCapUsd ? { spendCapUsd: control.spendCapUsd(workspaceId) } : {}),
  })
}

const answer = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } })

/** Machine keys: listed, added, replaced and removed here; copied into a workspace by `sync`. */
async function machineKeysRequest(
  request: Request,
  route: RegExpExecArray,
  context: LocalCredentialContext
): Promise<Response> {
  const [, workspaceId, sync, credentialId, action] = route
  const store = context.machineKeys
  const listing = request.method === 'GET' && !sync && !credentialId
  if (!listing && request.method !== 'POST') return failure(405, 'method_not_allowed')
  if (!UUID.test(workspaceId!)) return failure(400, 'invalid_request')
  const text = listing ? '' : await boundedText(request)
  if (text === null) return failure(413, 'request_too_large')
  if (!store) return failure(503, 'machine_keys_unavailable')
  const access = await managerAccess(request, workspaceId!, context)
  if (access instanceof Response) return access
  try {
    if (listing) return answer({ canManage: access, connections: store.list() })
    if (!access) return failure(403, 'forbidden')
    if (sync) {
      const running = context.host()
      const host = running?.workspaceId === workspaceId && running.ready() ? running : undefined
      if (!host) return hostUnavailable(context)
      return answer(await inheritMachineKeys(host, store, context))
    }
    const body = parseJson(text!)
    if (!credentialId) {
      if (!isRecord(body) || typeof body.provider !== 'string')
        return failure(400, 'invalid_request')
      if (!PI_DEVICE_CREDENTIAL_PROVIDERS.has(body.provider))
        return failure(422, 'provider_not_supported_on_device')
      const input = body.expiresAt === undefined ? parseCreate(body, Date.now()) : null
      if (!input) return failure(400, 'invalid_request')
      return answer({ connection: store.create(input) }, 201)
    }
    if (action === 'rotate') {
      const input = parseRotate(body)
      if (!input) return failure(400, 'invalid_request')
      return answer({ connection: store.rotate(credentialId, input) })
    }
    if (
      !isRecord(body) ||
      Object.keys(body).join(',') !== 'idempotencyKey' ||
      typeof body.idempotencyKey !== 'string' ||
      !IDEMPOTENCY_KEY.test(body.idempotencyKey)
    )
      return failure(400, 'invalid_request')
    const revoked = store.revoke(credentialId)
    return answer({ connection: { ...revoked, status: 'revoked' } })
  } catch (error) {
    if (error instanceof MachineKeyError) return failure(error.status, error.code)
    if (error instanceof HostRefusal && error.code) return failure(error.status, error.code)
    return failure(503, 'pi_device_unavailable')
  }
}

/** Whether a vault credential is a machine key this workspace inherited, unchanged since. */
function inheritedFrom(
  context: Pick<LocalCredentialContext, 'machineKeys'>,
  workspaceId: string
): (entry: Connection) => boolean {
  let entries: readonly InheritedKey[] = []
  try {
    entries = Object.values(context.machineKeys?.inherited(workspaceId) ?? {})
  } catch {
    // An unreadable machine key file marks nothing; the keys themselves still list.
  }
  return (entry) =>
    entries.some(
      (inherited) =>
        !inherited.declined &&
        inherited.credentialId === entry.credentialId &&
        inherited.revision === entry.revision
    )
}

export type InheritResult = Readonly<{
  /** The machine keys this workspace's vault holds now, as unchanged copies. */
  inherited: readonly Connection[]
  /** The copies written by this call (added or replaced): their models need setting up. */
  changed: readonly Connection[]
}>

const inheriting = new WeakMap<MachineProviderKeys, Promise<unknown>>()

/**
 * Copies this machine's keys into the running workspace's vault. A workspace that holds a key of
 * its own for a provider uses that one: the machine's copy is left out, or taken back if it was
 * copied before. A copy the workspace replaced becomes its own key; one it removed stays removed
 * (declined) until the machine key itself goes. A machine key that went is taken back from every
 * workspace that still holds the unchanged copy. One call runs at a time.
 */
export function inheritMachineKeys(
  host: PiDeviceLocalHost,
  store: MachineProviderKeys,
  context: Pick<LocalCredentialContext, 'fetchImpl' | 'now'>
): Promise<InheritResult> {
  const previous = inheriting.get(store) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(() => inherit(host, store, context))
  inheriting.set(store, run)
  return run
}

async function inherit(
  host: PiDeviceLocalHost,
  store: MachineProviderKeys,
  context: Pick<LocalCredentialContext, 'fetchImpl' | 'now'>
): Promise<InheritResult> {
  const client = hostClient(host, {
    ...context,
    host: () => host,
    session: () => null,
    cloud: refuseCloud,
  })
  const at = () => context.now?.() ?? Date.now()
  const vault = await client.list()
  const keys = store.secrets()
  const prior = store.inherited(host.workspaceId)
  const byId = new Map(vault.map((entry) => [String(entry.credentialId), entry]))
  const next: Record<string, InheritedKey> = {}
  const changed: Connection[] = []
  /** Copies still as this machine wrote them, by machine key id. */
  const copies = new Map<string, Connection>()

  for (const [keyId, entry] of Object.entries(prior)) {
    const keyExists = keys.some((key) => key.credentialId === keyId)
    const vaulted = byId.get(entry.credentialId)
    if (entry.declined) {
      if (keyExists) next[keyId] = entry
      continue
    }
    // Gone from the vault, or replaced there by the workspace: no longer this machine's copy.
    if (!vaulted || vaulted.revision !== entry.revision) continue
    if (vaulted.status !== 'active') {
      if (keyExists) next[keyId] = { ...entry, declined: true }
      continue
    }
    copies.set(keyId, vaulted)
  }
  const copyIds = new Set([...copies.values()].map((entry) => entry.credentialId))
  const ownProviders = new Set(
    vault
      .filter((entry) => entry.status === 'active' && !copyIds.has(entry.credentialId))
      .map((entry) => String(entry.provider))
  )
  const revoke = async (entry: Connection) => {
    const target = { credentialId: entry.credentialId }
    await client.write(
      '/v1/credentials/revoke',
      'credential.revoke',
      `machine-key-revoke:${opaqueId('k', at())}`,
      target,
      target
    )
  }

  const inheritOne = async (
    key: ReturnType<MachineProviderKeys['secrets']>[number],
    copy: Connection | undefined
  ) => {
    if (ownProviders.has(key.provider)) {
      if (copy) await revoke(copy)
      return
    }
    if (copy) {
      const entry = prior[key.credentialId]!
      if (entry.keyRevision === key.revision) {
        next[key.credentialId] = entry
        return
      }
      const target = { credentialId: copy.credentialId, expectedRevision: Number(copy.revision) }
      const rotated = await client.write(
        '/v1/credentials/rotate',
        'credential.rotate',
        `machine-key-rotate:${opaqueId('k', at())}`,
        target,
        { ...target, secret: key.secret }
      )
      next[key.credentialId] = {
        credentialId: String(rotated.credentialId),
        revision: Number(rotated.revision),
        keyRevision: key.revision,
      }
      changed.push(rotated)
      return
    }
    const metadata = { connectorRef: key.connectorRef, provider: key.provider }
    const created = await client.write(
      '/v1/credentials/create',
      'credential.create',
      `machine-key-create:${opaqueId('k', at())}`,
      metadata,
      { ...metadata, secret: key.secret }
    )
    next[key.credentialId] = {
      credentialId: String(created.credentialId),
      revision: Number(created.revision),
      keyRevision: key.revision,
    }
    changed.push(created)
  }
  for (const key of keys) {
    if (next[key.credentialId]?.declined) continue
    const copy = copies.get(key.credentialId)
    copies.delete(key.credentialId)
    try {
      await inheritOne(key, copy)
    } catch {
      // The vault refused this key (a name it holds already, or the host went away): the others
      // still copy, and the next run tries this one again.
      if (copy) next[key.credentialId] = prior[key.credentialId]!
    }
  }
  // Copies of machine keys that are gone: taken back while the workspace left them as they were.
  // One the vault did not give back stays recorded, so the next run takes it back: forgotten, a
  // removed key would keep working here and read as the workspace's own.
  for (const [keyId, copy] of copies) {
    try {
      await revoke(copy)
    } catch {
      next[keyId] = prior[keyId]!
    }
  }
  store.setInherited(host.workspaceId, next)

  const held = new Set(
    Object.values(next)
      .filter((entry) => !entry.declined)
      .map((entry) => `${entry.credentialId}:${entry.revision}`)
  )
  const inherited = [
    ...vault.filter((entry) => held.has(`${entry.credentialId}:${entry.revision}`)),
    ...changed,
  ].map((entry): Connection => ({ ...entry, source: 'machine' }))
  return {
    inherited: inherited.filter(
      (entry, index) =>
        inherited.findIndex((other) => other.credentialId === entry.credentialId) === index
    ),
    changed: changed.map((entry): Connection => ({ ...entry, source: 'machine' })),
  }
}

const refuseCloud = () => Promise.reject(new Error('NO_CLOUD'))

/**
 * Whether the caller may change the keys this machine keeps for the workspace: it must hold this
 * machine's own session, and the cloud must let that session read the workspace's invitations,
 * which needs `membership.manage`, held by exactly the owners and admins who hold
 * `workspace.update`. A plain member in one of the workspace's groups may too, on the machine they
 * paired themselves (adea#503): it runs their questions and nobody else's. Adea lists a plain
 * member only their own machines, so this one must be among them; signing in on somebody else's
 * computer gives no say over its keys. A response is a refusal to return as is.
 */
async function managerAccess(
  request: Request,
  workspaceId: string,
  context: LocalCredentialContext
): Promise<boolean | Response> {
  if (context.localOwner === true) return true
  const session = machineSession(context)
  if (session instanceof Response) return session
  const presented = request.headers.get('authorization') ?? ''
  if (
    !session ||
    !sameText(presented, `Desktop ${session.credential}`) ||
    !sameText(request.headers.get('x-adea-desktop-session') ?? '', session.sessionId)
  )
    return failure(401, 'unauthenticated')
  const headers = new Headers({ accept: 'application/json' })
  for (const name of ['authorization', 'x-adea-desktop-session', 'x-adea-client'])
    if (request.headers.has(name)) headers.set(name, request.headers.get(name)!)
  try {
    const read = (list: string) =>
      context.cloud(
        new Request(new URL(`/api/v1/workspaces/${workspaceId}/${list}`, request.url), {
          method: 'GET',
          headers,
        })
      )
    const invitations = await read('invitations')
    await invitations.body?.cancel()
    if (invitations.ok) return true
    if (invitations.status === 401) return failure(401, 'unauthenticated')
    if (invitations.status !== 403 && invitations.status !== 404)
      return failure(503, 'cloud_unreachable')
    const signingPublicKey =
      context.host()?.identity.signingPublicKey ?? context.signingPublicKey?.()
    if (!signingPublicKey) return false
    const machines = await read('runtime-nodes')
    if (machines.ok) return listsMachine(await machines.json(), signingPublicKey)
    await machines.body?.cancel()
    if (machines.status === 401) return failure(401, 'unauthenticated')
    if (machines.status !== 403 && machines.status !== 404) return failure(503, 'cloud_unreachable')
    return false
  } catch {
    return failure(503, 'cloud_unreachable')
  }
}

/** Whether the machines Adea lists include the one that holds this signing key, still paired. */
function listsMachine(body: unknown, signingPublicKey: string): boolean {
  const nodes = isRecord(body) && Array.isArray(body.nodes) ? body.nodes : []
  return nodes.some(
    (node) =>
      isRecord(node) &&
      node.pairingState === 'paired' &&
      Array.isArray(node.keys) &&
      node.keys.some(
        (key) =>
          isRecord(key) &&
          key.role === 'signing' &&
          key.publicKey === signingPublicKey &&
          !key.retiredAt
      )
  )
}

function hostClient(host: PiDeviceLocalHost, context: LocalCredentialContext) {
  const doFetch = context.fetchImpl ?? fetch
  const now = () => context.now?.() ?? Date.now()
  const workspaceId = host.pairing.controlPlaneWorkspaceId

  const post = async (
    path: string,
    scope: string,
    body: Readonly<{ requestId: string; correlation: { traceId: string } }>
  ) => {
    const { token } = signPiDeviceAssertion({
      audience: CONTROL_PLANE_AUDIENCE,
      keyId: PI_DEVICE_LOCAL_KEY_ID,
      issuer: piHostAssertionIssuer(host.pairing),
      controlPlaneWorkspaceId: workspaceId,
      signingKey: host.identity.localServiceKey,
      scopes: [scope],
      now: now(),
      lifetimeMs: CREDENTIAL_LIFETIME_MS,
    })
    // Checked again before each call: the host may have stopped being ready since the last one.
    if (!host.ready()) throw new HostRefusal(503, 'pi_device_unavailable')
    let response: Response
    try {
      response = await doFetch(new URL(path, host.hostOrigin), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': body.correlation.traceId,
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      })
    } catch (error) {
      host.recheck()
      throw error
    }
    if (response.status >= 500) host.recheck()
    const envelope: unknown = await response.json().catch(() => null)
    if (!isRecord(envelope) || envelope.requestId !== body.requestId)
      throw new HostRefusal(503, 'pi_device_unavailable')
    if (!response.ok) {
      const code = isRecord(envelope.error) ? envelope.error.code : undefined
      throw new HostRefusal(
        [400, 404, 409, 422].includes(response.status) ? response.status : 503,
        typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
          ? code
          : 'pi_device_unavailable'
      )
    }
    return envelope.data
  }

  const read = (operation: string, parameters: Record<string, unknown>) => {
    const at = now()
    return {
      caller: { servicePrincipalId: 'svc_agent-hq' },
      contractVersion: CONTRACT_VERSION,
      correlation: { traceId: opaqueId('trc', at) },
      operation,
      parameters,
      requestId: opaqueId('req', at),
      requestedAt: new Date(at).toISOString(),
      workspaceId,
    }
  }

  const list = async (): Promise<Connection[]> => {
    const connections: Connection[] = []
    let cursor: string | undefined
    // The host holds this machine's keys only; a handful of pages is every one of them.
    for (let page = 0; page < 10; page += 1) {
      const data = await post(
        '/v1/credentials/list',
        'credential:read',
        read('credential.list', { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) })
      )
      if (!isRecord(data) || !Array.isArray(data.credentials)) throw new HostRefusal(503, '')
      for (const value of data.credentials) connections.push(connection(value, workspaceId))
      if (typeof data.nextCursor !== 'string' || !data.nextCursor) return connections
      cursor = data.nextCursor
    }
    throw new HostRefusal(503, '')
  }

  /** One vault write; the credential it answers, as allow-listed metadata. */
  const write = async (
    path: string,
    operation: string,
    idempotencyKey: string,
    hashedPayload: Record<string, unknown>,
    payload: Record<string, unknown>
  ): Promise<Connection> => {
    const at = now()
    const body = {
      caller: { servicePrincipalId: 'svc_agent-hq' },
      commandId: opaqueId('cmd', at),
      contractVersion: CONTRACT_VERSION,
      correlation: { traceId: opaqueId('trc', at) },
      idempotencyKey,
      issuedAt: new Date(at).toISOString(),
      operation,
      payload,
      payloadHash: createHash('sha256').update(canonicalJson(hashedPayload)).digest('hex'),
      requestId: opaqueId('req', at),
      workspaceId,
    }
    const data = await post(path, 'credential:write', body)
    if (!isRecord(data)) throw new HostRefusal(503, '')
    return connection(data.credential, workspaceId)
  }

  return {
    list,
    write,
    async command(
      path: string,
      operation: string,
      idempotencyKey: string,
      hashedPayload: Record<string, unknown>,
      payload: Record<string, unknown>,
      status: number
    ): Promise<Response> {
      try {
        return Response.json(
          {
            connection: await write(path, operation, idempotencyKey, hashedPayload, payload),
          },
          { status, headers: { 'cache-control': 'private, no-store' } }
        )
      } catch (error) {
        return error instanceof HostRefusal && error.code
          ? failure(error.status, error.code)
          : failure(503, 'pi_device_unavailable')
      }
    },
  }
}

class HostRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super('PI_DEVICE_HOST_REFUSED')
  }
}

/** Allow-listed metadata only; anything else the host sends is dropped. */
function connection(value: unknown, workspaceId: string): Connection {
  if (!isRecord(value) || value.workspaceId !== workspaceId) throw new HostRefusal(503, '')
  const { connectorRef, createdAt, credentialId, provider, revision, status } = value
  if (
    typeof credentialId !== 'string' ||
    typeof provider !== 'string' ||
    typeof connectorRef !== 'string' ||
    typeof revision !== 'number' ||
    typeof createdAt !== 'string' ||
    typeof status !== 'string' ||
    !STATUSES.has(status)
  )
    throw new HostRefusal(503, '')
  const result: Record<string, string | number> = {
    connectorRef,
    createdAt,
    credentialId,
    provider,
    revision,
    status,
  }
  for (const key of ['rotatedAt', 'expiresAt', 'revokedAt'] as const)
    if (typeof value[key] === 'string') result[key] = value[key]
  return Object.freeze(result)
}

function parseCreate(body: Record<string, unknown>, now: number) {
  const keys = Object.keys(body)
  if (
    !keys.every((key) =>
      ['expiresAt', 'idempotencyKey', 'name', 'provider', 'secret'].includes(key)
    )
  )
    return null
  const { idempotencyKey, name, provider, secret } = body
  if (
    typeof provider !== 'string' ||
    !PROVIDER.test(provider) ||
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(idempotencyKey) ||
    !isSecret(secret) ||
    (name !== undefined && (typeof name !== 'string' || !KEY_NAME.test(name)))
  )
    return null
  let expiresAt: string | undefined
  if (body.expiresAt !== undefined) {
    if (typeof body.expiresAt !== 'string' || body.expiresAt.length > 64) return null
    const time = Date.parse(body.expiresAt)
    if (!Number.isFinite(time) || time <= now) return null
    expiresAt = new Date(time).toISOString()
  }
  // The connector reference is the provider's own; a second key of one provider is told apart by
  // its name (`connector:openai:work`), so the vault holds both and Settings picks which one is used.
  const connectorRef =
    name === undefined ? `connector:${provider}` : `connector:${provider}:${name.toLowerCase()}`
  return { connectorRef, idempotencyKey, provider, secret, expiresAt }
}

function parseRotate(body: unknown) {
  if (!isRecord(body)) return null
  const keys = Object.keys(body)
  if (!keys.every((key) => ['expectedRevision', 'idempotencyKey', 'secret'].includes(key)))
    return null
  const { expectedRevision, idempotencyKey, secret } = body
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1 ||
    typeof idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY.test(idempotencyKey) ||
    !isSecret(secret)
  )
    return null
  return { expectedRevision, idempotencyKey, secret }
}

function isSecret(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 65_536) return false
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

/** The body once, bounded. Null when too large. */
export async function boundedText(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) return null
  if (!request.body) return ''
  // A chunked body declares no length: count it as it arrives and stop at the cap, rather than
  // buffering the whole of it first.
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks, total))
}

/**
 * This machine's signed-in session, or the refusal to answer with when the credential store failed:
 * a Keychain error fails closed instead of reading as signed out.
 */
export function machineSession(
  context: Pick<LocalCredentialContext, 'session'>
): DesktopSessionCredential | null | Response {
  try {
    return context.session()
  } catch {
    return failure(503, 'credential_store_unavailable')
  }
}

export function failure(
  status: number,
  code: string,
  message = 'This machine could not complete the request',
  extra?: Readonly<Record<string, string>>
): Response {
  return Response.json(
    { ...extra, code, message },
    { status, headers: { 'cache-control': 'private, no-store' } }
  )
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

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

/** `<prefix>_<ULID>` in the Control Plane identifier grammar. */
export function opaqueId(prefix: string, now: number): string {
  let time = Math.max(0, Math.floor(now))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  let randomPart = ''
  for (const byte of randomBytes(16)) randomPart += CROCKFORD[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}
