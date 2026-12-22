// Automations (adea#400; Workflows until adea#445): Settings › Machines › Octy asks this machine's
// Pi host's Control Plane to list, save, approve, run and cancel the workspace's own automations
// (`user-workflow.*`, `POST /v1/user-workflows/...`). Nothing reaches the cloud. The call comes over
// the shell's own authenticated bridge, so it is the machine's owner asking. The host is reached
// with a short-lived assertion signed by this machine's local key that carries only the one
// `user-workflow:*` scope the operation needs. The shell builds the whole envelope itself (caller,
// workspace, ids, payload hash), so the window names only the operation and its fields.
//
// TODO(#445): the Control Plane keeps its user-workflow routes, operations, scopes, webhook header
// and `workflowId` field until its rename ships, then serves the old names as a deprecated alias
// for one release. Switch every name below to the `automations` ones after that release.
//
// Hosts from before the capability shipped answer the list route with 404; `available`
// reports that, and the window then shows no Automations section at all.
//
// Webhooks: the shell makes each secret (32 random bytes) and hands it to the window once, in the
// answer to the call that set it; the host keeps it sealed and never returns it. Step claims and
// reports (`user-workflow:execute`) are this machine's step worker's (automation-step-worker.ts),
// so the window cannot name them.
import { createHash, randomBytes } from 'node:crypto'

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
const AUTOMATION_ID = /^uwf_[0-9A-HJKMNP-TV-Z]{26}$/
const RUN_ID = /^uwr_[0-9A-HJKMNP-TV-Z]{26}$/
const CURSOR = /^cur_[A-Za-z0-9_-]{4,508}$/
const DIAGNOSTIC = /^[A-Z][A-Z0-9_]{0,63}$/
const STEP_ID = /^[a-z][a-z0-9-]{0,63}$/
/** Where a webhook sender posts on this computer's agent host (Control Plane route). */
const WEBHOOK_DELIVERY_PATH = '/v1/user-workflows/webhooks/deliver'
const WEBHOOK_SIGNATURE_HEADER = 'x-user-workflow-signature'
/** A capability probe is repeated after this long when the host said no, as it may be updated. */
const PROBE_RETRY_MS = 5 * 60_000

/** A refusal the window may show: a diagnostic code (the host's own, or this shell's). */
export class AutomationRefusal extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'AutomationRefusal'
  }
}

/**
 * Whether this is the host's own refusal of the request (the run moved on, was cancelled or
 * settled), not a host that could not be reached. TODO(#445): `USER_WORKFLOW_*` until the Control
 * Plane rename ships, then `AUTOMATION_*`; keep both for one release.
 */
export function isHostRefusal(error: unknown): boolean {
  return (
    error instanceof AutomationRefusal &&
    (error.code.startsWith('USER_WORKFLOW_') || error.code.startsWith('AUTOMATION_'))
  )
}

export type AutomationsHost = Readonly<{
  /** One operation for the workspace whose host runs here; resolves with the host's `data`. */
  call(workspaceId: string, operation: string, input: unknown): Promise<unknown>
}>

/** What the step worker reports for one claimed attempt (`user-workflow.step.report`). */
export type AutomationStepReport = Readonly<{
  runId: string
  stepId: string
  attempt: number
  outcome: 'succeeded' | 'failed'
  summary?: string
  outputReference?: string
  failureCode?: string
  /** The step's declared output fields (control-plane#216); only with `succeeded`. */
  output?: Readonly<Record<string, string | number | boolean>>
}>

/** One step's evidence, as far as the step worker reads it. */
export type AutomationStepEvidence = Readonly<{
  stepId: string
  kind?: string
  state?: string
  failureCode?: string
  output?: unknown
}>

/** A run as the host has it now: its state and its steps' evidence. */
export type AutomationRunEvidence = Readonly<{
  state: string
  steps: readonly AutomationStepEvidence[]
}>

/** The step worker's own lane to the host: never reachable from the window. */
export type AutomationStepLane = Readonly<{
  /**
   * Which built-in automation this is, or undefined for one of the person's own. Rejects when the
   * host does not say, so a caller never takes an unknown automation for the person's own.
   */
  builtIn(workspaceId: string, workflowId: string): Promise<string | undefined>
  /** One run as it is now. Rejects when the host does not have it or does not answer. */
  readRun(workspaceId: string, workflowId: string, runId: string): Promise<AutomationRunEvidence>
  /** Cancels a run, so none of its steps is handed out again. */
  cancelRun(workspaceId: string, runId: string): Promise<void>
  /** The next agent step for this machine to run, or undefined when none waits. */
  claim(workspaceId: string): Promise<Record<string, unknown> | undefined>
  report(workspaceId: string, report: AutomationStepReport): Promise<void>
}>

