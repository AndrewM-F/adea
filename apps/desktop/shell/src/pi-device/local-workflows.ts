// User-authored workflows (adea#400): Settings › Machines › Octy asks this machine's Pi host's Control
// Plane to list, save, approve, run and cancel the workspace's own workflows
// (`user-workflow.*`, `POST /v1/user-workflows/...`). Nothing reaches the cloud. The call comes over
// the shell's own authenticated bridge, so it is the machine's owner asking. The host is reached
// with a short-lived assertion signed by this machine's local key that carries only the one
// `user-workflow:*` scope the operation needs. The shell builds the whole envelope itself (caller,
// workspace, ids, payload hash), so the window names only the operation and its fields.
//
// Hosts from before the capability shipped answer the list route with 404; `available`
// reports that, and the window then shows no Workflows section at all.
import { createHash } from 'node:crypto'

import { PI_DEVICE_PRINCIPAL_ID, piHostAssertionIssuer, signPiDeviceAssertion } from './assertion'
import {
  CONTROL_PLANE_AUDIENCE,
  CREDENTIAL_LIFETIME_MS,
  HOST_TIMEOUT_MS,
  MAX_BODY_BYTES,
  PI_DEVICE_LOCAL_KEY_ID,
  isRecord,
  opaqueId,
  type PiDeviceLocalHost,
} from './local-credentials'

const CONTRACT_VERSION = Object.freeze({ major: 4, minor: 0 })
const WORKFLOW_ID = /^uwf_[0-9A-HJKMNP-TV-Z]{26}$/
const RUN_ID = /^uwr_[0-9A-HJKMNP-TV-Z]{26}$/
const CURSOR = /^cur_[A-Za-z0-9_-]{4,508}$/
const DIAGNOSTIC = /^[A-Z][A-Z0-9_]{0,63}$/
/** A capability probe is repeated after this long when the host said no, as it may be updated. */
const PROBE_RETRY_MS = 5 * 60_000

/** A refusal the window may show: a diagnostic code (the host's own, or this shell's). */
export class UserWorkflowRefusal extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'UserWorkflowRefusal'
  }
}

export type UserWorkflowsHost = Readonly<{
  /** One operation for the workspace whose host runs here; resolves with the host's `data`. */
  call(workspaceId: string, operation: string, input: unknown): Promise<unknown>
}>

type Route = Readonly<{
  path: string
  operation: string
  scope: string
  kind: 'read' | 'command'
  /** The operation's parameters or payload from the window's input, or undefined when refused. */
  shape: (input: Record<string, unknown>) => Record<string, unknown> | undefined
}>

const version = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
const page = (input: Record<string, unknown>) =>
  input.cursor === undefined
    ? { limit: 100 }
    : typeof input.cursor === 'string' && CURSOR.test(input.cursor)
      ? { limit: 100, cursor: input.cursor }
      : undefined

const ROUTES: Readonly<Record<string, Route>> = {
  list: {
    path: '/v1/user-workflows/list',
    operation: 'user-workflow.list',
    scope: 'user-workflow:read',
    kind: 'read',
    shape: page,
  },
  get: {
    path: '/v1/user-workflows/get',
    operation: 'user-workflow.get',
    scope: 'user-workflow:read',
    kind: 'read',
    shape: (input) =>
      typeof input.workflowId === 'string' && WORKFLOW_ID.test(input.workflowId)
        ? { workflowId: input.workflowId }
        : undefined,
  },
  save: {
    path: '/v1/user-workflows/save',
    operation: 'user-workflow.save',
    scope: 'user-workflow:write',
    kind: 'command',
    shape: (input) => {
      if (!isRecord(input.spec)) return undefined
      if (input.workflowId === undefined) return { spec: input.spec }
      const expectedVersion = version(input.expectedVersion)
      return typeof input.workflowId === 'string' &&
        WORKFLOW_ID.test(input.workflowId) &&
        expectedVersion
        ? { workflowId: input.workflowId, expectedVersion, spec: input.spec }
        : undefined
    },
  },
  approve: {
    path: '/v1/user-workflows/approve',
    operation: 'user-workflow.approve',
    scope: 'user-workflow:approve',
    kind: 'command',
    shape: (input) => {
      const at = version(input.version)
      return typeof input.workflowId === 'string' &&
        WORKFLOW_ID.test(input.workflowId) &&
        at &&
        (input.grant === 'unattended' || input.grant === 'revoked')
        ? { workflowId: input.workflowId, version: at, grant: input.grant }
        : undefined
    },
  },
  run: {
    path: '/v1/user-workflows/run',
    operation: 'user-workflow.run',
    scope: 'user-workflow:run',
    kind: 'command',
    shape: (input) => {
      const at = version(input.version)
      const inputs = input.inputs ?? {}
      return typeof input.workflowId === 'string' &&
        WORKFLOW_ID.test(input.workflowId) &&
        at &&
        isRecord(inputs)
        ? { workflowId: input.workflowId, version: at, inputs }
        : undefined
    },
  },
  runs: {
    path: '/v1/user-workflows/runs/list',
    operation: 'user-workflow.run.list',
    scope: 'user-workflow:read',
    kind: 'read',
    shape: (input) => {
      const paging = page(input)
      if (!paging) return undefined
      if (input.workflowId === undefined) return paging
      return typeof input.workflowId === 'string' && WORKFLOW_ID.test(input.workflowId)
        ? { ...paging, workflowId: input.workflowId }
        : undefined
    },
  },
  cancel: {
    path: '/v1/user-workflows/runs/cancel',
    operation: 'user-workflow.run.cancel',
    scope: 'user-workflow:run',
    kind: 'command',
    shape: (input) =>
      typeof input.runId === 'string' && RUN_ID.test(input.runId)
        ? { runId: input.runId }
        : undefined,
  },
}

