// The signed calls this machine's own features (automations, standing rules) make to its Pi host's
// Control Plane. The shell builds the whole envelope (caller, workspace, ids, payload hash) and
// signs a short-lived assertion with this machine's local key, carrying only the one scope the
// operation needs.
import { createHash } from 'node:crypto'

import { PI_DEVICE_PRINCIPAL_ID, piHostAssertionIssuer, signPiDeviceAssertion } from './assertion'
import {
  CONTROL_PLANE_AUDIENCE,
  CREDENTIAL_LIFETIME_MS,
  HOST_TIMEOUT_MS,
  MAX_BODY_BYTES,
  PI_DEVICE_LOCAL_KEY_ID,
  canonicalJson,
  isRecord,
  opaqueId,
  parseJson,
  type PiDeviceLocalHost,
} from './local-credentials'

const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
const DIAGNOSTIC = /^[A-Z][A-Z0-9_]{0,63}$/
/** A capability probe is repeated after this long when the host said no, as it may be updated. */
const PROBE_RETRY_MS = 5 * 60_000

export type ControlPlaneRoute<Scope extends string = string> = Readonly<{
  path: string
  operation: string
  scope: Scope
  kind: 'read' | 'command'
  /** The operation's parameters or payload from the window's input, or undefined when refused. */
  shape: (input: Record<string, unknown>) => Record<string, unknown> | undefined
}>

export type ControlPlaneAnswer = Readonly<{ status: number; data?: unknown; code?: string }>

export function createLocalControlPlaneClient(options: {
  host: () => PiDeviceLocalHost | undefined
  fetchImpl?: typeof fetch | undefined
  now?: (() => number) | undefined
  /** What a command's idempotency key starts with. */
  idempotencyPrefix: string
  /** A read that every host with the capability serves; one without it answers 404. */
  probe: Readonly<{ route: ControlPlaneRoute; fields: Record<string, unknown> }>
  /** The feature's own refusal for a diagnostic code. */
  refusal: (code: string) => Error
}) {
  const doFetch = options.fetchImpl ?? fetch
  const now = () => options.now?.() ?? Date.now()
  // Per running host: whether it serves the capability, and when that was last asked.
  const probes = new WeakMap<PiDeviceLocalHost, { available: boolean; at: number }>()

  const envelope = (
    host: PiDeviceLocalHost,
    route: ControlPlaneRoute,
    fields: Record<string, unknown>
  ) => {
    const at = now()
    const common = {
      caller: { servicePrincipalId: PI_DEVICE_PRINCIPAL_ID },
      contractVersion: CONTRACT_VERSION,
      correlation: { traceId: opaqueId('trc', at) },
      operation: route.operation,
      requestId: opaqueId('req', at),
      workspaceId: host.pairing.controlPlaneWorkspaceId,
    }
    if (route.kind === 'read')
      return { ...common, parameters: fields, requestedAt: new Date(at).toISOString() }
    return {
      ...common,
      commandId: opaqueId('cmd', at),
      // One attempt is one command: a person's retry is a new click, so a new key.
      idempotencyKey: `${options.idempotencyPrefix}:${opaqueId('k', at)}`,
      issuedAt: new Date(at).toISOString(),
      payload: fields,
      payloadHash: createHash('sha256').update(canonicalJson(fields)).digest('hex'),
    }
  }

  /** The host's answer: `data` on success; a refusal names only its diagnostic code. */
  const post = async (
    host: PiDeviceLocalHost,
    route: ControlPlaneRoute,
    fields: Record<string, unknown>
  ): Promise<ControlPlaneAnswer> => {
    const body = envelope(host, route, fields)
    const text = JSON.stringify(body)
    if (text.length > MAX_BODY_BYTES) throw options.refusal('request_too_large')
    const send = async () => {
      const { token } = signPiDeviceAssertion({
        audience: CONTROL_PLANE_AUDIENCE,
        keyId: PI_DEVICE_LOCAL_KEY_ID,
        issuer: piHostAssertionIssuer(host.pairing),
        controlPlaneWorkspaceId: host.pairing.controlPlaneWorkspaceId,
        signingKey: host.identity.localServiceKey,
        scopes: [route.scope],
        now: now(),
        lifetimeMs: CREDENTIAL_LIFETIME_MS,
      })
      const response = await doFetch(new URL(route.path, host.hostOrigin), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-correlation-id': body.correlation.traceId,
        },
        body: text,
        redirect: 'manual',
        signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      })
      return { response, text: await response.text() }
    }
    let answered: Awaited<ReturnType<typeof send>>
    try {
      answered = await send().catch((error: unknown) => {
        // The connection dropped: the host may have done it. The same command, by its key, answers
        // what became of it, where a person's second click would do it twice.
        if (route.kind !== 'command' || (error as Error)?.name === 'TimeoutError') throw error
        return send()
      })
    } catch {
      host.recheck()
      throw options.refusal('pi_device_unavailable')
    }
    const { response } = answered
    if (response.status >= 500) host.recheck()
    const answer = parseJson(answered.text)
    if (!isRecord(answer) || answer.requestId !== body.requestId) return { status: response.status }
    if (response.ok) return { status: response.status, data: answer.data }
    const code = isRecord(answer.error) ? answer.error.code : undefined
    return typeof code === 'string' && DIAGNOSTIC.test(code)
      ? { status: response.status, code }
      : { status: response.status }
  }

  const runningHost = (workspaceId: string) => {
    const running = options.host()
    if (!running || running.workspaceId !== workspaceId || !running.ready())
      throw options.refusal('pi_device_unavailable')
    return running
  }

  const available = async (host: PiDeviceLocalHost): Promise<boolean> => {
    const known = probes.get(host)
    if (known && (known.available || now() - known.at < PROBE_RETRY_MS)) return known.available
    const answer = await post(host, options.probe.route, options.probe.fields)
    // The probe never answers 404 on a host that has the routes, so a 404 is a host without them;
    // anything else is a host that has them, even when it refused this one read.
    const served = answer.status !== 404
    if (answer.status < 500) probes.set(host, { available: served, at: now() })
    return served && answer.status < 500
  }

  return { available, post, runningHost }
}