/** The window's controls for this machine's step worker (automation-step-worker.ts). */
export type AutomationWorkerControl = Readonly<{
  status(workspaceId: string): Promise<Record<string, unknown>>
  configure(workspaceId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>
  checkouts(workspaceId: string): Promise<Record<string, unknown>>
}>

type Route = Readonly<{
  path: string
  operation: string
  scope: string
  kind: 'read' | 'command'
  /** The operation's parameters or payload from the window's input, or undefined when refused. */
  shape: (input: Record<string, unknown>) => Record<string, unknown> | undefined
}>

const runOnly = (input: Record<string, unknown>) =>
  typeof input.runId === 'string' && RUN_ID.test(input.runId) ? { runId: input.runId } : undefined

const version = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
const page = (input: Record<string, unknown>) =>
  input.cursor === undefined
    ? { limit: 100 }
    : typeof input.cursor === 'string' && CURSOR.test(input.cursor)
      ? { limit: 100, cursor: input.cursor }
      : undefined

// TODO(#445): user-workflow routes, operations and scopes until the Control Plane rename ships.
// The window's `workflowId` field is the host's, passed through as it is.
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
      typeof input.workflowId === 'string' && AUTOMATION_ID.test(input.workflowId)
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
      // One of the host's built-in automations (adea#446): only on create, and only by its name.
      if (input.workflowId === undefined)
        return input.builtIn === undefined
          ? { spec: input.spec }
          : input.builtIn === 'morning-brief' || input.builtIn === 'check-ins'
            ? { spec: input.spec, builtIn: input.builtIn }
            : undefined
      const expectedVersion = version(input.expectedVersion)
      return typeof input.workflowId === 'string' &&
        AUTOMATION_ID.test(input.workflowId) &&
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
        AUTOMATION_ID.test(input.workflowId) &&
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
        AUTOMATION_ID.test(input.workflowId) &&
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
      return typeof input.workflowId === 'string' && AUTOMATION_ID.test(input.workflowId)
        ? { ...paging, workflowId: input.workflowId }
        : undefined
    },
  },
  cancel: {
    path: '/v1/user-workflows/runs/cancel',
    operation: 'user-workflow.run.cancel',
    scope: 'user-workflow:run',
    kind: 'command',
    shape: runOnly,
  },
  pause: {
    path: '/v1/user-workflows/runs/pause',
    operation: 'user-workflow.run.pause',
    scope: 'user-workflow:run',
    kind: 'command',
    shape: runOnly,
  },
  resume: {
    path: '/v1/user-workflows/runs/resume',
    operation: 'user-workflow.run.resume',
    scope: 'user-workflow:run',
    kind: 'command',
    shape: runOnly,
  },
  decide: {
    path: '/v1/user-workflows/runs/steps/decide',
    operation: 'user-workflow.run.step.decide',
    scope: 'user-workflow:approve',
    kind: 'command',
    shape: (input) => {
      const run = runOnly(input)
      const note = typeof input.note === 'string' ? input.note.trim() : ''
      return run &&
        typeof input.stepId === 'string' &&
        STEP_ID.test(input.stepId) &&
        (input.decision === 'approve' || input.decision === 'reject') &&
        note.length <= 2000
        ? {
            ...run,
            stepId: input.stepId,
            decision: input.decision,
            ...(note ? { note } : {}),
          }
        : undefined
    },
  },
  // The window names the automation and on or off; the secret is the shell's own (`call` below).
  webhook: {
    path: '/v1/user-workflows/webhook',
    operation: 'user-workflow.webhook.configure',
    scope: 'user-workflow:approve',
    kind: 'command',
    shape: (input) =>
      typeof input.workflowId === 'string' &&
      AUTOMATION_ID.test(input.workflowId) &&
      typeof input.enabled === 'boolean'
        ? { workflowId: input.workflowId, enabled: input.enabled }
        : undefined,
  },
}