/** Canonical JSON as the Control Plane hashes a payload: keys in code-point order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object)
    .toSorted()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`
}

export function createUserWorkflowsHost(options: {
  host: () => PiDeviceLocalHost | undefined
  fetchImpl?: typeof fetch
  now?: () => number
}): UserWorkflowsHost {
  const doFetch = options.fetchImpl ?? fetch
  const now = () => options.now?.() ?? Date.now()
  // Per running host: whether it serves the capability, and when that was last asked.
  const probes = new WeakMap<PiDeviceLocalHost, { available: boolean; at: number }>()

  const envelope = (host: PiDeviceLocalHost, route: Route, fields: Record<string, unknown>) => {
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
      idempotencyKey: `adea-user-workflow:${opaqueId('k', at)}`,
      issuedAt: new Date(at).toISOString(),
      payload: fields,
      payloadHash: createHash('sha256').update(canonicalJson(fields)).digest('hex'),
    }
  }

  /** The host's answer: `data` on success; a refusal names only its diagnostic code. */
  const post = async (
    host: PiDeviceLocalHost,
    route: Route,
    fields: Record<string, unknown>
  ): Promise<Readonly<{ status: number; data?: unknown; code?: string }>> => {
    const body = envelope(host, route, fields)
    const text = JSON.stringify(body)
    if (text.length > MAX_BODY_BYTES) throw new UserWorkflowRefusal('request_too_large')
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
    let response: Response
    try {
      response = await doFetch(new URL(route.path, host.hostOrigin), {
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
    } catch {
      host.recheck()
      throw new UserWorkflowRefusal('pi_device_unavailable')
    }
    if (response.status >= 500) host.recheck()
    const answer: unknown = await response.json().catch(() => null)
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
      throw new UserWorkflowRefusal('pi_device_unavailable')
    return running
  }

  const available = async (host: PiDeviceLocalHost): Promise<boolean> => {
    const known = probes.get(host)
    if (known && (known.available || now() - known.at < PROBE_RETRY_MS)) return known.available
    const answer = await post(host, ROUTES.list!, { limit: 1 })
    // A list never answers 404 on a host that has the routes, so a 404 is a host without them;
    // anything else is a host that has them, even when it refused this one read.
    const served = answer.status !== 404
    if (answer.status < 500) probes.set(host, { available: served, at: now() })
    return served && answer.status < 500
  }

  return {
    async call(workspaceId, operation, input) {
      const host = runningHost(workspaceId)
      if (operation === 'available') return { available: await available(host) }
      const route = Object.hasOwn(ROUTES, operation) ? ROUTES[operation] : undefined
      const fields = route && isRecord(input) ? route.shape(input) : undefined
      if (!route || !fields) throw new UserWorkflowRefusal('invalid_request')
      if (!(await available(host))) throw new UserWorkflowRefusal('user_workflows_unsupported')
      const answer = await post(host, route, fields)
      if (answer.status >= 200 && answer.status < 300 && isRecord(answer.data)) return answer.data
      throw new UserWorkflowRefusal(answer.code ?? 'pi_device_unavailable')
    },
  }
}
