// The switch of this machine's Pi host (Settings › Machines › Octy), and what every call to that
// host shares. The shell answers the switch itself, against the host's manager, and never forwards
// it to the cloud.
//
// The caller must present this machine's own desktop session, and the cloud must say that session
// may manage the workspace (owners and admins). The host is reached with a short-lived service
// credential signed by this machine's local key, which only this machine's host trusts.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  isOctySpendCap,
  type OctySpendCapUsd,
} from '../../../../../packages/types/src/octy-spend-cap'

import type { ContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'

import type {
  DesktopSessionCredential,
  DesktopSessionLoader,
} from '../dev-runtime/channel/identity'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'

/** The `kid` of the local service key; the host trusts it beside Adea's own. */
export const PI_DEVICE_LOCAL_KEY_ID = 'pi-device-local-v1'

export const CONTROL_PLANE_AUDIENCE = 'control-plane'
export const CREDENTIAL_LIFETIME_MS = 60_000
export const HOST_TIMEOUT_MS = 10_000
export const MAX_BODY_BYTES = 128 * 1024
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Settings › Machines › Octy: the host's status, and the person's switch that lets it run. */
const HOST_SWITCH_ROUTE = /^\/api\/workspaces\/([0-9a-f-]{36})\/provider-keys\/host$/
/** A host status as the manager names it (`PiDeviceStatus`), safe to hand to the window. */
const HOST_STATUS = /^[a-z][a-z_]{0,63}$/

/** This machine's Pi host manager, as Settings sees it. */
export type PiHostControl = Readonly<{
  /** Why the host is or is not serving (`PiDeviceStatus`), or undefined before it first answered. */
  status: () => string | undefined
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
  /** Sends a request to the cloud: the cloud proxy, used only to ask who may manage the workspace. */
  cloud: (request: Request) => Promise<Response>
  /**
   * The caller is already the machine's owner (a call that came over the shell's authenticated
   * bridge), so no session or cloud answer is asked for. Never set for a request from the proxy.
   */
  localOwner?: boolean
  /** The host's manager: its status names why the host is not serving. */
  control?: PiHostControl
  /** This machine's public signing key, which names it while no host runs. */
  signingPublicKey?: () => string | undefined
  fetchImpl?: typeof fetch
  now?: () => number
}>

/** Answers the host's switch; undefined for any other path, which goes to the cloud. */
export async function handlePiHostSwitchRequest(
  request: Request,
  context: LocalCredentialContext
): Promise<Response | undefined> {
  const route = HOST_SWITCH_ROUTE.exec(new URL(request.url).pathname)
  return route ? switchHost(request, route[1]!, context) : undefined
}

/** Why the host is not serving, when the manager says and the name is plain. */
export function hostUnavailableReason(control: PiHostControl | undefined): string | undefined {
  const status = control?.status()
  return status && HOST_STATUS.test(status) ? status : undefined
}

/** The host is not serving: the refusal names why (`reason`), when the manager says. */
function hostUnavailable(context: Pick<LocalCredentialContext, 'control'>): Response {
  const reason = hostUnavailableReason(context.control)
  return failure(503, 'pi_device_unavailable', undefined, reason ? { reason } : undefined)
}

/**
 * The host's switch: GET answers its status, whether it may run and the workspace's spend cap; POST
 * `{ enabled }` turns it on or off, and `{ spendCapUsd }` sets the cap to one of the presets. Only
 * the workspace's managers may ask.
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
  return Response.json(
    {
      status,
      enabled: control.enabled?.() ?? true,
      ...(control.spendCapUsd ? { spendCapUsd: control.spendCapUsd(workspaceId) } : {}),
    },
    { headers: { 'cache-control': 'private, no-store' } }
  )
}

/**
 * Whether the caller may switch this machine's host for the workspace: it must hold this
 * machine's own session, and the cloud must let that session read the workspace's invitations,
 * which needs `membership.manage`, held by exactly the owners and admins who hold
 * `workspace.update`. A plain member in one of the workspace's groups may too, on the machine they
 * paired themselves (adea#503): it runs their questions and nobody else's. Adea lists a plain
 * member only their own machines, so this one must be among them; signing in on somebody else's
 * computer gives no say over its host. A response is a refusal to return as is.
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