/** An Adea agent id as the window sends it (a UUID or another opaque id). */
const AGENT_REF = /^[A-Za-z0-9_-]{1,128}$/
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * The Control Plane's `agt_` id for one of the workspace's Adea agents: stable for the agent on
 * this host, so every client of the machine names the same hold, and never the Adea id itself.
 */
export function controlPlaneAgentId(controlPlaneWorkspaceId: string, agentId: string): string {
  let value = BigInt(
    `0x${createHash('sha256')
      .update(`adea-agent\u0000${controlPlaneWorkspaceId}\u0000${agentId}`)
      .digest('hex')
      .slice(0, 32)}`
  )
  let suffix = ''
  for (let index = 0; index < 26; index += 1) {
    suffix = CROCKFORD[Number(value & 31n)] + suffix
    value >>= 5n
  }
  return `agt_${suffix}`
}

/** A background-work request's agent: the Adea id (mapped by the shell) and its lead flag. */
const backgroundAgent = (input: Record<string, unknown>) =>
  typeof input.agentId === 'string' &&
  AGENT_REF.test(input.agentId) &&
  typeof input.lead === 'boolean'
    ? { agentId: input.agentId, lead: input.lead }
    : undefined

/**
 * Background work (adea#442): one agent's hold on unattended starts. Served only under the
 * `automations` prefix, by hosts that have it; older hosts answer 404 (`automations_outdated`).
 * Resuming reopens unattended admission, so the change takes the approver scope.
 */
const BACKGROUND_ROUTES: Readonly<Record<string, Route>> = {
  background: {
    path: '/v1/automations/background/get',
    operation: 'automation.background.get',
    scope: 'user-workflow:read',
    kind: 'read',
    shape: (input) => {
      const agent = backgroundAgent(input)
      return agent && { agentId: agent.agentId }
    },
  },
  backgroundSet: {
    path: '/v1/automations/background/set',
    operation: 'automation.background.set',
    scope: 'user-workflow:approve',
    kind: 'command',
    shape: (input) => {
      const agent = backgroundAgent(input)
      return agent &&
        (input.state === 'running' || input.state === 'paused') &&
        typeof input.expectedRevision === 'number' &&
        Number.isInteger(input.expectedRevision) &&
        input.expectedRevision >= 0
        ? { ...agent, state: input.state, expectedRevision: input.expectedRevision }
        : undefined
    },
  },
}

/** The step worker's routes: the shell's own, never a window operation. */
const CLAIM: Route = {
  path: '/v1/user-workflows/steps/claim',
  operation: 'user-workflow.step.claim',
  scope: 'user-workflow:execute',
  kind: 'command',
  shape: () => ({}),
}
const REPORT: Route = {
  path: '/v1/user-workflows/steps/report',
  operation: 'user-workflow.step.report',
  scope: 'user-workflow:execute',
  kind: 'command',
  shape: (input) => input,
}

/** Where and how a sender delivers to an automation's webhook on this computer. */
function webhookEndpoint(host: PiDeviceLocalHost) {
  return {
    url: new URL(WEBHOOK_DELIVERY_PATH, host.hostOrigin).href,
    workspaceId: host.pairing.controlPlaneWorkspaceId,
    signatureHeader: WEBHOOK_SIGNATURE_HEADER,
  }
}

/** Canonical JSON as the Control Plane hashes a payload: keys in code-point order. */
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

export function createAutomationsHost(options: {
  host: () => PiDeviceLocalHost | undefined
  /** This machine's step worker, once it exists; absent, its operations are refused. */
  worker?: () => AutomationWorkerControl | undefined
  fetchImpl?: typeof fetch
  now?: () => number
  /** A new webhook secret: 32 random bytes, base64url. */
  webhookSecret?: () => string
}): AutomationsHost & AutomationStepLane {
  const newSecret = options.webhookSecret ?? (() => randomBytes(32).toString('base64url'))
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
    if (text.length > MAX_BODY_BYTES) throw new AutomationRefusal('request_too_large')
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
      throw new AutomationRefusal('pi_device_unavailable')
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
      throw new AutomationRefusal('pi_device_unavailable')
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

  const send = async (host: PiDeviceLocalHost, route: Route, fields: Record<string, unknown>) => {
    if (!(await available(host))) throw new AutomationRefusal('automations_unsupported')
    const answer = await post(host, route, fields)
    if (answer.status >= 200 && answer.status < 300 && isRecord(answer.data)) return answer.data
    // A host from before step runs, pause or webhooks has no such route.
    if (answer.status === 404 && !answer.code) throw new AutomationRefusal('automations_outdated')
    throw new AutomationRefusal(answer.code ?? 'pi_device_unavailable')
  }

  const WORKER_OPERATIONS: Readonly<
    Record<
      string,
      (
        control: AutomationWorkerControl,
        workspaceId: string,
        input: Record<string, unknown>
      ) => Promise<Record<string, unknown>>
    >
  > = {
    worker: (control, workspaceId) => control.status(workspaceId),
    workerSet: (control, workspaceId, input) => control.configure(workspaceId, input),
    checkouts: (control, workspaceId) => control.checkouts(workspaceId),
  }

  return {
    async call(workspaceId, operation, input) {
      const host = runningHost(workspaceId)
      if (operation === 'available') return { available: await available(host) }
      if (Object.hasOwn(WORKER_OPERATIONS, operation)) {
        const control = options.worker?.()
        if (!control || !isRecord(input)) throw new AutomationRefusal('invalid_request')
        return WORKER_OPERATIONS[operation]!(control, workspaceId, input)
      }
      if (operation === 'endpoint') return webhookEndpoint(host)
      const backgroundRoute = Object.hasOwn(BACKGROUND_ROUTES, operation)
        ? BACKGROUND_ROUTES[operation]
        : undefined
      if (backgroundRoute) {
        const shaped = isRecord(input) ? backgroundRoute.shape(input) : undefined
        if (!shaped) throw new AutomationRefusal('invalid_request')
        // The host names agents by its own ids; the Adea id never leaves this machine's shell.
        const agentId = controlPlaneAgentId(
          host.pairing.controlPlaneWorkspaceId,
          String(shaped.agentId)
        )
        return send(host, backgroundRoute, { ...shaped, agentId })
      }
      const route = Object.hasOwn(ROUTES, operation) ? ROUTES[operation] : undefined
      const fields = route && isRecord(input) ? route.shape(input) : undefined
      if (!route || !fields) throw new AutomationRefusal('invalid_request')
      if (route === ROUTES.webhook && fields.enabled === true) {
        // Turning on and rotating both set a fresh secret; the window sees it in this answer only.
        const secret = newSecret()
        const data = await send(host, route, { ...fields, secret })
        return { ...data, secret, endpoint: webhookEndpoint(host) }
      }
      return send(host, route, fields)
    },
    async claim(workspaceId) {
      const data = await send(runningHost(workspaceId), CLAIM, {})
      return isRecord(data.claim) ? data.claim : undefined
    },
    async builtIn(workspaceId, workflowId) {
      const route = ROUTES.get!
      const fields = route.shape({ workflowId })
      if (!fields) throw new AutomationRefusal('invalid_request')
      const { workflow } = await send(runningHost(workspaceId), route, fields)
      if (!isRecord(workflow) || workflow.workflowId !== workflowId)
        throw new AutomationRefusal('corrupt_state')
      if (workflow.origin === undefined && workflow.builtIn === undefined) return undefined
      return typeof workflow.builtIn === 'string' ? workflow.builtIn : 'unknown'
    },
    async readRun(workspaceId, workflowId, runId) {
      const route = ROUTES.runs!
      const fields = route.shape({ workflowId })
      if (!fields) throw new AutomationRefusal('invalid_request')
      const { runs } = await send(runningHost(workspaceId), route, fields)
      const run = (Array.isArray(runs) ? runs : []).find(
        (entry) => isRecord(entry) && entry.runId === runId
      )
      if (!isRecord(run) || typeof run.state !== 'string')
        throw new AutomationRefusal('corrupt_state')
      const steps = (Array.isArray(run.steps) ? run.steps : []).filter(
        (step): step is AutomationStepEvidence => isRecord(step) && typeof step.stepId === 'string'
      )
      return { state: run.state, steps }
    },
    async cancelRun(workspaceId, runId) {
      const route = ROUTES.cancel!
      const fields = route.shape({ runId })
      if (!fields) throw new AutomationRefusal('invalid_request')
      await send(runningHost(workspaceId), route, fields)
    },
    async report(workspaceId, report) {
      await send(runningHost(workspaceId), REPORT, { ...report })
    },
  }
}
